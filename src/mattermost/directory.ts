// Mattermost plugin module implements directory behavior.
import { isPrivateNetworkOptInEnabled } from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { inspectMattermostAccount, listMattermostAccountIds } from "./accounts.js";
import {
  createMattermostClient,
  fetchMattermostMe,
  parseMattermostApiStatus,
  type MattermostChannel,
  type MattermostClient,
  type MattermostUser,
} from "./client.js";
import { resolveMattermostTrustedChatKind } from "./monitor-auth.js";
import type { ChannelDirectoryEntry, OpenClawConfig, RuntimeEnv } from "./runtime-api.js";

type MattermostDirectoryParams = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  query?: string | null;
  limit?: number | null;
  runtime: RuntimeEnv;
};

/** Build the requested account client, or aggregate accounts for an explicitly unscoped lookup. */
function buildClients(params: MattermostDirectoryParams): MattermostClient[] {
  const requestedAccountId = params.accountId?.trim();
  const accountIds = requestedAccountId
    ? [requestedAccountId]
    : listMattermostAccountIds(params.cfg);
  const seen = new Set<string>();
  const clients: MattermostClient[] = [];
  for (const id of accountIds) {
    const account = inspectMattermostAccount({ cfg: params.cfg, accountId: id });
    if (!account.enabled || !account.botToken || !account.baseUrl) {
      continue;
    }
    const allowPrivateNetwork = isPrivateNetworkOptInEnabled(account.config);
    const client = createMattermostClient({
      baseUrl: account.baseUrl,
      botToken: account.botToken,
      allowPrivateNetwork,
    });
    const key = JSON.stringify([client.baseUrl, client.token, allowPrivateNetwork]);
    if (!seen.has(key)) {
      seen.add(key);
      clients.push(client);
    }
  }
  return clients;
}

/**
 * List channels (public + private) visible to any configured bot account.
 *
 * NOTE: Uses per_page=200 which covers most instances. Mattermost does not
 * return a "has more" indicator, so very large instances (200+ channels per bot)
 * may see incomplete results. Pagination can be added if needed.
 */
export async function listMattermostDirectoryGroups(
  params: MattermostDirectoryParams,
): Promise<ChannelDirectoryEntry[]> {
  const clients = buildClients(params);
  if (!clients.length) {
    return [];
  }
  const q = normalizeLowercaseStringOrEmpty(params.query);
  const seenIds = new Set<string>();
  const entries: ChannelDirectoryEntry[] = [];

  for (const client of clients) {
    try {
      const me = await fetchMattermostMe(client);
      const channels = await client.request<MattermostChannel[]>(
        `/users/${me.id}/channels?per_page=200`,
      );
      for (const ch of channels) {
        if (ch.type !== "O" && ch.type !== "P") {
          continue;
        }
        if (seenIds.has(ch.id)) {
          continue;
        }
        const id = `channel:${ch.id}`;
        if (q && q !== ch.id && q !== id) {
          const name = normalizeLowercaseStringOrEmpty(ch.name);
          const display = normalizeLowercaseStringOrEmpty(ch.display_name);
          if (!name.includes(q) && !display.includes(q)) {
            continue;
          }
        }
        seenIds.add(ch.id);
        entries.push({
          // Authoritative per-channel kind: a public `O` channel is a `channel`;
          // only private `P` / group `G` map to `group`. Emitting a blanket
          // `group` here mislabels public channels, so a name-resolved public
          // channel would fork a phantom `group:<id>` session on outbound
          // routing (#95646).
          kind:
            resolveMattermostTrustedChatKind({ channelType: ch.type }) === "group"
              ? ("group" as const)
              : ("channel" as const),
          id,
          name: ch.name ?? undefined,
          handle: ch.display_name ?? undefined,
        });
      }
    } catch (err) {
      // Token may be expired/revoked — skip this account and try others
      console.debug?.(
        "[mattermost-directory] listGroups: skipping account:",
        (err as Error)?.message,
      );
      continue;
    }
  }
  return params.limit && params.limit > 0 ? entries.slice(0, params.limit) : entries;
}

/** List peers across the selected bot's teams within a single server identity scope. */
export async function listMattermostDirectoryPeers(
  params: MattermostDirectoryParams,
): Promise<ChannelDirectoryEntry[]> {
  const [client] = buildClients(params);
  if (!client) {
    return [];
  }
  try {
    const me = await fetchMattermostMe(client);
    const teams = await client.request<{ id: string }[]>("/users/me/teams");
    const query = normalizeLowercaseStringOrEmpty(params.query);
    const pageSize = 200;
    const ids = new Set<string>();
    const users: MattermostUser[] = [];
    for (const team of teams) {
      try {
        if (query) {
          const matches = await client.request<MattermostUser[]>("/users/search", {
            method: "POST",
            body: JSON.stringify({ term: query, team_id: team.id }),
          });
          for (const user of matches) {
            if (!ids.has(user.id)) {
              ids.add(user.id);
              users.push(user);
            }
          }
          continue;
        }
        for (let page = 0; ; page += 1) {
          const members = await client.request<ReadonlyArray<{ user_id: string }>>(
            `/teams/${team.id}/members?page=${page}&per_page=${pageSize}`,
          );
          for (const member of members) {
            if (member.user_id !== me.id) ids.add(member.user_id);
          }
          if (members.length < pageSize) break;
        }
      } catch (error) {
        // A team can disappear or lose access after the membership lookup.
        const status = parseMattermostApiStatus(error);
        if (status !== 403 && status !== 404) throw error;
      }
    }
    if (!query) {
      const userIds = [...ids];
      for (let index = 0; index < userIds.length; index += pageSize) {
        const userIdBatch = userIds.slice(index, index + pageSize);
        users.push(
          ...(await client.request<MattermostUser[]>("/users/ids", {
            method: "POST",
            body: JSON.stringify(userIdBatch),
          })),
        );
      }
    }

    const entries = users
      .filter((u) => u.id !== me.id)
      .map((u) => ({
        kind: "user" as const,
        id: `user:${u.id}`,
        name: u.username ?? undefined,
        handle:
          [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || u.nickname || undefined,
      }));
    return params.limit && params.limit > 0 ? entries.slice(0, params.limit) : entries;
  } catch (err) {
    console.debug?.("[mattermost-directory] listPeers failed:", (err as Error)?.message);
    return [];
  }
}

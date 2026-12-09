// Mattermost plugin module implements guarded channel-history reads.
import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { resolveAllowlistProviderRuntimeGroupPolicy } from "openclaw/plugin-sdk/runtime-group-policy";
import { isPrivateNetworkOptInEnabled } from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeMattermostMessagingTarget } from "../normalize.js";
import { resolveMattermostAccount } from "./accounts.js";
import {
  createMattermostClient,
  fetchMattermostChannel,
  fetchMattermostChannelPosts,
  fetchMattermostUsersByIds,
  type MattermostChannel,
  type MattermostClient,
  type MattermostFetch,
  type MattermostPost,
} from "./client.js";
import type { OpenClawConfig } from "./runtime-api.js";

export type ReadContext = Pick<
  ChannelMessageActionContext,
  "conversationReadOrigin" | "requesterAccountId" | "toolContext"
>;

function parseMattermostChannelTarget(rawTarget: string): string | undefined {
  const normalized = normalizeMattermostMessagingTarget(rawTarget);
  if (normalized?.startsWith("channel:")) {
    return normalized.slice("channel:".length).trim() || undefined;
  }
  const trimmed = rawTarget.trim();
  return trimmed && !trimmed.includes(":") ? trimmed : undefined;
}

export function isCurrentMattermostReadTarget(params: {
  accountId: string;
  channelId: string;
  context: ReadContext;
}): boolean {
  const toolContext = params.context.toolContext;
  const requesterAccountId = params.context.requesterAccountId?.trim();
  if (
    normalizeLowercaseStringOrEmpty(toolContext?.currentChannelProvider) !== "mattermost" ||
    !requesterAccountId ||
    normalizeAccountId(requesterAccountId) !== normalizeAccountId(params.accountId)
  ) {
    return false;
  }
  const nativeChannelId = toolContext?.currentChannelId;
  if (typeof nativeChannelId === "string" && nativeChannelId.trim()) {
    // Mattermost DMs route outbound messages via `user:<peerId>`, while the
    // trusted native channel ID remains the exact conversation identity.
    return parseMattermostChannelTarget(nativeChannelId) === params.channelId;
  }
  const messagingTarget = toolContext?.currentMessagingTarget;
  return (
    typeof messagingTarget === "string" &&
    Boolean(messagingTarget.trim()) &&
    parseMattermostChannelTarget(messagingTarget) === params.channelId
  );
}

export function isConfiguredMattermostReadTarget(params: {
  cfg: OpenClawConfig;
  account: ReturnType<typeof resolveMattermostAccount>;
  channelId: string;
}): boolean {
  // `account.config` already merges provider-level defaults with the selected
  // named account, so omitted account fields inherit groupPolicy and groups.
  const { groupPolicy } = resolveAllowlistProviderRuntimeGroupPolicy({
    providerConfigPresent: params.cfg.channels?.mattermost !== undefined,
    groupPolicy: params.account.config.groupPolicy,
    defaultGroupPolicy: params.cfg.channels?.defaults?.groupPolicy,
  });
  if (groupPolicy === "disabled") {
    return false;
  }
  if (groupPolicy === "open") {
    return true;
  }
  const groups = params.account.config.groups;
  return groups?.[params.channelId] !== undefined || groups?.["*"] !== undefined;
}

export function isMattermostThreadTargetAllowed(params: {
  cfg: OpenClawConfig;
  account: ReturnType<typeof resolveMattermostAccount>;
  currentChannelId: string;
  targetChannel: MattermostChannel;
}): boolean {
  if (params.targetChannel.id === params.currentChannelId) {
    return true;
  }
  // Never hydrate a different DM, group DM, or private channel into the current
  // conversation. Cross-channel reads are limited to configured public channels.
  if (params.targetChannel.type !== "O") {
    return false;
  }
  return isConfiguredMattermostReadTarget({
    cfg: params.cfg,
    account: params.account,
    channelId: params.targetChannel.id,
  });
}

export async function readMattermostMessages(params: {
  cfg: OpenClawConfig;
  channelId: string;
  limit?: number;
  before?: string;
  after?: string;
  accountId?: string | null;
  context: ReadContext;
  fetchImpl?: MattermostFetch;
}): Promise<{ messages: (MattermostPost & { senderName?: string })[]; hasMore: boolean }> {
  const account = resolveMattermostAccount({ cfg: params.cfg, accountId: params.accountId });
  if (!account.enabled) {
    throw new Error(`Mattermost account "${account.accountId}" is disabled`);
  }
  const baseUrl = account.baseUrl?.trim();
  const botToken = account.botToken?.trim();
  if (!baseUrl || !botToken) {
    throw new Error("Mattermost botToken/baseUrl missing.");
  }

  const client = createMattermostClient({
    baseUrl,
    botToken,
    fetchImpl: params.fetchImpl,
    allowPrivateNetwork: isPrivateNetworkOptInEnabled(account.config),
  });
  await authorizeMattermostReadTarget({ ...params, account, client });

  const result = await fetchMattermostChannelPosts(client, params.channelId, {
    limit: params.limit,
    before: params.before,
    after: params.after,
  });
  const names = await resolveMattermostPostAuthorNames(
    client,
    result.messages.flatMap((post) =>
      post.channel_id === params.channelId && !post.delete_at && post.user_id ? [post.user_id] : [],
    ),
  );
  return {
    ...result,
    messages: result.messages.map((post) => {
      const senderName = post.channel_id === params.channelId && !post.delete_at && post.user_id
        ? names.get(post.user_id)
        : undefined;
      return senderName ? { ...post, senderName } : post;
    }),
  };
}

export async function resolveMattermostPostAuthorNames(
  client: MattermostClient,
  senderIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(senderIds.filter((id) => /^[a-z0-9]{26}$/i.test(id)))].slice(0, 200);
  const requested = new Set(ids);
  const users = await fetchMattermostUsersByIds(client, ids, 2_000).catch(() => []);
  const names = new Map<string, string>();
  for (const user of users) {
    if (requested.has(user.id) && user.username && /^[a-z0-9._-]{1,64}$/i.test(user.username)) {
      names.set(user.id, user.username);
    }
  }
  return names;
}

/** Shared authority boundary for history and search; provider membership alone is insufficient. */
export async function authorizeMattermostReadTarget(params: {
  cfg: OpenClawConfig;
  account: ReturnType<typeof resolveMattermostAccount>;
  client: ReturnType<typeof createMattermostClient>;
  channelId: string;
  context: ReadContext;
  publicCrossChannelOnly?: boolean;
}): Promise<MattermostChannel | undefined> {
  const { account, client } = params;
  const directOperator = params.context.conversationReadOrigin === "direct-operator";
  const currentConversation = isCurrentMattermostReadTarget({
    accountId: account.accountId,
    channelId: params.channelId,
    context: params.context,
  });
  if (!directOperator && !currentConversation) {
    const requesterAccountId = params.context.requesterAccountId?.trim();
    const sameProvider =
      normalizeLowercaseStringOrEmpty(params.context.toolContext?.currentChannelProvider) ===
      "mattermost";
    const sameAccount =
      requesterAccountId &&
      normalizeAccountId(requesterAccountId) === normalizeAccountId(account.accountId);
    if (!sameProvider || !sameAccount) {
      throw new Error("Mattermost delegated reads require the current Mattermost account.");
    }

    const channel = await fetchMattermostChannel(client, params.channelId);
    if (
      channel.id !== params.channelId ||
      (channel.type !== "O" && (params.publicCrossChannelOnly || channel.type !== "P")) ||
      !isConfiguredMattermostReadTarget({ cfg: params.cfg, account, channelId: params.channelId })
    ) {
      throw new Error("Mattermost read target channel is not allowed.");
    }
    return channel;
  }
  return undefined;
}

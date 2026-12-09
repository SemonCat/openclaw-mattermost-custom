import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { isPrivateNetworkOptInEnabled } from "openclaw/plugin-sdk/ssrf-runtime";
import { sanitizeAssistantVisibleText } from "openclaw/plugin-sdk/text-chunking";
import { normalizeMattermostMessagingTarget } from "../normalize.js";
import { resolveMattermostAccount } from "./accounts.js";
import { createMattermostClient, fetchMattermostPost } from "./client.js";
import { isCurrentMattermostReadTarget } from "./read.js";

export async function prepareMattermostPostQuote(params: {
  ctx: ChannelMessageActionContext;
  to: string;
  postId: unknown;
  replyToId?: string | null;
  threadId?: string | number | null;
}): Promise<string> {
  const { ctx, postId } = params;
  if (typeof postId !== "string" || !/^[a-z0-9]{26}$/i.test(postId)) {
    throw new Error("Mattermost quotePostId must be a native post ID.");
  }
  const account = resolveMattermostAccount({ cfg: ctx.cfg, accountId: ctx.accountId });
  if (!account.enabled || !account.baseUrl || !account.botToken) {
    throw new Error("Mattermost account credentials are unavailable.");
  }
  const channelId = normalizeMattermostMessagingTarget(params.to)?.match(
    /^channel:([a-z0-9]{26})$/i,
  )?.[1];
  const replyToId = params.replyToId || undefined;
  const threadId = params.threadId == null ? undefined : String(params.threadId);
  const destinationRoot = replyToId ?? threadId;
  const currentRoot = ctx.toolContext?.currentThreadTs;
  if (
    !channelId ||
    !isCurrentMattermostReadTarget({ accountId: account.accountId, channelId, context: ctx }) ||
    (replyToId && threadId && replyToId !== threadId) ||
    (currentRoot && currentRoot !== destinationRoot)
  ) {
    throw new Error("Mattermost quotes require the current Mattermost channel and thread.");
  }

  const assertCurrent = () => {
    ctx.abortSignal?.throwIfAborted();
    ctx.assertDirectAdapterHandoff?.();
  };
  const client = createMattermostClient({
    baseUrl: account.baseUrl,
    botToken: account.botToken,
    allowPrivateNetwork: isPrivateNetworkOptInEnabled(account.config),
    assertRequestCurrent: assertCurrent,
    timeoutMs: 5_000,
  });
  const post = await fetchMattermostPost(client, postId).catch(() => undefined);
  assertCurrent();
  if (
    !post ||
    post.id !== postId ||
    post.channel_id !== channelId ||
    post.delete_at ||
    post.type?.startsWith("system_") ||
    (destinationRoot ? (post.root_id || post.id) !== destinationRoot : Boolean(post.root_id))
  ) {
    throw new Error("Mattermost quote source is not an available post in the destination conversation.");
  }

  const permalink = `[Original message](<${client.baseUrl}/_redirect/pl/${postId}>)`;
  const source = sanitizeAssistantVisibleText(post.message ?? "").replace(/\s+/gu, " ").trim();
  const excerpt = source.match(/^.{1,240}/u)?.[0].replaceAll("@", "＠");
  if (!excerpt) {
    return permalink;
  }
  const quote = excerpt.length < source.length ? `${excerpt}…` : excerpt;
  const delimiter = "`".repeat(
    1 + Math.max(0, ...(quote.match(/`+/gu) ?? []).map((match) => match.length)),
  );
  const literal = quote.startsWith("`") || quote.endsWith("`") ? ` ${quote} ` : quote;
  return `> ${delimiter}${literal}${delimiter}\n> ${permalink}`;
}

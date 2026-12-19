// Mattermost plugin module persists provider post identities in native post props.
import {
  fetchMattermostChannel,
  fetchMattermostChannelPosts,
  fetchMattermostPost,
  fetchMattermostPostThread,
  type MattermostClient,
  type MattermostPost,
} from "./client.js";
import { readMattermostRestartCancelledTask, readMattermostRestartTask } from "./task-progress-card.js";
import { restoreMattermostTaskMessage } from "./task-progress-projection.js";

const MATTERMOST_IDENTITY_PROP = "openclaw_mattermost";
const MATTERMOST_IDENTITY_VERSION = 1;
const RECOVERY_LOOKUP_LIMIT = 200;
const RECOVERY_THREAD_PAGE_SIZE = 100;
const MAX_RECOVERY_THREAD_PAGES = 10;
const MANUAL_RESTART_LOOKUP_LIMIT = 30;

export type MattermostDurablePostKind = "task_progress" | "subagent_progress" | "turn_result";
export type MattermostRecoveredTaskTerminalStatus = "completed" | "failed" | "cancelled";

type MattermostPostIdentity = {
  version: number;
  kind: MattermostDurablePostKind;
  accountId: string;
  agentId: string;
  channelId: string;
  threadId?: string;
};

export type MattermostPostIdentityScope = Omit<MattermostPostIdentity, "version" | "kind">;

type MattermostTaskRequester = { postId: string; senderId: string };

type MattermostManualRestartTask = NonNullable<ReturnType<typeof readMattermostRestartCancelledTask>> & {
  requester?: MattermostTaskRequester;
};

export type MattermostRecoveryPostIdentity = {
  taskPost: MattermostPost;
  resultPost?: MattermostPost;
  source: "metadata" | "legacy";
};

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readPostIdentity(post: MattermostPost): MattermostPostIdentity | undefined {
  const identity = readRecord(post.props?.[MATTERMOST_IDENTITY_PROP]);
  const version = identity?.version;
  const kind = identity?.kind;
  const accountId = identity?.accountId;
  const agentId = identity?.agentId;
  const channelId = identity?.channelId;
  const threadId = identity?.threadId;
  if (
    version !== MATTERMOST_IDENTITY_VERSION ||
    (kind !== "task_progress" && kind !== "subagent_progress" && kind !== "turn_result") ||
    typeof accountId !== "string" ||
    !accountId ||
    typeof agentId !== "string" ||
    !agentId ||
    typeof channelId !== "string" ||
    !channelId ||
    (threadId !== undefined && (typeof threadId !== "string" || !threadId))
  ) {
    return undefined;
  }
  return { version, kind, accountId, agentId, channelId, ...(threadId ? { threadId } : {}) };
}

export function buildMattermostPostIdentityProps(
  kind: MattermostDurablePostKind,
  scope: MattermostPostIdentityScope,
  requester?: MattermostTaskRequester | null,
): Record<string, unknown> {
  return {
    [MATTERMOST_IDENTITY_PROP]: {
      version: MATTERMOST_IDENTITY_VERSION,
      kind,
      ...scope,
      ...(requester !== undefined ? { requester } : {}),
    },
  };
}

function isInProgressTaskMessage(message: string | null | undefined): boolean {
  const value = message ?? "";
  if (/^####\s+Task progress\s*·\s*In progress\s*$/im.test(value)) {
    return true;
  }
  return (
    /^###\s+Task progress\s*$/im.test(value) &&
    /^\*\*Status:\*\*.*\bIn progress\b.*$/im.test(value)
  );
}

function isTaskMessage(message: string | null | undefined): boolean {
  return /^#{3,4}\s+Task progress(?:\s*·.*)?\s*$/im.test(message ?? "");
}

function isExactRoutePost(params: {
  post: MattermostPost;
  botUserId: string;
  channelId: string;
  threadId?: string;
}): boolean {
  if (params.post.user_id !== params.botUserId) {
    return false;
  }
  if (params.post.channel_id && params.post.channel_id !== params.channelId) {
    return false;
  }
  const rootId = params.post.root_id?.trim() || undefined;
  return params.threadId ? rootId === params.threadId : rootId === undefined;
}

function sortNewestFirst<Post extends MattermostPost>(posts: readonly Post[]): Post[] {
  return posts
    .map((post, index) => ({ post, index }))
    .toSorted(
      (left, right) =>
        (right.post.create_at ?? 0) - (left.post.create_at ?? 0) || right.index - left.index,
    )
    .map(({ post }) => post);
}

function isAtOrAfter(post: MattermostPost, anchor: MattermostPost): boolean {
  const postCreatedAt = post.create_at ?? 0;
  const anchorCreatedAt = anchor.create_at ?? 0;
  return postCreatedAt === 0 || anchorCreatedAt === 0 || postCreatedAt >= anchorCreatedAt;
}

export function findMattermostRecoveryPostIdentity(params: {
  posts: readonly MattermostPost[];
  botUserId: string;
  channelId: string;
  threadId?: string;
  accountId: string;
  agentId: string;
}): MattermostRecoveryPostIdentity | undefined {
  const routed = sortNewestFirst(
    params.posts
      .filter((post) => isExactRoutePost({ ...params, post }))
      .map((post) => restoreMattermostTaskMessage(post, params.botUserId)),
  );
  const taggedTask = routed.find((post) => {
    const identity = readPostIdentity(post);
    return (
      (identity?.kind === "task_progress" || identity?.kind === "subagent_progress") &&
      identity.accountId === params.accountId &&
      identity.agentId === params.agentId &&
      identity.channelId === params.channelId &&
      identity.threadId === params.threadId &&
      isInProgressTaskMessage(post.message)
    );
  });
  if (taggedTask) {
    const resultPost = routed.find((post) => {
      const identity = readPostIdentity(post);
      return (
        identity?.kind === "turn_result" &&
        identity.accountId === params.accountId &&
        identity.agentId === params.agentId &&
        identity.channelId === params.channelId &&
        identity.threadId === params.threadId &&
        isAtOrAfter(post, taggedTask)
      );
    });
    return { taskPost: taggedTask, resultPost, source: "metadata" };
  }

  // Compatibility for cards created before identity props shipped. Restrict the
  // fallback to the exact route, bot author, in-progress renderer, and posts after it.
  const legacyTask = routed.find((post) =>
    !post.props?.[MATTERMOST_IDENTITY_PROP] && isInProgressTaskMessage(post.message));
  if (!legacyTask) {
    return undefined;
  }
  const resultPost = routed.find(
    (post) =>
      post.id !== legacyTask.id &&
      !isTaskMessage(post.message) &&
      isAtOrAfter(post, legacyTask),
  );
  return { taskPost: legacyTask, resultPost, source: "legacy" };
}

// Unanchored thread reads start at the oldest reply. Mattermost repeats the root
// on every page and uses (create_at, id) as its exclusive descending cursor.
async function fetchRestartThreadReplies(
  client: MattermostClient,
  threadId: string,
  requestCreatedAt: number,
): Promise<MattermostPost[]> {
  const posts: MattermostPost[] = [];
  // The Gateway clock can lag Mattermost. Include even the newest server posts.
  let beforeCreateAt = Number.MAX_SAFE_INTEGER;
  let beforePostId: string | undefined;
  for (let page = 0; page < MAX_RECOVERY_THREAD_PAGES; page++) {
    const { messages, hasMore } = await fetchMattermostPostThread(client, threadId, {
      limit: RECOVERY_THREAD_PAGE_SIZE,
      beforeCreateAt,
      beforePostId,
    });
    const replies = messages.filter((post) => post.id !== threadId);
    posts.push(...replies);
    if (!hasMore) return posts;
    const oldest = replies.at(-1);
    if (!oldest?.id || !oldest.create_at || oldest.create_at > beforeCreateAt ||
        (oldest.create_at === beforeCreateAt && (!beforePostId || oldest.id >= beforePostId))) {
      throw new Error("Mattermost recovery thread cursor did not advance.");
    }
    // A second bound card can be on the next page, even in the same millisecond.
    if (oldest.create_at < requestCreatedAt) {
      return posts;
    }
    beforeCreateAt = oldest.create_at;
    beforePostId = oldest.id;
  }
  throw new Error("Mattermost recovery thread exceeded the lookup window.");
}

export async function hydrateMattermostRecoveryPostIdentity(params: {
  client: MattermostClient;
  botUserId: string;
  channelId: string;
  threadId?: string;
  accountId: string;
  agentId: string;
  log: (message: string) => void;
}): Promise<MattermostRecoveryPostIdentity | undefined> {
  try {
    const page = await fetchMattermostChannelPosts(params.client, params.channelId, {
      limit: RECOVERY_LOOKUP_LIMIT,
    });
    return findMattermostRecoveryPostIdentity({ ...params, posts: page.messages });
  } catch (error: unknown) {
    params.log(`mattermost restart recovery identity hydration failed: ${String(error)}`);
    return undefined;
  }
}

function isStandaloneRestartRequest(post: MattermostPost): boolean {
  return post.message?.trim() === "繼續" && !post.file_ids?.length;
}

function isOrdinaryInput(post: MattermostPost, botUserId: string): boolean {
  return Boolean(post.user_id) && post.user_id !== botUserId &&
    !post.delete_at && !post.type && !post.props?.from_webhook;
}

export async function findMattermostAutomaticRestartTask(params: Omit<MattermostPostIdentityScope, "channelId"> & {
  client: MattermostClient;
  botUserId: string;
  requester: MattermostTaskRequester;
  to: string;
  log: (message: string) => void;
}): Promise<ReturnType<typeof readMattermostRestartTask>> {
  const { requester, client, botUserId, accountId, agentId, threadId } = params;
  const target = /^(channel|user):([^:\s]+)$/u.exec(params.to);
  if (!target || (target[1] === "user" && target[2] !== requester.senderId)) return undefined;
  try {
    const source = await fetchMattermostPost(client, requester.postId);
    const channelId = source.channel_id;
    const sourceRoot = source.root_id || undefined;
    if (!channelId || source.id !== requester.postId || source.user_id !== requester.senderId ||
        !source.create_at || !isOrdinaryInput(source, botUserId) ||
        (sourceRoot ?? (source.id === threadId ? source.id : undefined)) !== threadId) return undefined;
    if (target[1] === "channel") {
      if (channelId !== target[2]) return undefined;
    } else {
      const direct = await fetchMattermostChannel(client, channelId);
      if (direct.id !== channelId || direct.type !== "D" || direct.delete_at ||
          direct.name !== [botUserId, requester.senderId].sort().join("__")) return undefined;
    }
    const scope = { accountId, agentId, channelId, threadId };
    const messages = threadId
      ? await fetchRestartThreadReplies(client, threadId, source.create_at)
      : (await fetchMattermostChannelPosts(client, channelId, { limit: RECOVERY_LOOKUP_LIMIT })).messages;
    let matchingPostId: string | undefined;
    let matched: ReturnType<typeof readMattermostRestartTask>;
    for (const post of messages) {
      if (!post.id || post.channel_id !== channelId || post.delete_at ||
          (post.type && post.type !== "custom_openclaw_task") ||
          post.props?.from_webhook || !isExactRoutePost({ ...scope, botUserId, post }) ||
          !post.create_at || post.create_at < source.create_at) continue;
      const identity = readPostIdentity(post);
      const binding = readRecord(readRecord(post.props?.[MATTERMOST_IDENTITY_PROP])?.requester);
      if ((identity?.kind !== "task_progress" && identity?.kind !== "subagent_progress") ||
          identity.accountId !== accountId || identity.agentId !== agentId ||
          identity.channelId !== channelId || identity.threadId !== threadId ||
          binding?.postId !== requester.postId || binding.senderId !== requester.senderId) continue;
      if (matchingPostId && matchingPostId !== post.id) return undefined;
      matchingPostId = post.id;
      const restored = restoreMattermostTaskMessage(post, botUserId);
      const status = readRecord(restored.props?.openclaw_task_progress)?.status;
      if (status !== "in_progress" && status !== "cancelled") continue;
      const task = readMattermostRestartTask(restored, identity.kind === "task_progress", status);
      if (task) {
        matched = { ...task, postProps: buildMattermostPostIdentityProps(identity.kind, scope, requester) };
      }
    }
    return matched;
  } catch (error: unknown) {
    params.log(`mattermost automatic restart task lookup failed: ${String(error)}`);
    return undefined;
  }
}

export async function findMattermostManualRestartTask(params: MattermostPostIdentityScope & {
  client: MattermostClient;
  botUserId: string;
  source: MattermostPost;
  senderId: string;
  log: (message: string) => void;
}): Promise<MattermostManualRestartTask | undefined> {
  const { source, senderId, botUserId, channelId, threadId } = params;
  const sourceCreatedAt = source.create_at;
  if (!isStandaloneRestartRequest(source) || !isOrdinaryInput(source, botUserId) ||
      !source.id || !threadId || source.user_id !== senderId || source.channel_id !== channelId ||
      source.root_id !== threadId || !sourceCreatedAt) return undefined;
  try {
    const { messages, hasMore } = await fetchMattermostPostThread(params.client, threadId, {
      limit: MANUAL_RESTART_LOOKUP_LIMIT, beforeCreateAt: sourceCreatedAt,
    });
    const root = messages.find((post) => post.id === threadId);
    if (root?.channel_id !== channelId || root.user_id !== senderId || root.root_id ||
        !isOrdinaryInput(root, botUserId)) return undefined;

    const tasks = sortNewestFirst(messages.filter((post) => {
      if (!post.id || post.delete_at || post.channel_id !== channelId ||
          post.root_id !== threadId || post.user_id !== botUserId ||
          post.props?.from_webhook) return false;
      const identity = readPostIdentity(post);
      return (identity?.kind === "task_progress" || identity?.kind === "subagent_progress") &&
        identity.accountId === params.accountId && identity.agentId === params.agentId &&
        identity.channelId === channelId && identity.threadId === threadId;
    }));
    const [task, previousTask] = tasks;
    const taskCreatedAt = task?.create_at;
    const cancelledAt = task?.update_at;
    if (!taskCreatedAt || !cancelledAt || cancelledAt < taskCreatedAt || cancelledAt >= sourceCreatedAt ||
        previousTask?.create_at === taskCreatedAt) return undefined;
    const restored = readMattermostRestartCancelledTask(
      restoreMattermostTaskMessage(task, botUserId),
      readPostIdentity(task)?.kind === "task_progress",
    );
    if (!restored) return undefined;

    const inputs = sortNewestFirst(messages.filter((post): post is MattermostPost & { create_at: number } =>
      post.channel_id === channelId &&
      (post.root_id === threadId || (post.id === threadId && !hasMore)) &&
      isOrdinaryInput(post, botUserId) &&
      typeof post.create_at === "number" && post.create_at < sourceCreatedAt,
    ));
    const author = inputs.find((post) => post.create_at <= taskCreatedAt);
    if (author?.user_id !== senderId || author.create_at === taskCreatedAt ||
        inputs.some((post) => post.create_at >= taskCreatedAt &&
          (post.create_at <= cancelledAt || post.user_id !== senderId ||
            !isStandaloneRestartRequest(post)))) return undefined;

    const requester = readRecord(task.props?.[MATTERMOST_IDENTITY_PROP])?.requester;
    if (requester === undefined) {
      return inputs.some((post) => post.create_at < taskCreatedAt && post.user_id !== senderId)
        ? undefined : restored;
    }
    const binding = readRecord(requester);
    if (!author.id || binding?.postId !== author.id || binding.senderId !== senderId ||
        inputs.some((post) => post.id !== author.id && post.create_at === author.create_at)) {
      return undefined;
    }
    return { ...restored, requester: { postId: author.id, senderId } };
  } catch (error: unknown) {
    params.log(`mattermost manual restart task lookup failed: ${String(error)}`);
    return undefined;
  }
}

function hasUnfinishedTaskChecklist(message: string | null | undefined): boolean {
  return (message ?? "")
    .split(/\r?\n/)
    .some(
      (line) =>
        /^\s*-\s+\[\s\]\s+/u.test(line) || /^\s*(?:▸|▢|In progress:|Pending:)\s+/iu.test(line),
    );
}

function terminalLabel(
  status: MattermostRecoveredTaskTerminalStatus,
  message: string | null | undefined,
): string {
  switch (status) {
    case "completed":
      return hasUnfinishedTaskChecklist(message) ? "Incomplete" : "Completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

export function renderMattermostRecoveredTaskTerminal(
  message: string | null | undefined,
  status: MattermostRecoveredTaskTerminalStatus,
): string | undefined {
  if (!isInProgressTaskMessage(message)) {
    return undefined;
  }
  const output: string[] = [];
  let wroteHeader = false;
  for (const line of (message ?? "").split(/\r?\n/)) {
    if (!wroteHeader && /^#{3,4}\s+Task progress(?:\s*·.*)?\s*$/i.test(line)) {
      output.push(`#### Task progress · ${terminalLabel(status, message)}`);
      wroteHeader = true;
      continue;
    }
    if (/^\*\*Status:\*\*/i.test(line) || /^\*\*Plan updated\*\*\s*$/i.test(line)) {
      continue;
    }
    if (line === "" && output.at(-1) === "") {
      continue;
    }
    output.push(line);
  }
  while (output.at(-1) === "") {
    output.pop();
  }
  return wroteHeader ? output.join("\n") : undefined;
}

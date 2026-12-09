// The host supplies audience-prepared items; Mattermost retains only its confirmed draft.
import { createChannelProgressDraftCompositor } from "openclaw/plugin-sdk/channel-outbound";
import type { ReplyDispatchRuntimeInfo } from "openclaw/plugin-sdk/reply-runtime";
import { deleteMattermostPreview, type MattermostClient } from "./client.js";
import { createMattermostDraftStream } from "./draft-stream.js";

type CompositorParams = Parameters<typeof createChannelProgressDraftCompositor>[0];
type RetainedDraft = Parameters<NonNullable<ReplyDispatchRuntimeInfo["adoptProgressDraft"]>>[0];
type MattermostRetainedDraft = RetainedDraft & { release: () => void; readonly retired: boolean };

export function renderMattermostWaitingProgress(status: string, progress: string): string {
  return progress ? `${status}\n\n${progress}` : status;
}

export function retainMattermostProgressDraft(params: {
  client: MattermostClient;
  channelId: string;
  rootId?: string;
  postId: string;
  text: string;
  waitingStatus?: string;
  silent?: boolean;
  snapshot: NonNullable<CompositorParams["initialSnapshot"]>;
  entry: CompositorParams["entry"];
  seed: string;
  maxChars: number;
  abortSignal?: AbortSignal;
  assertCurrent: () => Promise<void> | void;
  onRetired?: () => void;
  ownsChildActivity?: (itemId?: string) => boolean;
  log: (message: string) => void;
}): MattermostRetainedDraft {
  let retired = false;
  const abort = new AbortController();
  const waitingStatus = params.waitingStatus;
  const stream = createMattermostDraftStream({
    client: {
      ...params.client,
      request: async (path, init) => {
        abort.signal.throwIfAborted();
        await params.assertCurrent();
        abort.signal.throwIfAborted();
        return params.client.request(path, { ...init, signal: abort.signal });
      },
    },
    channelId: params.channelId,
    rootId: params.rootId,
    initialPost: { id: params.postId, message: params.text, silent: params.silent },
    silentProgress: true,
    workDetails: true,
    renderText: waitingStatus ? (text) => renderMattermostWaitingProgress(waitingStatus, text) : undefined,
    maxChars: params.maxChars,
    throttleMs: 1200,
    warn: params.log,
  });
  const compositor = createChannelProgressDraftCompositor({
    preparedItems: true,
    showWorkStatus: true,
    entry: params.entry,
    mode: "progress",
    active: true,
    seed: params.seed,
    reasoningGate: false,
    toolIcons: true,
    initialSnapshot: params.snapshot,
    update: async (text, options) => {
      if (retired) return false;
      await params.assertCurrent();
      if (retired) return false;
      stream.update(text);
      if (options.flush) await stream.flush();
      return true;
    },
  });
  let tail = Promise.resolve();
  let started = false;
  const dispose = (deletePost: boolean) => {
    if (retired) return;
    retired = true;
    abort.abort();
    params.abortSignal?.removeEventListener("abort", retire);
    compositor.markFinalReplyStarted();
    params.onRetired?.();
    // Stop timers and join an already accepted edit before deleting this transient identity.
    tail = tail.then(async () => {
      await stream.discardPending();
      if (deletePost) await deleteMattermostPreview(params.client, params.postId);
    }).catch((error: unknown) => params.log(`mattermost retained progress cleanup failed: ${String(error)}`));
  };
  const retire = () => dispose(true);
  params.abortSignal?.addEventListener("abort", retire, { once: true });
  if (params.abortSignal?.aborted) retire();
  return {
    push: (item) => {
      // Suppress a duplicate child row only when its prepared identity exactly
      // matches a lifecycle identity already owned by the durable card. Unknown
      // host cohorts retain their existing prepared visibility.
      if (item.kind === "subagent" && params.ownsChildActivity?.(item.itemId)) return;
      tail = tail.then(async () => {
        if (retired) return;
        await params.assertCurrent();
        if (retired) return;
        if (!started) {
          started = true;
          await compositor.start();
        }
        await compositor.pushItemEvent(item);
      }).catch((error: unknown) => {
        params.log(`mattermost retained progress failed: ${String(error)}`);
        retire();
      });
    },
    retire,
    release: () => dispose(false),
    get retired() { return retired; },
  };
}

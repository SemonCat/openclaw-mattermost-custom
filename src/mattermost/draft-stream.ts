// Mattermost plugin module implements draft stream behavior.
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { createFinalizableDraftLifecycle } from "openclaw/plugin-sdk/channel-outbound";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { chunkMarkdownTextWithMode } from "openclaw/plugin-sdk/reply-chunking";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  createMattermostPost,
  deleteMattermostPreview,
  fetchMattermostChannelPosts,
  updateMattermostPostMessageWithReadback,
  type MattermostClient,
  type MattermostPost,
} from "./client.js";
import { resolveMattermostTextLimit } from "./text-limits.js";
import { createMattermostCompanionStream } from "./companion-stream.js";
import { stripMattermostLocalFileLinks } from "./local-file-links.js";
import { mattermostWorkDetailsProps } from "./work-details.js";

const DEFAULT_THROTTLE_MS = 1000;

type MattermostDraftPublishedPart = {
  messageId: string;
  content: string;
};

type MattermostFinalTextResolution =
  | {
      kind: "full";
      text: string;
      publishedParts: readonly MattermostDraftPublishedPart[];
    }
  | {
      kind: "remaining";
      text: string;
      publishedParts: readonly MattermostDraftPublishedPart[];
    }
  | {
      kind: "already-delivered";
      publishedParts: readonly MattermostDraftPublishedPart[];
    };

type MattermostDraftStream = {
  update: (text: string) => void;
  updateAssistantText: (text: string) => void;
  flush: () => Promise<void>;
  postId: () => string | undefined;
  isSilent: () => boolean;
  clear: () => Promise<void>;
  deleteCurrentMessage: () => Promise<void>;
  discardPending: () => Promise<void>;
  finalizeProgressStatus: (text: string) => Promise<MattermostPost | undefined>;
  seal: () => Promise<void>;
  stop: () => Promise<void>;
  forceNewMessage: () => Promise<void>;
  handoffPostIdentity: () => Promise<string | undefined>;
  settleBoundaries: () => Promise<void>;
  resolveFinalText: (text: string) => MattermostFinalTextResolution;
  promoteFinalParts: (text: string) => Promise<void>;
  findPostAfter: (postId: string) => Promise<string | undefined>;
};

function normalizeMattermostDraftText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${sliceUtf16Safe(trimmed, 0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function consumeMattermostPublishedChunk(params: {
  source: string;
  offset: number;
  chunk: string;
}): number | undefined {
  const chunk = params.chunk.trim();
  if (!chunk) {
    return params.offset;
  }
  let offset = params.offset;
  while (offset < params.source.length && /\s/.test(params.source[offset] ?? "")) {
    offset += 1;
  }
  return params.source.startsWith(chunk, offset) ? offset + chunk.length : undefined;
}

type MattermostDraftPreviewBoundaryController = {
  noteUpdate: () => void;
  noteBoundary: () => Promise<void>;
};

export function createMattermostDraftPreviewBoundaryController(params: {
  enabled: boolean;
  forceNewMessage: () => void | Promise<void>;
}): MattermostDraftPreviewBoundaryController {
  let hasStreamedContent = false;
  return {
    noteUpdate() {
      hasStreamedContent = true;
    },
    async noteBoundary() {
      if (!params.enabled) {
        return;
      }
      if (!hasStreamedContent) {
        return;
      }
      hasStreamedContent = false;
      await params.forceNewMessage();
    },
  };
}

export function createMattermostDraftStream(params: {
  client: MattermostClient;
  channelId: string;
  rootId?: string;
  initialPost?: { id: string; message?: string | null; silent?: boolean };
  silentProgress?: boolean;
  postProps?: Record<string, unknown>;
  maxChars?: number;
  throttleMs?: number;
  companion?: boolean;
  workDetails?: boolean;
  renderText?: (text: string) => string;
  chunkText?: (text: string) => string[];
  beforeCreatePost?: () => void | Promise<void>;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}): MattermostDraftStream {
  const maxChars = resolveMattermostTextLimit({
    baseUrl: params.client.baseUrl,
    textChunkLimit: params.maxChars,
  });
  const throttleMs = Math.max(250, params.throttleMs ?? DEFAULT_THROTTLE_MS);
  const streamState = { stopped: false, final: false };
  const companion = params.companion
    ? createMattermostCompanionStream(params)
    : undefined;
  let terminalAcceptedDeliveryError: Error | undefined;
  const assertNoAcceptedDeliveryFailure = () => {
    if (terminalAcceptedDeliveryError !== undefined) {
      throw terminalAcceptedDeliveryError;
    }
  };
  type DraftGeneration = {
    postId?: string;
    lastSentText: string;
    lastProviderText?: string;
    // A boundary can arrive after pending text flushed. Keep the full source so sealing can
    // replace the ellipsized preview with lossless chunks instead of retaining truncation.
    latestSourceText: string;
    latestAssistantText?: string;
    silent?: boolean;
    ready: Promise<void>;
  };
  let currentGeneration: DraftGeneration = {
    postId: params.initialPost?.id,
    lastSentText: params.initialPost?.message ?? "",
    lastProviderText: params.initialPost?.message ?? undefined,
    latestSourceText: params.initialPost?.message ?? "",
    silent: params.initialPost?.silent,
    ready: Promise.resolve(),
  };
  const sealedAssistantTexts: Array<{ text: string; requiresBlockBoundary: boolean }> = [];
  const publishedAssistantParts = new Map<string, MattermostDraftPublishedPart>();
  let finalPartsPromotionFailed = false;
  const createStreamPost = async (message: string, successor = false, silent = false) => {
    if (!successor) await params.beforeCreatePost?.();
    const details = params.workDetails ? mattermostWorkDetailsProps(message) : undefined;
    const props = details ? { ...params.postProps, openclaw_work_details: details } : params.postProps;
    const sent = companion
      ? await companion.createPost(message, silent, props)
      : await createMattermostPost(params.client, {
          channelId: params.channelId,
          message,
          rootId: params.rootId,
          silent,
          props,
        });
    return sent;
  };
  const updateCompanion = (target: DraftGeneration) => {
    if (!companion || !target.postId || streamState.stopped || streamState.final) return;
    const rendered = params.renderText?.(target.latestSourceText) ?? target.latestSourceText;
    const text = normalizeMattermostDraftText(rendered, maxChars);
    if (text) companion.update(target.postId, text);
  };
  const finishCompanion = async (target: DraftGeneration, checkpoint: boolean) => {
    if (!companion || !target.postId || !(await companion.freeze(target.postId))) return;
    try {
      if (checkpoint) {
        const rendered = params.renderText?.(target.latestSourceText) ?? target.latestSourceText;
        const text = normalizeMattermostDraftText(rendered, maxChars);
        if (text && text !== target.lastProviderText) {
          const updated = await updateMattermostPostMessageWithReadback(
            params.client, target.postId, text, ...(params.workDetails ? ["work" as const] : []),
          );
          target.lastProviderText = updated.message ?? text;
          target.lastSentText = text;
        }
      }
    } finally {
      await companion.close(target.postId);
    }
  };

  const promoteSilentAssistantPreview = async (target: DraftGeneration, text: string) => {
    if (!target.postId || !target.silent || target.latestAssistantText === undefined) return;
    const progressPostId = target.postId;
    await finishCompanion(target, false);
    // The silent marker cannot be removed by editing. Publish the answer normally
    // before retiring the progress identity, just as in the task-card successor path.
    const sent = await createStreamPost(text, true);
    target.postId = sent.id;
    target.silent = false;
    target.lastProviderText = sent.message ?? text;
    target.lastSentText = text;
    try {
      await deleteMessage(progressPostId);
    } catch (error) {
      params.warn?.(`mattermost silent progress cleanup failed: ${String(error)}`);
    }
  };

  const sendOrEditStreamMessage = async (text: string): Promise<boolean> => {
    if (streamState.stopped && !streamState.final) {
      return false;
    }
    const target = currentGeneration;
    const rendered = params.renderText?.(text) ?? text;
    const normalized = normalizeMattermostDraftText(rendered, maxChars);
    if (!normalized) {
      return false;
    }
    await target.ready;
    if (streamState.stopped && !streamState.final) {
      return false;
    }
    let editingKnownPost = false;
    try {
      await promoteSilentAssistantPreview(target, normalized);
      if (normalized === target.lastSentText) return true;
      if (target.postId) {
        editingKnownPost = true;
        const updated = await updateMattermostPostMessageWithReadback(
          params.client,
          target.postId,
          normalized,
          ...(params.workDetails ? ["work" as const] : []),
        );
        target.lastProviderText = updated.message ?? normalized;
      } else {
        target.silent = params.silentProgress === true && target.latestAssistantText === undefined;
        const sent = await createStreamPost(normalized, false, target.silent);
        target.postId = sent.id;
        target.lastProviderText = sent.message ?? normalized;
      }
      target.lastSentText = normalized;
      updateCompanion(target);
      return true;
    } catch (err) {
      const acceptedDeliveryError = isChannelPartialDeliveryError(err)
        ? toErrorObject(err, "Mattermost accepted delivery failed")
        : undefined;
      if (!editingKnownPost || acceptedDeliveryError) {
        // A failed create may already be visible. Stop before another create can be queued.
        streamState.stopped = true;
      }
      if (acceptedDeliveryError) {
        // Warning handlers can synchronously re-enter finalization; retain the failure first.
        terminalAcceptedDeliveryError = acceptedDeliveryError;
      }
      params.warn?.(
        `mattermost stream preview failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (acceptedDeliveryError) {
        throw acceptedDeliveryError;
      }
      // Consume the failed edit without changing lastSentText. A newer update can use the
      // same post, and the loop will not replay this failed text when the stream stops.
      return editingKnownPost;
    }
  };

  const clearMessageId = () => {
    currentGeneration.postId = undefined;
  };
  const isValidMessageId = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0;
  const deleteMessage = async (postId: string) => {
    await deleteMattermostPreview(params.client, postId);
  };
  const {
    loop,
    update: updateLifecycle,
    stop: stopLifecycle,
    stopForClear,
    clearWithStop,
    seal: sealLifecycle,
  } = createFinalizableDraftLifecycle({
    throttleMs,
    coalesceInFlight: true,
    state: streamState,
    sendOrEditStreamMessage,
    readMessageId: () => currentGeneration.postId,
    clearMessageId,
    isValidMessageId,
    deleteMessage,
    warn: params.warn,
    warnPrefix: "mattermost stream preview cleanup failed",
  });

  const forceNewMessage = () => {
    if (terminalAcceptedDeliveryError !== undefined) {
      return Promise.reject(terminalAcceptedDeliveryError);
    }
    if (streamState.stopped || streamState.final) {
      return Promise.resolve();
    }
    // Automatic progress is transient, including a queued preview not yet posted.
    // Retire its generation instead of sealing it as durable assistant prose.
    if (params.silentProgress && currentGeneration.latestAssistantText === undefined) {
      return deleteCurrentMessage();
    }
    // Agent boundary callbacks are fire-and-forget. Swap generations synchronously; the new
    // generation waits for the old send and seal so posts stay in publication order.
    const pendingText = loop.takePending();
    const inFlightAtBoundary = loop.waitForInFlight();
    const sealed = currentGeneration;
    const assistantText = sealed.latestAssistantText?.trim();
    let publishedAssistantOffset = 0;
    const recordPublishedAssistantPart = (messageId: string, content: string, offset: number) => {
      if (!assistantText) {
        return;
      }
      publishedAssistantParts.set(messageId, { messageId, content });
      publishedAssistantOffset =
        consumeMattermostPublishedChunk({ source: assistantText, offset, chunk: content }) ?? offset;
    };
    const boundary = (async () => {
      try {
        await sealed.ready;
        assertNoAcceptedDeliveryFailure();
        await inFlightAtBoundary;
        assertNoAcceptedDeliveryFailure();
        if (sealed.postId) await companion?.freeze(sealed.postId);
        if (streamState.stopped && !streamState.final) {
          assertNoAcceptedDeliveryFailure();
          return;
        }
        const sourceText = pendingText.trim() ? pendingText : sealed.latestSourceText;
        const rendered = params.renderText?.(sourceText) ?? sourceText;
        const finalizedText = rendered.trim();
        const chunks =
          params.chunkText?.(finalizedText) ??
          chunkMarkdownTextWithMode(finalizedText, maxChars, "length");
        const firstChunk = chunks[0];
        if (!firstChunk) {
          return;
        }
        await promoteSilentAssistantPreview(sealed, firstChunk);
        if (sealed.postId) {
          if (assistantText && (sealed.lastProviderText || sealed.lastSentText)) {
            const publishedContent = sealed.lastProviderText ?? sealed.lastSentText;
            // The existing preview remains visible if its lossless boundary edit fails.
            recordPublishedAssistantPart(sealed.postId, publishedContent, 0);
          }
          let providerFirstChunk = sealed.lastProviderText ?? firstChunk;
          if (firstChunk !== (companion ? sealed.lastProviderText : sealed.lastSentText)) {
            const updated = await updateMattermostPostMessageWithReadback(
              params.client,
              sealed.postId,
              firstChunk,
              ...(params.workDetails ? ["work" as const] : []),
            );
            providerFirstChunk = updated.message ?? firstChunk;
          }
          recordPublishedAssistantPart(sealed.postId, providerFirstChunk, 0);
        } else {
          const firstPost = await createStreamPost(
            firstChunk, false, params.silentProgress === true && !assistantText,
          );
          recordPublishedAssistantPart(firstPost.id, firstPost.message ?? firstChunk, 0);
          await companion?.close(firstPost.id);
        }
        for (const chunk of chunks.slice(1)) {
          const post = await createStreamPost(
            chunk, false, params.silentProgress === true && !assistantText,
          );
          recordPublishedAssistantPart(
            post.id,
            post.message ?? chunk,
            publishedAssistantOffset,
          );
          await companion?.close(post.id);
        }
        if (assistantText) {
          sealedAssistantTexts.push({ text: assistantText, requiresBlockBoundary: true });
        }
      } catch (err) {
        const acceptedDeliveryError = isChannelPartialDeliveryError(err)
          ? toErrorObject(err, "Mattermost accepted delivery failed")
          : undefined;
        if (acceptedDeliveryError) {
          // Publish terminal state before warning hooks can re-enter update or forceNewMessage.
          streamState.stopped = true;
          terminalAcceptedDeliveryError = acceptedDeliveryError;
        }
        const publishedAssistantPrefix = assistantText?.slice(0, publishedAssistantOffset).trim();
        if (publishedAssistantPrefix) {
          // A later physical chunk failed after this exact source prefix became durable.
          // Strip only that proven prefix; unlike a completed block, its suffix is inline.
          sealedAssistantTexts.push({
            text: publishedAssistantPrefix,
            requiresBlockBoundary: false,
          });
        }
        params.warn?.(
          `mattermost stream preview boundary flush failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (acceptedDeliveryError) {
          throw acceptedDeliveryError;
        }
      } finally {
        if (sealed.postId) await companion?.close(sealed.postId);
      }
    })();
    currentGeneration = {
      lastSentText: "",
      latestSourceText: "",
      ready: boundary,
    };
    loop.resetThrottleWindow();
    return boundary;
  };

  const handoffPostIdentity = async (): Promise<string | undefined> => {
    assertNoAcceptedDeliveryFailure();
    if (streamState.stopped || streamState.final) {
      return undefined;
    }
    // Finish the currently queued preview write before changing its owner. Once the
    // generation is swapped, later updates wait on the successor create and cannot edit
    // the post being handed to the task-card owner.
    await loop.flush();
    await currentGeneration.ready;
    assertNoAcceptedDeliveryFailure();
    const handedOff = currentGeneration;
    if (!handedOff.postId) {
      return undefined;
    }
    const preservedText = handedOff.lastProviderText ?? handedOff.lastSentText;
    if (!preservedText) {
      return undefined;
    }
    const successor: DraftGeneration = {
      lastSentText: "",
      latestSourceText: handedOff.latestSourceText,
      latestAssistantText: handedOff.latestAssistantText,
      ready: Promise.resolve(),
    };
    const handoff = (async () => {
      try {
        await finishCompanion(handedOff, true);
        const visibleText = handedOff.lastProviderText ?? handedOff.lastSentText;
        // This post continues an identity that already exists, so it must not re-enter
        // the first-result ordering hook while the task-card publish is awaiting us.
        successor.silent = handedOff.silent;
        const sent = await createStreamPost(visibleText, true, successor.silent);
        successor.postId = sent.id;
        successor.lastSentText = visibleText;
        successor.lastProviderText = sent.message ?? visibleText;
        updateCompanion(successor);
        return handedOff.postId;
      } catch (err) {
        const acceptedDeliveryError = isChannelPartialDeliveryError(err)
          ? toErrorObject(err, "Mattermost accepted delivery failed")
          : undefined;
        if (acceptedDeliveryError) {
          streamState.stopped = true;
          terminalAcceptedDeliveryError = acceptedDeliveryError;
        } else {
          // The copy was not accepted, so the original result identity remains safe to edit.
          successor.postId = handedOff.postId;
          successor.lastSentText = handedOff.lastSentText;
          successor.lastProviderText = handedOff.lastProviderText;
          successor.silent = handedOff.silent;
        }
        params.warn?.(
          `mattermost stream preview identity handoff failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (acceptedDeliveryError) {
          throw acceptedDeliveryError;
        }
        return undefined;
      }
    })();
    // The returned handoff promise reports accepted-delivery failures to its caller;
    // generation waiters read the retained terminal error before doing more work.
    successor.ready = handoff.then(
      () => undefined,
      () => undefined,
    );
    currentGeneration = successor;
    return await handoff;
  };

  const flush = async () => {
    assertNoAcceptedDeliveryFailure();
    await loop.flush();
    await currentGeneration.ready;
    assertNoAcceptedDeliveryFailure();
  };
  const discardPending = async () => {
    assertNoAcceptedDeliveryFailure();
    await stopForClear();
    await currentGeneration.ready;
    assertNoAcceptedDeliveryFailure();
    await finishCompanion(currentGeneration, false);
  };
  const finalizeProgressStatus = async (text: string): Promise<MattermostPost | undefined> => {
    if (currentGeneration.latestAssistantText !== undefined || !params.silentProgress) return;
    await discardPending();
    const target = currentGeneration;
    if (!target.postId || !target.silent || target.latestAssistantText !== undefined) return;
    try {
      const post = await updateMattermostPostMessageWithReadback(
        params.client, target.postId, text, "final",
      );
      target.postId = undefined;
      target.silent = undefined;
      return post;
    } catch (error) {
      params.warn?.(`mattermost progress status edit failed: ${String(error)}`);
      return undefined;
    }
  };
  const clear = async () => {
    assertNoAcceptedDeliveryFailure();
    await clearWithStop(discardPending);
    assertNoAcceptedDeliveryFailure();
  };
  const deleteCurrentMessage = async () => {
    assertNoAcceptedDeliveryFailure();
    const retiring = currentGeneration;
    loop.resetPending();
    const inFlight = loop.waitForInFlight();
    const retirement = clearWithStop(
      async () => {
        await retiring.ready;
        await inFlight;
        assertNoAcceptedDeliveryFailure();
        await finishCompanion(retiring, false);
      },
      {
        readMessageId: () => retiring.postId,
        clearMessageId: () => {
          retiring.postId = undefined;
        },
      },
    );
    // Claim retirement before yielding; replacement sends wait without reusing the deleted post.
    currentGeneration = { lastSentText: "", latestSourceText: "", ready: retirement };
    loop.resetThrottleWindow();
    await retirement;
    assertNoAcceptedDeliveryFailure();
  };
  const seal = async () => {
    assertNoAcceptedDeliveryFailure();
    await sealLifecycle();
    await currentGeneration.ready;
    assertNoAcceptedDeliveryFailure();
    await finishCompanion(currentGeneration, true);
  };
  const stop = async () => {
    assertNoAcceptedDeliveryFailure();
    await stopLifecycle();
    await currentGeneration.ready;
    assertNoAcceptedDeliveryFailure();
    await finishCompanion(currentGeneration, true);
  };
  const update = (text: string) => {
    if (companion && (streamState.stopped || streamState.final)) return;
    const visibleText = stripMattermostLocalFileLinks(text);
    currentGeneration.latestSourceText = visibleText;
    currentGeneration.latestAssistantText = undefined;
    updateLifecycle(visibleText);
    updateCompanion(currentGeneration);
  };
  const updateAssistantText = (text: string) => {
    if (companion && (streamState.stopped || streamState.final)) return;
    const visibleText = stripMattermostLocalFileLinks(text);
    currentGeneration.latestSourceText = visibleText;
    currentGeneration.latestAssistantText = visibleText;
    updateLifecycle(visibleText);
    updateCompanion(currentGeneration);
  };
  const settleBoundaries = async () => {
    assertNoAcceptedDeliveryFailure();
    await currentGeneration.ready;
    assertNoAcceptedDeliveryFailure();
  };
  const resolveFinalText = (text: string) => {
    const visibleText = stripMattermostLocalFileLinks(text);
    const publishedParts = [...publishedAssistantParts.values()];
    if (sealedAssistantTexts.length === 0 || finalPartsPromotionFailed) {
      return { kind: "full" as const, text: visibleText, publishedParts };
    }

    let remainingText = visibleText.trim();
    for (const sealedText of sealedAssistantTexts) {
      const completed = sealedText.text.trim();
      if (!completed || !remainingText.startsWith(completed)) {
        return { kind: "full" as const, text: visibleText, publishedParts };
      }
      const suffix = remainingText.slice(completed.length);
      // Canonical assistant block aggregation uses newline separators. A plain-space
      // suffix can be a block-local final that merely shares the prior block's prefix.
      if (sealedText.requiresBlockBoundary && suffix && !/^\r?\n/.test(suffix)) {
        return { kind: "full" as const, text: visibleText, publishedParts };
      }
      remainingText = suffix.replace(sealedText.requiresBlockBoundary ? /^(?:\r?\n)+/ : /^\s+/, "");
    }
    const currentText = currentGeneration.latestAssistantText?.trim() ?? "";
    const remaining = remainingText.trim();
    // A cumulative final may shorten the current draft without repeating sealed prose.
    if (
      currentText &&
      !remaining.startsWith(currentText) &&
      (!remaining || !currentText.startsWith(remaining))
    ) {
      return { kind: "full" as const, text: visibleText, publishedParts };
    }
    return remaining
      ? { kind: "remaining" as const, text: remaining, publishedParts }
      : { kind: "already-delivered" as const, publishedParts };
  };

  const findPostAfter = async (postId: string): Promise<string | undefined> => {
    // Root previews share the channel timeline; threaded previews check only their thread.
    const { messages } = await fetchMattermostChannelPosts(params.client, params.channelId, {
      after: postId,
      limit: 200,
      skipFetchThreads: true,
    });
    return messages.find(
      (post) =>
        !post.type?.startsWith("system_") && (!params.rootId || post.root_id === params.rootId),
    )?.id;
  };

  params.log?.(`mattermost stream preview ready (maxChars=${maxChars}, throttleMs=${throttleMs})`);

  return {
    update,
    updateAssistantText,
    flush,
    postId: () => currentGeneration.postId,
    isSilent: () => currentGeneration.silent === true,
    clear,
    deleteCurrentMessage,
    discardPending,
    finalizeProgressStatus,
    seal,
    stop,
    forceNewMessage,
    handoffPostIdentity,
    settleBoundaries,
    resolveFinalText,
    async promoteFinalParts(text) {
      if (!params.workDetails) return;
      const resolution = resolveFinalText(text);
      // A full replacement does not confirm earlier commentary as part of the answer.
      if (resolution.kind === "full") return;
      try {
        for (const part of resolution.publishedParts) {
          await updateMattermostPostMessageWithReadback(
            params.client, part.messageId, part.content, "final",
          );
        }
      } catch {
        // A collapsed sealed prefix cannot stand in for a directly visible
        // answer. Let normal delivery publish the complete final instead.
        finalPartsPromotionFailed = true;
        params.warn?.("mattermost work details promotion failed; delivering the complete final");
      }
    },
    findPostAfter,
  };
}

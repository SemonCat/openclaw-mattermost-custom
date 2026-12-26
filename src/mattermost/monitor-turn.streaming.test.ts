import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  dispatchReplyWithBufferedBlockDispatcher,
  type ReplyDispatchRuntimeInfo,
} from "openclaw/plugin-sdk/reply-runtime";
import {
  createChannelPartialDeliveryError,
  type AgentRunTerminalOutcome,
  type ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MATTERMOST_STATUS_REACTION_EMOJIS } from "./ack-reactions.js";
import { resolveMattermostAccount } from "./accounts.js";
import {
  MattermostApiError,
  sendMattermostTyping,
  type MattermostClient,
  type MattermostPost,
} from "./client.js";
import { createMattermostIngressQueue } from "./ingress-queue.js";
import { buildMattermostEventPlan } from "./monitor-event-plan.js";
import { createMattermostIngressMonitor } from "./monitor-ingress.js";
import { dispatchMattermostInboundTurn } from "./monitor-turn.js";
import { setInteractionSecret } from "./interactions.js";
import { createMattermostReactionLifecycleStore } from "./monitor-turn-reactions.js";
import { attachMattermostRestartRecoveryProgress } from "./restart-recovery-progress.js";
import { createMattermostTaskCardContinuation } from "./task-card-continuation.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import type { OpenClawConfig } from "./runtime-api.js";

const { normalSend } = vi.hoisted(() => ({
  normalSend: vi.fn<typeof import("./send.js").sendMessageMattermost>(
    async () => {
      throw new Error("expected final delivery on the existing preview identity");
    },
  ),
}));
vi.mock("./send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./send.js")>()),
  sendMessageMattermost: normalSend,
}));

type BufferedParams = Parameters<typeof dispatchReplyWithBufferedBlockDispatcher>[0];
type Dispatch = NonNullable<BufferedParams["dispatchReplyFromConfig"]>;
type Script = (
  params: Parameters<Dispatch>[0],
  delivery: ChannelInboundTurnPlan["delivery"],
) => Promise<void>;

afterEach(() => {
  vi.useRealTimers();
  normalSend.mockReset();
});

// Keep the real turn, draft, reply pipeline and SDK dispatcher. Only the host
// agent execution and external Mattermost transports are replaced.
function fixture(
  mode: "block" | "partial" | "progress" | "off",
  transport: "rest" | "companion" = "rest",
  channelType: "O" | "D" = "O",
  threadRootId: string | null = "thread-1",
) {
  const cfg: OpenClawConfig = {
    messages: { ackReaction: "" },
    channels: {
      mattermost: {
        enabled: true,
        baseUrl: "https://mattermost.example.invalid",
        botToken: "test-token",
        chatmode: "onmessage",
        groupPolicy: "open",
        streaming: { mode, transport, progress: { toolProgress: false } },
      },
    },
  };
  const calls: Array<{ path: string; method: string; body: Record<string, unknown> }> = [];
  const posts = new Map<string, MattermostPost>();
  let nextPostId = 0;
  const client: MattermostClient = {
    baseUrl: "https://mattermost.example.invalid",
    apiBaseUrl: "https://mattermost.example.invalid/api/v4",
    token: "test-token",
    request: async <T>(path: string, init?: RequestInit): Promise<T> => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      calls.push({ path, method: init?.method ?? "GET", body });
      if (path.split("?")[0] === "/posts") {
        const post = { ...body, id: `post-${++nextPostId}`, user_id: "bot" } as MattermostPost;
        if (path === "/posts?silent=true") {
          post.props = { ...post.props, silent_notification: true };
        }
        posts.set(post.id, post);
        return post as T;
      }
      const id = path.split("/")[2]!;
      if (path.split("?")[0]?.endsWith("/thread")) {
        const query = new URL(path, "https://mattermost.example.invalid").searchParams;
        const before = query.has("fromCreateAt") ? Number(query.get("fromCreateAt")) : Infinity;
        const fromPost = query.get("fromPost");
        const up = query.get("direction") === "up";
        const limit = Number(query.get("perPage"));
        const replies = [...posts.values()]
          .filter((post) => post.root_id === id && ((post.create_at ?? 0) < before ||
            (post.create_at === before && fromPost && post.id < fromPost)))
          .sort((left, right) => (left.create_at ?? 0) - (right.create_at ?? 0) ||
            left.id.localeCompare(right.id));
        if (up) replies.reverse();
        const thread = [posts.get(id), ...replies.slice(0, limit)]
          .filter((post): post is MattermostPost => post !== undefined);
        return {
          order: thread.map((post) => post.id),
          posts: Object.fromEntries(thread.map((post) => [post.id, post])),
          has_next: replies.length > limit,
        } as T;
      }
      const post = posts.get(id);
      if (path.endsWith("/patch") && post) {
        Object.assign(post, body);
        return { ...post } as T;
      }
      if (init?.method === "DELETE") posts.delete(id);
      return (post ? { ...post } : {}) as T;
    },
    fetchImpl: vi.fn(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      calls.push({ path, method: init?.method ?? "GET", body });
      return Response.json(
        path.endsWith("/capabilities")
          ? {
              protocol: 1,
              post_type: "custom_openclaw_stream",
              event: "custom_openclaw-stream_update",
              lease_ms: 15000,
              max_chars: 262144,
            }
          : { accepted: true },
      );
    }) as MattermostClient["fetchImpl"],
  };
  let script: Script = async () => {};
  let runOutcome: AgentRunTerminalOutcome = "completed";
  let progressOffer: ReplyDispatchRuntimeInfo["adoptProgressDraft"];
  const sessionKey = "agent:main:mattermost:channel:channel-1";
  const core = {
    capabilities: ["queued-source-lifecycle-v1"],
    config: { current: () => cfg },
    agent: { session: {
      listSessionEntries: () => [],
      getSessionEntry: () => ({ sessionId: "test-session", lifecycleRevision: 1 }),
      getSessionEntryAsync: async () => ({ sessionId: "test-session", lifecycleRevision: 1 }),
    } },
    channel: {
      commands: { shouldHandleTextCommands: () => true },
      routing: {
        resolveAgentRoute: () => ({
          accountId: "default",
          agentId: "main",
          sessionKey,
          mainSessionKey: sessionKey,
        }),
      },
      text: {
        resolveChunkMode: () => "length",
        resolveTextChunkLimit: () => 16383,
        resolveMarkdownTableMode: () => "off",
        convertMarkdownTables: (text: string) => text,
        chunkMarkdownTextWithMode: (text: string) => [text],
      },
      inbound: {
        run: async (params: {
          adapter: { resolveTurn: () => ChannelInboundTurnPlan };
        }) => {
          const turn = params.adapter.resolveTurn();
          await turn.afterRecord?.();
          const dispatchResult = await dispatchReplyWithBufferedBlockDispatcher({
            cfg,
            ctx: turn.ctxPayload,
            // The host attaches its capability at delivery. Private payload
            // metadata is not a published SDK API; supply that host boundary here.
            dispatcherOptions: { ...turn.dispatcherOptions,
              deliver: (payload, info) => turn.delivery.deliver(payload,
                progressOffer ? { ...info, adoptProgressDraft: progressOffer } : info),
              onError: turn.delivery.onError },
            replyOptions: turn.replyOptions,
            dispatchReplyFromConfig: async (options) => {
              await script(options, turn.delivery);
              return {
                queuedFinal: false,
                counts: options.dispatcher.getQueuedCounts(),
                [Symbol.for("openclaw.agentRunTerminalOutcome")]: runOutcome,
              };
            },
          });
          return { dispatched: true, dispatchResult };
        },
      },
    },
  };
  const monitor = {
    cfg,
    client,
    core,
    account: resolveMattermostAccount({ cfg }),
    botUserId: "bot",
    pairing: { readAllowFromStore: async () => [] },
    groupPolicy: "open",
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    logDebugMessage: vi.fn(),
    logVerboseMessage: vi.fn(),
    resources: {
      resolveChannelInfo: async () => ({
        id: "channel-1",
        type: channelType,
        name: "town-square",
      }),
      sendTypingIndicator: async (channelId: string, parentId?: string) =>
        sendMattermostTyping(client, { channelId, parentId }),
    },
  } as unknown as MattermostMonitorContext;
  const run = async (
    next: Script,
    turnAdoptionLifecycle?: Parameters<typeof dispatchMattermostInboundTurn>[1]["turnAdoptionLifecycle"],
    inbound?: MattermostPost,
  ) => {
    script = next;
    const post = inbound ?? { id: "source-post", channel_id: "channel-1", user_id: "user-1" };
    const rawText = post.message ?? "test";
    const eventPlan = await buildMattermostEventPlan(monitor, {
      channelId: "channel-1",
      senderId: post.user_id ?? "user-1",
      postId: post.id,
      threadRootId: threadRootId ?? undefined,
      dropLabel: "test",
    });
    if (!eventPlan) throw new Error("expected an accepted event plan");
    await dispatchMattermostInboundTurn(monitor, {
      eventPlan,
      post,
      rawText,
      ctxPayload: eventPlan.finalizeContext({ Body: rawText, RawBody: rawText }),
      channelHistories: new Map(),
      capturedHistory: [],
      historyKey: null,
      historyLimit: 0,
      pinnedMainDmOwner: null,
      turnAdoptionLifecycle,
      reactionLifecycleStore: createMattermostReactionLifecycleStore(),
      ackGate: {
        canDetectMention: true,
        effectiveWasMentioned: true,
        shouldBypassMention: false,
      },
    });
  };
  const final = async (params: Parameters<Dispatch>[0], text: string) => {
    params.dispatcher.sendFinalReply({ text });
    await params.dispatcher.waitForIdle();
  };
  return { run, final, calls, posts, monitor,
    setRunOutcome: (outcome: AgentRunTerminalOutcome) => { runOutcome = outcome; },
    offerProgressDraft: (offer: NonNullable<typeof progressOffer>) => { progressOffer = offer; } };
}

function seedRestartCancelledCard(f: ReturnType<typeof fixture>, earlierReplies = 0): MattermostPost {
  const now = Date.now();
  f.posts.set("thread-1", {
    id: "thread-1", channel_id: "channel-1", user_id: "user-1", create_at: now - 240_000,
  });
  for (let index = 0; index < earlierReplies; index += 1) {
    const id = `older-${index}`;
    f.posts.set(id, {
      id, channel_id: "channel-1", root_id: "thread-1",
      user_id: index < earlierReplies - 30 ? "user-2" : "user-1",
      create_at: now - 200_000 + index, message: "Earlier discussion",
    });
  }
  f.posts.set("original-input", {
    id: "original-input", channel_id: "channel-1", root_id: "thread-1", user_id: "user-1",
    create_at: now - 105_000, message: "Please verify this.",
  });
  const message = "#### Task progress · Cancelled\nCheck verification.\n\nTask cancelled: Gateway restart.\n\n##### Plan\n- [x] Inspect\n- [ ] **Verify**";
  f.posts.set("original-card", {
    id: "original-card", channel_id: "channel-1", root_id: "thread-1", user_id: "bot",
    create_at: now - 90_000, update_at: now - 60_000, message,
    props: {
      openclaw_mattermost: { version: 1, kind: "task_progress", accountId: "default",
        agentId: "main", channelId: "channel-1", threadId: "thread-1" },
      openclaw_task_progress: { version: 1, status: "cancelled", source_message: message,
        explanation: "Check verification.\n\nTask cancelled: Gateway restart.",
        steps: [{ step: "Inspect", status: "completed" }, { step: "Verify", status: "in_progress" }],
        work_sessions: [] },
    },
  });
  return { id: "resume-post", channel_id: "channel-1", root_id: "thread-1", user_id: "user-1",
    create_at: now, message: "繼續" };
}

describe("Mattermost monitor streaming boundaries", () => {
  describe("session initialization conflict", () => {
    const conflict = new Error(
      "reply session initialization conflicted for agent:main; please retry your message.",
    );
    const rejectConflict = async () => {
      throw conflict;
    };
    const ingress = (abortSignal = new AbortController().signal) => ({
      abortSignal,
      onAdopted: vi.fn(),
      onDeferred: vi.fn(),
      onAdoptionFinalizing: vi.fn(),
      onAbandoned: vi.fn(),
    });

    it.each(["thread-1", null])("completes the turn after one notice for root %s", async (root) => {
      const f = fixture("off", "rest", root ? "O" : "D", root);
      const dispatch = vi.fn(rejectConflict);
      const lifecycle = ingress();
      normalSend.mockImplementationOnce(async (_to, text, opts) => {
        opts.assertDirectAdapterHandoff?.();
        await opts.onPlatformSendDispatch?.();
        expect(lifecycle.onAdopted).not.toHaveBeenCalled();
        const result = { messageId: "notice", channelId: "channel-1" };
        return {
          ...result,
          content: text,
          receipt: createMessageReceiptFromOutboundResults({
            kind: "text",
            results: [{ channel: "mattermost", ...result }],
          }),
        };
      });

      await expect(f.run(dispatch, lifecycle)).resolves.toBeUndefined();

      expect(dispatch).toHaveBeenCalledOnce();
      expect(lifecycle.onAdopted).toHaveBeenCalledOnce();
      expect(normalSend).toHaveBeenCalledExactlyOnceWith(
        "channel:channel-1",
        expect.stringContaining("the session stayed busy"),
        expect.objectContaining({
          accountId: "default",
          replyToId: root ?? undefined,
          silent: true,
        }),
      );
    });

    it("consumes a conflict silently when source replies require the message tool", async () => {
      const f = fixture("off");
      const lifecycle = ingress();
      f.monitor.cfg.messages!.groupChat = { visibleReplies: "message_tool" };

      await expect(f.run(rejectConflict, lifecycle)).resolves.toBeUndefined();

      expect(lifecycle.onAdopted).toHaveBeenCalledOnce();
      expect(normalSend).not.toHaveBeenCalled();
    });

    it("keeps the conflict failure when the run already started", async () => {
      const f = fixture("off");

      await expect(f.run(async ({ replyOptions }) => {
        replyOptions?.onPreparedAgentRunStart?.({ runId: "already-started", transcriptStart: null });
        throw conflict;
      })).rejects.toBe(conflict);

      expect(normalSend).not.toHaveBeenCalled();
    });

    it.each(["onAdopted", "onDeferred", "onAbandoned"] as const)(
      "leaves the notice alone after ingress calls %s",
      async (callback) => {
        const f = fixture("off");
        const lifecycle = ingress();

        await expect(f.run(async ({ replyOptions }) => {
          await replyOptions?.turnAdoptionLifecycle?.[callback]?.();
          throw conflict;
        }, lifecycle)).rejects.toBe(conflict);

        expect(lifecycle[callback]).toHaveBeenCalledOnce();
        expect(lifecycle.onAdopted).toHaveBeenCalledTimes(callback === "onAdopted" ? 1 : 0);
        expect(normalSend).not.toHaveBeenCalled();
      },
    );

    it("does not offer a notice after ingress authority is cancelled", async () => {
      const f = fixture("off");
      const controller = new AbortController();
      const cancelled = new Error("ingress retired");

      await expect(f.run(async () => {
        controller.abort(cancelled);
        throw conflict;
      }, ingress(controller.signal))).rejects.toBe(cancelled);

      expect(normalSend).not.toHaveBeenCalled();
    });

    it("rechecks current config at final send handoff", async () => {
      const f = fixture("off");
      normalSend.mockImplementationOnce(async (_to, _text, opts) => {
        f.monitor.core.config.current = () => ({});
        opts.assertDirectAdapterHandoff?.();
        throw new Error("unexpected dispatch");
      });

      await expect(f.run(rejectConflict)).rejects.toThrow("inbound reply configuration changed");
    });

    it("preserves ingress failure when Mattermost definitively rejects the notice", async () => {
      const f = fixture("off");
      const lifecycle = ingress();
      const rejected = new MattermostApiError("Mattermost API 429: rate limited", 429);
      normalSend.mockImplementationOnce(async (_to, _text, opts) => {
        await opts.onPlatformSendDispatch?.();
        throw rejected;
      });

      await expect(f.run(rejectConflict, lifecycle)).rejects.toBe(rejected);
      expect(lifecycle.onAdopted).not.toHaveBeenCalled();
    });

    it.each([
      createChannelPartialDeliveryError(new Error("missing post id"), {
        visibleReplySent: true,
        messageIds: [],
      }),
      new Error("connection lost after dispatch"),
    ])("consumes the turn when retrying could duplicate the notice (%s)", async (error) => {
      const f = fixture("off");
      const lifecycle = ingress();
      normalSend.mockImplementationOnce(async (_to, _text, opts) => {
        await opts.onPlatformSendDispatch?.();
        throw error;
      });

      await expect(f.run(rejectConflict, lifecycle)).resolves.toBeUndefined();

      expect(lifecycle.onAdopted).toHaveBeenCalledOnce();
      expect(normalSend).toHaveBeenCalledOnce();
    });

    it("completes the SQLite claim after an ambiguous send and ignores the replay", async () => {
      const f = fixture("off");
      const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "mm-busy-notice-"));
      type Queue = NonNullable<Parameters<typeof createMattermostIngressMonitor>[0]["queue"]>;
      const queue = createMattermostIngressQueue<Parameters<Queue["enqueue"]>[1]>({
        accountId: "default",
        stateDir,
      });
      const enqueue = vi.spyOn(queue, "enqueue");
      const dispatch = vi.fn(rejectConflict);
      const monitor = createMattermostIngressMonitor({
        accountId: "default",
        queue,
        dispatch: (_post, _event, lifecycle) => f.run(dispatch, lifecycle),
        runtime: f.monitor.runtime,
        pollIntervalMs: 25,
      });
      const event = JSON.stringify({
        event: "posted",
        data: {
          channel_type: "O",
          post: JSON.stringify({
            id: "source-post",
            root_id: "thread-1",
            channel_id: "channel-1",
            user_id: "user-1",
            message: "test",
          }),
        },
      });
      normalSend.mockImplementationOnce(async (_to, _text, opts) => {
        opts.assertDirectAdapterHandoff?.();
        await opts.onPlatformSendDispatch?.();
        throw new Error("connection lost after dispatch");
      });

      try {
        await monitor.receive(event);
        await monitor.waitForIdle();
        expect(await queue.listClaims()).toEqual([]);
        expect(await queue.listPending()).toEqual([]);

        await monitor.receive(event);
        await monitor.waitForIdle();
        await expect(enqueue.mock.results.at(-1)?.value).resolves.toMatchObject({
          kind: "completed",
        });
        expect(dispatch).toHaveBeenCalledOnce();
        expect(normalSend).toHaveBeenCalledOnce();
      } finally {
        await monitor.stop();
        await fs.rm(stateDir, { recursive: true, force: true });
      }
    });
  });

  it.each(["settle", "continue", "completed", "child-failed", "restarted-child",
    "settled-during-publish", "failed", "cancelled"] as const)(
    "keeps earlier pending work on a normal progress reply and honors %s",
    async (outcome) => {
      const f = fixture("off");
      const parent = "agent:main:mattermost:channel:channel-1:thread:thread-1";
      const child = outcome === "continue" ? "agent:reviewer:subagent:earlier-child" :
        "agent:main:subagent:earlier-child";
      type Events = MattermostMonitorContext["core"]["events"];
      const transcripts = new Set<Parameters<Events["onSessionTranscriptUpdate"]>[0]>();
      const agents = new Set<Parameters<Events["onAgentEvent"]>[0]>();
      const events = {
        onSessionTranscriptUpdate: (listener: Parameters<Events["onSessionTranscriptUpdate"]>[0]) => {
          transcripts.add(listener);
          return () => { transcripts.delete(listener); };
        },
        onAgentEvent: (listener: Parameters<Events["onAgentEvent"]>[0]) => {
          agents.add(listener);
          return () => { agents.delete(listener); };
        },
      } as Events;
      f.monitor.core.events = events;
      const bridge = createMattermostTaskCardContinuation({ events, log: vi.fn() });
      f.monitor.taskCardContinuation = bridge;
      const entry = {
        spawnedBy: parent, spawnedBySessionId: "test-session", sessionId: "child-session",
        createdAt: Date.now() - 60_000, status: "running", label: "Earlier work",
      };
      f.monitor.core.agent.session.listSessionEntries = () => (
        outcome === "continue" ? [] : [{ sessionKey: child, entry }]
      ) as never;
      f.monitor.core.agent.session.getSessionEntry = ({ sessionKey }) => (
        sessionKey === child ? entry : { sessionId: "test-session" }
      ) as never;
      let seq = 10;
      const transcript = (message: unknown, runId?: string) => {
        for (const listener of transcripts) listener({
          target: { agentId: "main", sessionId: "test-session", sessionKey: parent },
          messageSeq: ++seq, message, runId,
        });
      };
      const lifecycle = (runId: string, sessionKey: string, data: Record<string, unknown>,
        sessionId = sessionKey === child ? "child-session" : "test-session") => {
        for (const listener of agents) listener({ runId, sessionKey, sessionId,
          stream: "lifecycle", data });
      };
      let settledDuringPublish = false;
      const request = f.monitor.client.request;
      f.monitor.client.request = async <T>(path: string, init?: RequestInit): Promise<T> => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        if (outcome === "settled-during-publish" && !settledDuringPublish &&
            path === "/posts/post-1/patch" &&
            body.props?.openclaw_task_progress?.work_session_counts?.running === 1) {
          settledDuringPublish = true;
          lifecycle("successor-child-run", child, { phase: "end" });
        }
        return request<T>(path, init);
      };
      const steps = [
        { step: "Inspect", status: "completed" as const },
        { step: "Implement", status: "in_progress" as const },
        { step: "Verify", status: "pending" as const },
        { step: "Report", status: "pending" as const },
      ];
      try {
        await f.run(async (params) => {
          params.replyOptions?.onPreparedAgentRunStart?.({ runId: "progress-run", transcriptStart: null });
          await params.replyOptions?.onPlanUpdate?.({ source: "openclaw",
            steps: outcome === "completed" ? steps.map(({ step }) => ({ step, status: "completed" })) : steps });
          const details = { status: "already_pending", pendingChildren: [{
            childSessionKey: child, runId: "child-run", state: "running", wakeArmed: true,
          }] };
          if (outcome === "continue") {
            for (const listener of agents) listener({ agentId: "main", sessionKey: parent,
              runId: "progress-run", stream: "tool", data: { name: "sessions_yield", phase: "result",
                isError: false, toolCallId: "yield", result: { details } } });
          } else {
            transcript({ role: "toolResult", __openclaw: { runId: "progress-run" },
              toolName: "sessions_yield", isError: false, content: [], details });
          }
          if (outcome === "restarted-child" || outcome === "settled-during-publish") {
            lifecycle("successor-child-run", child, { phase: "start" });
          }
          // already_pending grants no new wait claim: this parent ends normally.
          lifecycle("progress-run", parent, { phase: outcome === "failed" ? "error" : "end",
            stopReason: "stop", aborted: outcome === "cancelled" });
        });
        const card = () => f.posts.get("post-1")!;
        expect(card().props?.openclaw_mattermost).toMatchObject({ kind: "task_progress" });
        const initialStatus = outcome === "failed" ? "Failed" :
          outcome === "cancelled" ? "Cancelled" :
            outcome === "settled-during-publish" ? "Incomplete" : "In progress";
        expect(card().message).toContain(`Task progress · ${initialStatus}`);
        expect(card().props?.openclaw_task_progress).toMatchObject({
          work_session_counts: { running: outcome === "settled-during-publish" ? 0 : 1,
            completed: outcome === "settled-during-publish" ? 1 : 0 },
        });
        // A terminal from a previous child run or incarnation must not settle this work.
        lifecycle("previous-run", child, { phase: "end" });
        lifecycle("child-run", child, { phase: "end" }, "previous-child-session");
        if (outcome === "restarted-child") lifecycle("child-run", child, { phase: "end" });
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(card().message).toContain(`Task progress · ${initialStatus}`);
        if (outcome !== "settled-during-publish") {
          lifecycle(outcome === "restarted-child" ? "successor-child-run" : "child-run", child,
            { phase: outcome === "child-failed" ? "error" : "end" });
        } else expect(settledDuringPublish).toBe(true);
        if (outcome === "continue") {
          transcript({ role: "user", content: [], provenance: { kind: "inter_session",
            sourceChannel: "internal", sourceTool: "subagent_settle", sourceSessionKey: child } });
          transcript({ role: "custom", customType: "openclaw.nested-tool.v1",
            details: { runId: "continuation-run", toolName: "progress_card", isError: false,
              input: { plan: steps.map(({ step }) => ({ step, status: "completed" })) },
              result: { content: [], details: {} } } });
          transcript({ role: "assistant", __openclaw: { runId: "continuation-run" },
            stopReason: "stop", content: [] }, "continuation-run");
          lifecycle("continuation-run", parent, { phase: "end", stopReason: "stop" });
        }
        await vi.waitFor(() => {
          const status = outcome === "continue" || outcome === "completed" ? "Completed" :
            outcome === "child-failed" ? "Failed" :
              outcome === "settle" || outcome === "restarted-child" ? "Incomplete" : initialStatus;
          expect(card().message).toContain(`Task progress · ${status}`);
          expect(card().props?.openclaw_task_progress).toMatchObject({
            work_session_counts: { running: 0, completed: outcome === "child-failed" ? 0 : 1,
              failed: outcome === "child-failed" ? 1 : 0 },
          });
        });
        if (outcome !== "continue" && outcome !== "completed") {
          expect(card().message).toContain("- [ ] **Implement**");
        }
        expect(f.calls.filter(call => call.path.split("?")[0] === "/posts")).toHaveLength(1);
        expect(f.calls.filter(call => call.path.endsWith("/patch"))
          .every(call => call.path === "/posts/post-1/patch")).toBe(true);
      } finally {
        bridge.stop();
        expect(agents.size).toBe(0);
        expect(transcripts.size).toBe(0);
      }
    },
  );

  it.each([
    { beforeCleanup: false, surface: "nested", prepared: false },
    { beforeCleanup: true, surface: "nested", prepared: false },
    { beforeCleanup: false, surface: "wrapped", prepared: false },
    { beforeCleanup: false, surface: "wrapped", prepared: true },
    { beforeCleanup: false, surface: "direct", prepared: true },
    { beforeCleanup: false, surface: "live", prepared: true },
    { beforeCleanup: true, surface: "live", prepared: true },
  ])("updates the yielded task card across separated exec wakes (before cleanup: $beforeCleanup, save: $surface, prepared session: $prepared)", async ({ beforeCleanup, surface, prepared }) => {
    vi.useFakeTimers();
    const f = fixture("off");
    type Events = MattermostMonitorContext["core"]["events"];
    const transcripts = new Set<Parameters<Events["onSessionTranscriptUpdate"]>[0]>();
    const agents = new Set<Parameters<Events["onAgentEvent"]>[0]>();
    const receipt = Promise.withResolvers<"completed">();
    const target = { agentId: "main", sessionId: "test-session",
      sessionKey: "agent:main:mattermost:channel:channel-1:thread:thread-1" };
    if (prepared) f.monitor.core.agent.session.getSessionEntry = () => undefined;
    const initialExec = Promise.withResolvers<"completed">();
    const getPendingExecContinuations = vi.fn((scope: typeof target & { runId: string }) =>
      scope.runId === "first-exec-wake" ? [receipt.promise]
        : scope.runId === "original-run" ? [initialExec.promise] : []);
    const events: Events & { getPendingExecContinuations: typeof getPendingExecContinuations } = {
      getPendingExecContinuations,
      onSessionTranscriptUpdate: (listener) => {
        transcripts.add(listener);
        return () => { transcripts.delete(listener); };
      },
      onAgentEvent: (listener) => {
        agents.add(listener);
        return () => { agents.delete(listener); };
      },
    };
    f.monitor.core.events = events;
    const continuation = createMattermostTaskCardContinuation({ events, log: vi.fn() });
    f.monitor.taskCardContinuation = continuation;
    let messageSeq = 0;
    const emit = (message: unknown, runId?: string) => {
      for (const listener of transcripts) listener({ target, messageSeq: ++messageSeq, message, runId });
    };
    const lifecycle = (runId: string, data: Record<string, unknown>) => {
      for (const listener of agents) listener({
        ...target, runId, stream: "lifecycle", data,
      });
    };
    const tool = (runId: string, name: string, args: unknown, details: unknown, content: unknown[] = []) => {
      const id = `${runId}-${name}`;
      emit({ role: "assistant", __openclaw: { runId }, stopReason: "toolUse",
        content: [{ type: "toolCall", id, name, arguments: args }] });
      if (surface === "live") {
        for (const listener of agents) listener({
          ...target, runId, stream: "tool", seq: messageSeq, ts: Date.now(),
          data: { phase: "start", name, toolCallId: id, args },
        });
        // Core persists text-only tool results without broadcasting their rows.
        for (const listener of agents) listener({
          agentId: target.agentId, deliverySessionKey: target.sessionKey, runId,
          stream: "tool", seq: messageSeq, ts: Date.now(),
          data: { phase: "result", name, toolCallId: id, isError: false, result: { content, details } },
        } as Parameters<typeof listener>[0]);
        messageSeq++;
        return;
      }
      emit({ role: "toolResult", __openclaw: { runId }, toolName: name, toolCallId: id,
        isError: false, content, details });
    };
    const yieldRun = (runId: string) => {
      if (surface !== "nested") tool(runId, "sessions_yield", {}, { status: "yielded" });
      emit({ role: "assistant", __openclaw: { runId }, stopReason: "aborted",
        content: [{ type: "text", text: "" }], errorMessage: surface === "live" ? undefined : "Agent run aborted" }, runId);
      messageSeq -= 1;
      lifecycle(runId, { phase: "finishing", stopReason: "aborted", aborted: false });
      lifecycle(runId, { phase: "end", executionSettled: true, stopReason: "end_turn",
        yielded: true, livenessState: "paused", aborted: false,
        terminalReceipt: { runId, sessionId: target.sessionId, successfulToolNames: ["sessions_yield"] } });
    };
    const wake = (origin: string) => emit({
      role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId: origin },
    });
    const plan = (completed: number) => [
      { step: "Deploy candidate", status: completed > 0 ? "completed" : "in_progress" },
      { step: "Verify scheduled run", status: completed === 2 ? "completed" : "pending" },
    ] as const;
    const savePlan = (runId: string, completed: number, revision: number) => {
      const args = { plan: plan(completed) };
      const details = { revision, steps: { completed, total: 2 } };
      if (surface === "nested") {
        emit({ role: "custom", customType: "openclaw.nested-tool.v1", display: true,
          excludeFromContext: true, content: "", details: { runId, toolName: "progress_card",
            scopeId: runId, afterEntryId: null, startOrder: 0, parentToolCallId: `${runId}-wrapper`,
            toolCallId: `${runId}-progress`, startedAt: 1, timestamp: 1,
            input: args, isError: false, result: { content: [], details } }, timestamp: 1 });
      } else if (surface === "direct" || surface === "live") {
        tool(runId, "progress_card", { ...args, markdown: `Saved revision ${revision}` }, details);
      } else {
        const descriptor = { id: "openclaw:core:progress_card", name: "progress_card", source: "openclaw" };
        const content = [{ type: "text", text: `Progress card updated (rev ${revision}, ${completed}/2 done)` }];
        tool(runId, "dispatch_action", { id: descriptor.id, args }, undefined, [{
            type: "text", text: JSON.stringify({ tool: descriptor, result: { content, details } }),
          }]);
      }
    };
    const firstWake = () => {
      wake("original-run");
      savePlan("first-exec-wake", 1, 13);
      if (surface !== "nested") {
        tool("first-exec-wake", "exec", { title: "Check scheduled run", command: "private command" },
          { status: "running", sessionId: "process-2" });
      }
      yieldRun("first-exec-wake");
      initialExec.resolve("completed");
    };
    try {
      await f.run(async ({ replyOptions }) => {
        emit({ role: "user", content: [], __openclaw: {
          senderId: "user-1", transport: { channel: "mattermost", messageId: "source-post" },
        } });
        const transcriptStart = prepared
          ? { ...target, storePath: "/sessions.db", generation: null, maxSeq: null }
          : null;
        replyOptions?.onPreparedAgentRunStart?.({ runId: "original-run", transcriptStart });
        await replyOptions?.onPlanUpdate?.({ source: "openclaw", steps: [...plan(0)] });
        if (surface === "live") {
          tool("original-run", "exec", { title: "Build candidate" },
            { status: "running", sessionId: "process-1", tail: "private output" });
          await vi.advanceTimersByTimeAsync(0);
          expect(f.posts.get("post-1")?.message).toContain("Build candidate · Running");
        }
        yieldRun("original-run");
        if (beforeCleanup) firstWake();
      });
      expect(f.posts.get("post-1")?.message).toContain("Task progress · In progress");

      if (!beforeCleanup) firstWake();
      await vi.advanceTimersByTimeAsync(0);
      const intermediateCard = f.posts.get("post-1")?.message;
      expect(intermediateCard).toContain("Task progress · In progress");
      expect(intermediateCard).toContain("- [x] Deploy candidate");
      if (surface === "live") {
        expect(intermediateCard).toContain("Saved revision 13");
        expect(intermediateCard).toContain("##### Processes");
        expect(intermediateCard).toContain("Check scheduled run · Running");
        expect(intermediateCard).toContain("Build candidate · Completed");
        expect(JSON.stringify(f.posts.get("post-1"))).not.toMatch(/private command|private output|process-1|process-2/);
      }

      emit({ role: "user", provenance: { kind: "inter_session", sourceChannel: "internal",
        sourceTool: "subagent_settle", sourceSessionKey: "agent:main:subagent:settled-child" } });
      yieldRun("requester-settle");
      await vi.advanceTimersByTimeAsync(0);
      expect(f.posts.get("post-1")?.message).toBe(intermediateCard);

      wake("first-exec-wake");
      savePlan("second-exec-wake", 2, 14);
      const final = await f.monitor.client.request<MattermostPost>("/posts", {
        method: "POST", body: JSON.stringify({
          channel_id: "channel-1", root_id: "thread-1", message: "Scheduled run verified.",
        }),
      });
      lifecycle("second-exec-wake", { phase: "finishing", stopReason: "toolUse", aborted: false });
      lifecycle("second-exec-wake", { phase: "end", stopReason: "toolUse", aborted: false,
        executionSettled: true, terminalReply: { disposition: "empty" },
        terminalReceipt: { runId: "second-exec-wake", sessionId: target.sessionId,
          sourceReplyDelivered: true, successfulToolNames: ["progress_card", "message"] },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.posts.get("post-1")?.message).toContain("Task progress · In progress");
      receipt.resolve("completed");
      await vi.advanceTimersByTimeAsync(0);

      expect(f.posts.get("post-1")?.message).toContain("Task progress · Completed");
      expect(f.posts.get("post-1")?.message).toContain("- [x] Verify scheduled run");
      if (surface === "live") expect(f.posts.get("post-1")?.message).toContain("Check scheduled run · Completed");
      expect(getPendingExecContinuations).toHaveBeenCalledWith({ ...target, runId: "first-exec-wake" });
      expect(f.posts.get("post-2")?.message).toBe("Scheduled run verified.");
      const writes = f.calls.filter(call => call.path.startsWith("/posts"));
      expect(writes.filter(call => call.method === "POST").map(call => call.body.message))
        .toEqual([expect.stringContaining("Task progress · In progress"), "Scheduled run verified."]);
      expect(writes.filter(call => call.path.endsWith("/patch")).every(call =>
        call.path === "/posts/post-1/patch")).toBe(true);
      expect(writes.findIndex(call => call.body.message === intermediateCard))
        .toBeLessThan(writes.findIndex(call => call.body.message === final.message));
      expect(writes.at(-1)?.path).toBe("/posts/post-1/patch");
    } finally {
      continuation.stop();
    }
  });

  it.each([
    { freshCard: false, finalWake: true },
    { freshCard: true, finalWake: true },
    { freshCard: false, finalWake: false },
    { freshCard: true, finalWake: false },
  ])("keeps direct exec continuation isolated (fresh card: $freshCard, final wake: $finalWake)", async ({ freshCard, finalWake }) => {
    vi.useFakeTimers();
    const f = fixture("off");
    type Events = MattermostMonitorContext["core"]["events"];
    const transcripts = new Set<Parameters<Events["onSessionTranscriptUpdate"]>[0]>();
    const agents = new Set<Parameters<Events["onAgentEvent"]>[0]>();
    const target = { agentId: "main", sessionId: "test-session",
      sessionKey: "agent:main:mattermost:channel:channel-1:thread:thread-1" };
    const pending = new Map<string, Set<Promise<"completed">>>();
    const registerExec = (origin: string) => {
      const { promise, resolve } = Promise.withResolvers<"completed">();
      const receipts = pending.get(origin) ?? new Set();
      receipts.add(promise);
      pending.set(origin, receipts);
      return () => {
        receipts.delete(promise);
        resolve("completed");
      };
    };
    const events = {
      getPendingExecContinuations: (scope: typeof target & { runId: string }) =>
        scope.agentId === target.agentId && scope.sessionId === target.sessionId &&
        scope.sessionKey === target.sessionKey ? [...pending.get(scope.runId) ?? []] : [],
      onSessionTranscriptUpdate: (listener: Parameters<Events["onSessionTranscriptUpdate"]>[0]) => {
        transcripts.add(listener);
        return () => { transcripts.delete(listener); };
      },
      onAgentEvent: (listener: Parameters<Events["onAgentEvent"]>[0]) => {
        agents.add(listener);
        return () => { agents.delete(listener); };
      },
    };
    f.monitor.core.events = events;
    const bridge = createMattermostTaskCardContinuation({ events, log: vi.fn() });
    f.monitor.taskCardContinuation = bridge;
    let seq = 0;
    const emit = (message: unknown, messageSeq = ++seq) => {
      for (const listener of transcripts) listener({
        target, message, messageSeq, messageId: `row-${messageSeq}`,
      });
    };
    const tool = (runId: string, name: string, args: unknown, details: unknown, isError = false) => {
      const id = `${runId}-${name}-${seq}`;
      emit({ role: "assistant", __openclaw: { runId }, stopReason: "toolUse",
        content: [{ type: "toolCall", id, name, arguments: args }] });
      emit({ role: "toolResult", __openclaw: { runId }, toolName: name, toolCallId: id,
        isError, content: [], details });
    };
    const yieldRun = (runId: string) => {
      tool(runId, "sessions_yield", {}, { status: "yielded" });
      for (const listener of agents) listener({
        ...target, runId, stream: "lifecycle", data: {
          phase: "end", executionSettled: true, stopReason: "end_turn", yielded: true,
          livenessState: "paused", aborted: false,
          terminalReceipt: { runId, sessionId: target.sessionId, successfulToolNames: ["sessions_yield"] },
        },
      });
    };
    const wake = (origin: string) => emit({
      role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId: origin },
    });
    const human = (postId: string, steerTargetRunId?: string) => ({
      role: "user", __openclaw: { steerTargetRunId, senderId: "user-1",
        transport: { channel: "mattermost", messageId: postId } },
    });
    const plan = (completed: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({ step: `Step ${index + 1}`,
        status: index < completed ? "completed" as const : "pending" as const }));
    const markdown = (revision: number) => `**Evidence checked at revision ${revision}**`;
    const save = (runId: string, revision: number, completed: number, count = 5) =>
      tool(runId, "progress_card", { plan: plan(completed, count), markdown: markdown(revision) }, { revision });
    const expectCard = (status: string, completed: number, count = 5, revision?: number) => {
      const card = f.posts.get("post-1");
      expect(card?.root_id).toBe("thread-1");
      expect(card?.props?.openclaw_task_progress).toMatchObject({ status, steps: plan(completed, count) });
      expect(card?.message?.match(/^- \[x\] Step /gm) ?? []).toHaveLength(completed);
      expect(card?.message?.match(/^- \[ \] Step /gm) ?? []).toHaveLength(count - completed);
      if (revision) expect(card?.message).toContain(markdown(revision));
    };
    const inbound = (id: string) => ({ id, channel_id: "channel-1", user_id: "user-1" });
    try {
      const finishFirstExec = registerExec("run-1");
      const finishSecondExec = registerExec("run-1");
      await f.run(async ({ replyOptions }) => {
        replyOptions?.onPreparedAgentRunStart?.({ runId: "run-1", transcriptStart: null });
        tool("run-1", "progress_card", {}, { status: "skipped" });
        const steerEntered = Promise.withResolvers<void>();
        const cardCreated = Promise.withResolvers<void>();
        const steered = f.run(async () => {
          steerEntered.resolve();
          await cardCreated.promise;
          emit(human("steer"));
          const steerSeq = seq;
          save("run-1", 7, 1, 3);
          emit(human("steer", "run-1"), steerSeq);
          emit(human("steer"), steerSeq);
        }, undefined, inbound("steer"));
        await steerEntered.promise;
        await replyOptions?.onPlanUpdate?.({ source: "openclaw", steps: plan(1, 3) });
        cardCreated.resolve();
        await steered;
        save("run-1", 8, 1, 3);
        yieldRun("run-1");
      });
      expectCard("in_progress", 1, 3);

      wake("run-1");
      yieldRun("run-2");
      finishFirstExec();
      await vi.advanceTimersByTimeAsync(0);
      expectCard("in_progress", 1, 3);

      let finishPriorExec = finishSecondExec;
      for (const [run, origin, revision, completed, count] of [
        ["run-3", "run-1", 9, 1, 4], ["run-4", "run-3", 10, 2, 4],
        ["run-5", "run-4", 11, 3, 5], ["run-6", "run-5", 12, 4, 5],
      ] as const) {
        wake(origin);
        save(run, revision, completed, count);
        const finishExec = registerExec(run);
        yieldRun(run);
        finishPriorExec();
        finishPriorExec = finishExec;
        await vi.advanceTimersByTimeAsync(0);
        expectCard("in_progress", completed, count, revision);
      }
      const writesBeforeFollowup = f.calls.length;
      await f.run(async ({ replyOptions }) => {
        replyOptions?.onPreparedAgentRunStart?.({ runId: "run-7", transcriptStart: null });
        emit(human("followup"));
        if (freshCard) await replyOptions?.onPlanUpdate?.({ source: "openclaw", steps: [
          { step: "Independent checklist", status: "pending" },
        ] });
        yieldRun("run-7");
      }, undefined, inbound("followup"));
      expectCard("in_progress", 4, 5, 12);
      expect(f.calls.slice(writesBeforeFollowup).some(call => call.path === "/posts/post-1/patch")).toBe(false);
      if (freshCard) {
        expect(f.posts.get("post-2")?.root_id).toBe("thread-1");
        expect(f.posts.get("post-2")?.message).toContain("- [ ] Independent checklist");
      }
      wake("unknown-origin");
      save("unrelated-wake", 100, 5);
      await vi.advanceTimersByTimeAsync(0);
      expectCard("in_progress", 4, 5, 12);
      if (freshCard) expect(f.posts.get("post-2")?.message).toContain("- [ ] Independent checklist");

      if (!finalWake) {
        finishPriorExec();
        await vi.advanceTimersByTimeAsync(0);
        expectCard("incomplete", 4, 5, 12);
        expect(f.posts.get("post-1")?.message).toContain("Task progress · Incomplete");
        if (freshCard) expect(f.posts.get("post-2")?.message).toContain("- [ ] Independent checklist");
        expect(f.calls.filter(call => call.path.split("?")[0] === "/posts")).toHaveLength(freshCard ? 2 : 1);
        return;
      }

      wake("run-6");
      tool("run-8", "progress_card", { plan: plan(0, 1), markdown: "**Skipped update**" }, { status: "skipped" });
      await vi.advanceTimersByTimeAsync(0);
      expectCard("in_progress", 4, 5, 12);
      save("run-8", 13, 5);
      await vi.advanceTimersByTimeAsync(0);
      expectCard("in_progress", 5, 5, 13);
      if (freshCard) expect(f.posts.get("post-2")?.message).toContain("- [ ] Independent checklist");
      await f.run(async ({ replyOptions }) => {
        emit(human("queued"));
        replyOptions?.onPreparedAgentRunStart?.({ runId: "run-9", transcriptStart: null });
        save("run-9", 14, 0);
      }, undefined, inbound("queued"));
      finishPriorExec();
      await vi.advanceTimersByTimeAsync(0);
      expectCard("completed", 5, 5, 13);
      expect(f.calls.filter(call => call.path.split("?")[0] === "/posts")).toHaveLength(freshCard ? 2 : 1);
      if (freshCard) {
        expect(f.posts.get("post-2")?.message).toContain("- [ ] Independent checklist");
        expect(f.posts.get("post-2")?.message).not.toContain(markdown(13));
      }
    } finally {
      bridge.stop();
    }
  });

  it.each(["waiting", "active child", "no new run"] as const)("settles prior card and fresh reply for %s", async (boundary) => {
    const f = fixture("off");
    type Events = MattermostMonitorContext["core"]["events"];
    const agents = new Set<Parameters<Events["onAgentEvent"]>[0]>();
    const events = {
      onSessionTranscriptUpdate: () => () => {},
      onAgentEvent: (listener: Parameters<Events["onAgentEvent"]>[0]) => {
        agents.add(listener);
        return () => { agents.delete(listener); };
      },
    };
    f.monitor.core.events = events;
    const continuation = createMattermostTaskCardContinuation({ events, log: vi.fn() });
    f.monitor.taskCardContinuation = continuation;
    normalSend.mockImplementation(async (_to, message) => {
      const post = await f.monitor.client.request<MattermostPost>("/posts", {
        method: "POST",
        body: JSON.stringify({ channel_id: "channel-1", root_id: "thread-1", message }),
      });
      return { messageId: post.id, channelId: "channel-1" };
    });
    try {
      await f.run(async ({ replyOptions }) => {
        replyOptions?.onPreparedAgentRunStart?.({ runId: "original-run", transcriptStart: null });
        await replyOptions?.onPlanUpdate?.({
          steps: [{ step: "Verify scheduled run", status: "in_progress" }],
        });
        if (boundary === "active child") {
          await replyOptions?.onVisibleWorkSessions?.([{ sessionKey: "child-session" }]);
        }
        for (const listener of agents) listener({
          runId: "original-run", stream: "lifecycle",
          sessionKey: "agent:main:mattermost:channel:channel-1:thread:thread-1",
          data: { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" },
        });
      });
      expect(f.posts.get("post-1")?.message).toContain("Task progress · In progress");

      await f.run(async (params) => {
        if (boundary !== "no new run") {
          params.replyOptions?.onPreparedAgentRunStart?.({ runId: "followup-run", transcriptStart: null });
        }
        await f.final(params, "Here is the status.");
      }, undefined, {
        id: "followup-post", channel_id: "channel-1", user_id: "user-1", message: "Any update?",
      });

      const trackingEnded = boundary === "waiting";
      await vi.waitFor(() => expect(f.posts.get("post-1")?.props?.openclaw_task_progress)
        .toMatchObject({
          status: trackingEnded ? "incomplete" : "in_progress",
          steps: [{ step: "Verify scheduled run", status: "in_progress" }],
        }));
      expect(f.posts.get("post-2")?.message).toBe("Here is the status.");
      const writes = f.calls.filter(({ path }) => path.startsWith("/posts"));
      expect(writes.map(({ path, method }) => [method, path])).toEqual([
        ["POST", "/posts?silent=true"],
        ...(boundary === "no new run" ? [] : [["PUT", "/posts/post-1/patch"]]),
        ["POST", "/posts"],
      ]);
      if (boundary === "no new run") {
        await f.run(async (params) => {
          params.replyOptions?.onPreparedAgentRunStart?.({ runId: "fresh-run", transcriptStart: null });
          await f.final(params, "I’ll check again.");
        }, undefined, {
          id: "fresh-post", channel_id: "channel-1", user_id: "user-1", message: "Please check again.",
        });
        expect(f.posts.get("post-1")?.message).toContain("Task progress · Incomplete");
        expect(f.calls.filter(({ path }) => path.startsWith("/posts"))
          .slice(writes.length).map(({ path, method }) => [method, path])).toEqual([
          ["PUT", "/posts/post-1/patch"],
          ["POST", "/posts"],
        ]);
      }
    } finally {
      continuation.stop();
    }
  });

  it.each([
    "no-receipt", "wrong-run", "wrong-transcript", "tool-error", "not-pending",
    "paused", "foreign-parent", "foreign-incarnation", "missing-incarnation",
    "terminal-child", "unknown-status", "replaced-child", "replaced-parent", "no-plan",
  ] as const)("does not adopt historical or unproven work (%s)", async (boundary) => {
    const f = fixture("off");
    const parent = "agent:main:mattermost:channel:channel-1:thread:thread-1";
    const child = "agent:reviewer:subagent:earlier-child";
    type Listener = Parameters<MattermostMonitorContext["core"]["events"]["onSessionTranscriptUpdate"]>[0];
    let transcript: Listener | undefined;
    f.monitor.core.events = { onSessionTranscriptUpdate: (listener: Listener) => {
      transcript = listener;
      return () => { transcript = undefined; };
    } } as never;
    const entry = {
      spawnedBy: boundary === "foreign-parent" ? "another-thread" : parent,
      spawnedBySessionId: boundary === "foreign-incarnation" ? "previous-parent" :
        boundary === "missing-incarnation" ? undefined : "test-session",
      sessionId: "child-session", createdAt: Date.now() - 60_000,
      status: boundary === "terminal-child" ? "done" : boundary === "unknown-status" ? undefined : "running",
    };
    let parentSessionId = "test-session";
    f.monitor.core.agent.session.listSessionEntries = () => [{ sessionKey: child, entry }] as never;
    f.monitor.core.agent.session.getSessionEntry = ({ sessionKey }) => (
      sessionKey === child ? entry : { sessionId: parentSessionId }
    ) as never;
    await f.run(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "progress-run", transcriptStart: null });
      if (boundary !== "no-plan") await params.replyOptions?.onPlanUpdate?.({
        steps: [{ step: "Implement", status: "in_progress" }],
      });
      if (boundary !== "no-receipt") transcript?.({
        target: { agentId: "main", sessionId: boundary === "wrong-transcript" ? "previous-parent" : "test-session",
          sessionKey: parent },
        messageSeq: 1,
        message: { role: "toolResult", __openclaw: { runId: boundary === "wrong-run" ? "previous-run" : "progress-run" },
          toolName: "sessions_yield", isError: boundary === "tool-error", content: [],
          details: { status: boundary === "not-pending" ? "nothing_pending" : "already_pending",
            pendingChildren: [{ childSessionKey: child, runId: "child-run",
              state: boundary === "paused" ? "paused" : "running", wakeArmed: true }] } },
      });
      if (boundary === "replaced-child") entry.sessionId = "replacement-child";
      if (boundary === "replaced-parent") parentSessionId = "replacement-parent";
    });
    expect(transcript).toBeUndefined();
    if (boundary === "no-plan") expect(f.posts.size).toBe(0);
    else {
      expect(f.posts.get("post-1")?.message).toContain("Task progress · Incomplete");
      expect(f.posts.get("post-1")?.props?.openclaw_task_progress).toMatchObject({
        work_sessions: [], work_session_counts: { running: 0 },
      });
    }
  });

  it("shows admitted children and background processes independently on the existing plan", async () => {
    vi.useFakeTimers();
    const f = fixture("off");
    const parent = "agent:main:mattermost:channel:channel-1:thread:thread-1";
    const child = "agent:reviewer:subagent:review";
    f.monitor.core.agent.session.getSessionEntry = ({ sessionKey }) => {
      if (sessionKey === parent) return { sessionId: "test-session" } as never;
      return { sessionId: "child-session", spawnedBy: parent,
        spawnedBySessionId: sessionKey === child ? "test-session" : "foreign",
        label: "Review fonts", status: "running" } as never;
    };
    type Events = MattermostMonitorContext["core"]["events"];
    let emit!: Parameters<Events["onAgentEvent"]>[0];
    f.monitor.core.events = { onAgentEvent(listener) { emit = listener; return () => {}; },
      onSessionTranscriptUpdate: () => () => {} };
    const result = (name: string, details: unknown, extra = {}) => emit({
      agentId: "main", sessionKey: parent, runId: "parent", stream: "tool",
      data: { name, phase: "result", toolCallId: name, result: { details }, isError: false, ...extra },
    });
    await f.run(async ({ replyOptions }) => {
      replyOptions?.onPreparedAgentRunStart?.({ runId: "parent", transcriptStart: null });
      result("exec", { status: "running", sessionId: "hidden" }, { hideFromChannelProgress: true });
      result("exec", { status: "running", sessionId: "a" });
      result("exec", { status: "running", sessionId: "a" });
      result("exec", { status: "running", sessionId: "b" });
      result("sessions_spawn", { status: "accepted", childSessionKey: "foreign", runId: "wrong" });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.posts.size).toBe(0);
      await replyOptions?.onPlanUpdate?.({ steps: [{ step: "Publish", status: "in_progress" }] });
      result("sessions_spawn", { status: "accepted", childSessionKey: child, runId: "reviewer" });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.posts.get("post-1")?.message).toContain("Review fonts · Running");
      result("process", { sessions: [{ sessionId: "a", status: "failed" },
        { sessionId: "b", status: "completed", exitReason: "manual-cancel" },
        { sessionId: "other", status: "completed", name: "unrelated" }] });
      emit({ sessionKey: child, runId: "reviewer", stream: "lifecycle", data: { phase: "end" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.posts.get("post-1")?.props?.openclaw_task_progress).toMatchObject({
        status: "in_progress", work_sessions: [{ label: "Review fonts", status: "completed" }],
        processes: [{ label: "Background process 2", status: "cancelled" },
          { label: "Background process 1", status: "failed" }],
      });
    });
    expect(f.posts.size).toBe(1);
  });

  it("resolves cross-agent creation in the child key's owning store", async () => {
    const f = fixture("off");
    const parent = "agent:main:mattermost:channel:channel-1:thread:thread-1";
    const child = "agent:reviewer:subagent:cross-agent-child";
    const reads: Array<{ agentId?: string; sessionKey: string }> = [];
    f.monitor.core.agent.session.getSessionEntry = (scope) => {
      reads.push(scope);
      if (scope.sessionKey === parent) return { sessionId: "test-session" } as never;
      if (scope.sessionKey === child && scope.agentId === undefined) return {
        sessionId: "reviewer-session", spawnedBy: parent, spawnedBySessionId: "test-session",
        label: "Review API", status: "queued",
      } as never;
      return undefined;
    };
    await f.run(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "parent-run", transcriptStart: null });
      await params.replyOptions?.onVisibleWorkSessions?.([], { createdSessionKey: child });
      expect(f.posts.get("post-1")?.message).toContain("Review API · Queued");
      expect(f.posts.get("post-1")?.props?.openclaw_mattermost).toMatchObject({ kind: "subagent_progress" });
    });
    expect(reads.filter((scope) => scope.sessionKey === child)).toEqual([{ sessionKey: child }]);
  });
  it("keeps cleanup-only child discovery descriptive after an ordinary non-streamed final", async () => {
    const f = fixture("off");
    const sequence: string[] = [];
    normalSend.mockImplementationOnce(async () => {
      sequence.push("final");
      return { messageId: "normal-final", channelId: "channel-1" } as never;
    });
    f.monitor.core.agent.session.listSessionEntries = () => {
      sequence.push("discovery");
      return [{ sessionKey: "suppressed-child", entry: {
        spawnedBy: "agent:main:mattermost:channel:channel-1:thread:thread-1",
        createdAt: Date.now(), status: "running", label: "Private child",
      } }] as never;
    };
    await f.run(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "plain-parent", transcriptStart: null });
      await f.final(params, "Visible final");
    });
    expect(sequence).toEqual(["final", "discovery"]);
    expect(f.calls.filter((call) => call.path.split("?")[0] === "/posts")).toEqual([]);
    expect(f.posts.size).toBe(0);
  });
  it.each(["no-plan", "late-plan", "after-commentary"] as const)(
    "admits no-URL children before their first lifecycle and preserves physical card/result order (%s)",
    async (boundary) => {
      vi.useFakeTimers();
      const f = fixture("partial");
      const parent = "agent:main:mattermost:channel:channel-1:thread:thread-1";
      const child = "agent:main:subagent:live-child";
      let onAgentEvent: ((event: any) => void) | undefined;
      f.monitor.core.events = { onAgentEvent: (listener: typeof onAgentEvent) => {
        onAgentEvent = listener; return () => { onAgentEvent = undefined; };
      } } as never;
      f.monitor.core.agent.session.getSessionEntry = ({ sessionKey }) => (
        sessionKey === child ? { sessionId: "child-session", spawnedBy: parent,
          spawnedBySessionId: "test-session", label: "Inspect API", status: "queued" }
          : { sessionId: "test-session" }
      ) as never;
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId: "parent-run", transcriptStart: null });
        if (boundary === "after-commentary") {
          await params.replyOptions?.onPartialReply?.({ text: "Early commentary" });
          await vi.advanceTimersByTimeAsync(1200);
        }
        await params.replyOptions?.onVisibleWorkSessions?.([], { createdSessionKey: child });
        expect(f.posts.get("post-1")?.props?.openclaw_mattermost).toMatchObject({ kind: "subagent_progress" });
        expect(f.posts.get("post-1")?.message).toContain("Inspect API · Queued");
        onAgentEvent?.({ runId: "child-run", sessionKey: child, sessionId: "child-session", seq: 1,
          stream: "lifecycle", data: { phase: "start" } });
        if (boundary !== "no-plan") {
          await params.replyOptions?.onPlanUpdate?.({ steps: [{ step: "Report findings", status: "completed" }] });
          expect(f.posts.get("post-1")?.props?.openclaw_mattermost).toMatchObject({ kind: "task_progress" });
        }
        await params.replyOptions?.onPartialReply?.({ text: "Final answer" });
        await vi.advanceTimersByTimeAsync(1200);
        await f.final(params, "Final answer");
      });
      expect(f.posts.get("post-1")?.message).toContain("· In progress");
      onAgentEvent?.({ runId: "child-run", sessionKey: child, sessionId: "child-session", seq: 2,
        stream: "lifecycle", data: { phase: "end" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.posts.get("post-1")?.message).toContain("· Completed");
      expect(f.posts.get("post-2")?.message).toBe("Final answer");
      expect(f.posts.get("post-2")?.props?.openclaw_work_details).toBeUndefined();
      const creates = f.calls.filter((call) => call.path.split("?")[0] === "/posts");
      expect(creates).toHaveLength(2);
      expect(f.calls.filter((call) => call.body.message === "Final answer" && call.method === "PUT")
        .every((call) => call.path === "/posts/post-2/patch")).toBe(true);
      if (boundary === "after-commentary") {
        const successor = f.calls.indexOf(creates[1]);
        expect(f.calls.findIndex((call) => call.path === "/posts/post-1/patch" &&
          String(call.body.message).startsWith("#### Task progress"))).toBeGreaterThan(successor);
      }
    },
  );

  it.each(["parent-read", "child-read", "foreign-parent", "foreign-incarnation", "publish"] as const)(
    "isolates child presentation failure or foreign creation admission (%s)", async (failure) => {
      const f = fixture("off");
      const parent = "agent:main:mattermost:channel:channel-1:thread:thread-1";
      f.monitor.core.agent.session.getSessionEntry = ({ sessionKey }) => {
        if (failure === "parent-read" && sessionKey === parent ||
            failure === "child-read" && sessionKey !== parent) throw new Error("metadata unavailable");
        return (sessionKey === parent ? { sessionId: "test-session" } : {
          spawnedBy: failure === "foreign-parent" ? "foreign-parent" : parent,
          spawnedBySessionId: failure === "foreign-incarnation" ? "old-session" : "test-session",
          sessionId: "child-session", label: "Inspect", status: "queued",
        }) as never;
      };
      if (failure === "publish") f.monitor.client.request = async () => { throw new Error("REST unavailable"); };
      let childExecuted = false;
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId: "parent-run", transcriptStart: null });
        await expect(Promise.resolve(params.replyOptions?.onVisibleWorkSessions?.([],
          { createdSessionKey: "child" }))).resolves.toBeUndefined();
        childExecuted = true;
      });
      expect(childExecuted).toBe(true);
      expect(f.posts.size).toBe(0);
    },
  );

  it.each((["rest", "companion"] as const).flatMap(transport =>
    (["partial", "block", "progress"] as const).map(mode => ({ transport, mode }))))(
    "keeps $transport $mode previews and task cards free of standalone Stop controls",
    async ({ transport, mode }) => {
      vi.useFakeTimers();
      const f = fixture(mode, transport);
      f.monitor.account.config.streaming!.progress!.toolProgress = true;
      setInteractionSecret("default", "test-token");
      if (mode === "progress") {
        normalSend.mockImplementationOnce(async () => ({
          messageId: "final-post", channelId: "channel-1",
        }) as never);
      }
      const expectNoStop = () => {
        expect(f.posts.size).toBeGreaterThan(0);
        for (const post of f.posts.values()) {
          expect(post.props).not.toHaveProperty("openclaw_preview_stop");
          expect(JSON.stringify(post.props)).not.toContain("openclawstop");
        }
        expect(JSON.stringify(f.calls)).not.toContain("openclaw_preview_stop");
        expect(JSON.stringify(f.calls)).not.toContain("openclawstop");
      };
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId: "run-without-stop", transcriptStart: null });
        await params.replyOptions?.onPlanUpdate?.({
          steps: [{ step: "Inspect", status: "in_progress" }],
        });
        await params.replyOptions?.onItemEvent?.({
          itemId: "read-1", kind: "tool", name: "read", phase: "start", status: "running",
        });
        await params.replyOptions?.onPartialReply?.({ text: "Working" });
        await vi.advanceTimersByTimeAsync(1200);
        expect([...f.posts.values()].some(post =>
          (post.props?.openclaw_mattermost as { kind?: string })?.kind === "turn_result",
        )).toBe(true);
        expectNoStop();
        await params.replyOptions?.onPlanUpdate?.({
          steps: [{ step: "Inspect", status: "completed" }],
        });
        await f.final(params, "All done.");
      });
      expectNoStop();
      expect(f.posts.get("post-1")?.message).toContain("Task progress · Completed");
      if (mode === "progress") {
        expect(normalSend).toHaveBeenCalledOnce();
        expect(normalSend.mock.calls[0]).toContain("All done.");
      } else {
        expect([...f.posts.values()].some(post => post.message === "All done.")).toBe(true);
      }
    },
  );

  it.each((["rest", "companion"] as const).flatMap(transport =>
    (["before", "after"] as const).map(retirement => ({ transport, retirement }))))(
    "completes the original card when a native terminal-only settle retires its $transport progress draft $retirement lifecycle publication",
    async ({ transport, retirement }) => {
      const f = fixture("progress", transport);
      f.monitor.account.config.replyToMode = "first";
      f.monitor.account.config.streaming!.progress!.toolProgress = true;
      setInteractionSecret("default", "test-token");
      type Events = MattermostMonitorContext["core"]["events"];
      const transcripts = new Set<Parameters<Events["onSessionTranscriptUpdate"]>[0]>();
      const agents = new Set<Parameters<Events["onAgentEvent"]>[0]>();
      const events = {
        onSessionTranscriptUpdate: (listener: Parameters<Events["onSessionTranscriptUpdate"]>[0]) => {
          transcripts.add(listener); return () => { transcripts.delete(listener); };
        },
        onAgentEvent: (listener: Parameters<Events["onAgentEvent"]>[0]) => {
          agents.add(listener); return () => { agents.delete(listener); };
        },
      } as Events;
      f.monitor.core.events = events;
      const bridge = createMattermostTaskCardContinuation({ events, log: vi.fn() });
      f.monitor.taskCardContinuation = bridge;
      const parent = "agent:main:mattermost:channel:channel-1:thread:thread-1";
      const child = "agent:main:subagent:known-child";
      const successor = "announce:requester-settle:main:parent:cohort:yield-1";
      let retained: Parameters<NonNullable<ReplyDispatchRuntimeInfo["adoptProgressDraft"]>>[0] | undefined;
      f.offerProgressDraft(draft => { retained = draft; return true; });
      f.monitor.core.agent.session.listSessionEntries = () => [{
        sessionKey: child, entry: { spawnedBy: parent, createdAt: Date.now(), status: "done" },
      }] as never;
      const lifecycle = (runId: string, data: Record<string, unknown>) => {
        for (const listener of agents) listener({ runId, sessionKey: parent, stream: "lifecycle", data });
      };
      const emit = (messageSeq: number, message: unknown, runId?: string) => {
        for (const listener of transcripts) listener({
          target: { agentId: "main", sessionId: "test-session", sessionKey: parent },
          messageSeq, message, runId,
        });
      };
      try {
        await f.run(async (params) => {
          params.replyOptions?.onPreparedAgentRunStart?.({ runId: "initial-run", transcriptStart: null });
          await params.replyOptions?.onPlanUpdate?.({
            source: "openclaw", steps: [{ step: "Verify candidate", status: "completed" }],
          });
          await params.replyOptions?.onItemEvent?.({
            itemId: "work", kind: "tool", name: "exec", phase: "start", status: "running",
          });
          lifecycle("initial-run", {
            phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn",
          });
          await f.final(params, "Waiting for child settlement");
        });
        expect(retained).toBeDefined();
        expect(f.posts.get("post-1")?.message).toContain("Task progress · In progress");
        emit(860, { role: "user", display: false, provenance: {
          kind: "inter_session", sourceSessionKey: child,
          sourceChannel: "internal", sourceTool: "subagent_settle",
        }, content: [] });
        emit(861, { role: "assistant", __openclaw: { runId: successor },
          stopReason: "stop", content: [{ type: "text", text: "Final delivered separately" }] }, successor);
        if (retirement === "before") retained!.retire();
        lifecycle(successor, { phase: "end", stopReason: "stop", executionSettled: true });
        if (retirement === "after") retained!.retire();
        await vi.waitFor(() => expect(f.posts.get("post-1")?.message).toContain("Task progress · Completed"));
        expect(f.posts.get("post-1")?.message).toContain("- [x] Verify candidate");
        expect(f.posts.get("post-1")?.message).not.toContain("Final delivered separately");
        expect(f.posts.get("post-1")?.props?.openclaw_mattermost).toMatchObject({ kind: "task_progress" });
        const writes = f.calls.filter(call => call.path === "/posts/post-1/patch").length;
        emit(862, { role: "user", provenance: { kind: "internal_system", sourceTool: "exec" }, content: [] });
        emit(863, { role: "assistant", __openclaw: { runId: "internal-exec" },
          stopReason: "stop", content: [{ type: "text", text: "NO_REPLY" }] }, "internal-exec");
        lifecycle("internal-exec", { phase: "end", stopReason: "stop" });
        for (let i = 0; i < 60; i++) await Promise.resolve();
        expect(f.calls.filter(call => call.path === "/posts/post-1/patch")).toHaveLength(writes);
      } finally { retained?.retire(); bridge.stop(); }
    },
  );

  it.each(["rest", "companion"] as const)(
    "retires transient execution progress while preserving the card and final with %s transport",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("block", transport);
      f.monitor.account.config.streaming!.progress!.toolProgress = true;
      setInteractionSecret("default", "test-token");
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId: "retained-run", transcriptStart: null });
        await params.replyOptions?.onPlanUpdate?.({
          steps: [{ step: "Inspect", status: "in_progress" }],
        });
        await params.replyOptions?.onItemEvent?.({
          itemId: "read-1", kind: "tool", name: "read", phase: "start", status: "running",
        });
        await vi.advanceTimersByTimeAsync(1200);
        const preview = f.posts.get("post-2")!;
        expect(preview.message).toContain("Read");
        expect(preview.props).not.toHaveProperty("openclaw_preview_stop");
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "All done." });
        await vi.advanceTimersByTimeAsync(1200);
        await params.replyOptions?.onPlanUpdate?.({
          steps: [{ step: "Inspect", status: "completed" }],
        });
        await f.final(params, "All done.");
      });
      expect(f.posts.get("post-1")?.message).toContain("Task progress · Completed");
      expect(f.posts.has("post-2")).toBe(false);
      expect(f.posts.get("post-3")?.message).toBe("All done.");
      expect(f.posts.get("post-3")?.props?.openclaw_mattermost).toMatchObject({ kind: "turn_result" });
      expect(f.posts.get("post-3")?.props).not.toHaveProperty("attachments");
      expect(f.posts.get("post-3")?.props).not.toHaveProperty("openclaw_preview_stop");
      const settled = f.calls.length;
      await vi.advanceTimersByTimeAsync(2400);
      expect(f.calls).toHaveLength(settled);
      expect(f.calls.filter((call) => call.method === "DELETE")).toEqual([
        expect.objectContaining({ path: "/posts/post-2" }),
      ]);
    },
  );

  it("delivers both final answers from a same-turn follow-up in progress mode", async () => {
    vi.useFakeTimers();
    const f = fixture("progress", "companion");
    f.monitor.account.config.streaming!.progress!.toolProgress = true;
    const firstAnswer = "The request reports credits.";
    const followupAnswer = "The previous route has its own ledger.";
    const sendVisiblePost: typeof import("./send.js").sendMessageMattermost = async (
      _to,
      text,
      options,
    ) => {
      const post = await f.monitor.client.request<MattermostPost>("/posts", {
        method: "POST",
        body: JSON.stringify({
          channel_id: "channel-1",
          root_id: options.replyToId,
          message: text,
        }),
      });
      const result = { channel: "mattermost" as const, channelId: "channel-1", messageId: post.id };
      return {
        ...result,
        content: text,
        receipt: createMessageReceiptFromOutboundResults({ kind: "text", results: [result] }),
      };
    };
    normalSend.mockImplementationOnce(sendVisiblePost).mockImplementationOnce(sendVisiblePost);

    await f.run(async (params) => {
      expect(params.replyOptions?.disableBlockStreaming).toBe(true);
      await params.replyOptions?.onItemEvent?.({
        itemId: "read-1", kind: "tool", name: "read", phase: "start", status: "running",
      });
      await vi.advanceTimersByTimeAsync(1200);
      expect(f.posts.get("post-1")?.type).toBe("custom_openclaw_stream");
      await params.replyOptions?.onAssistantMessageStart?.();
      await params.replyOptions?.onPartialReply?.({ text: firstAnswer });
      await params.replyOptions?.onItemEvent?.({
        itemId: "read-2", kind: "tool", name: "read", phase: "start", status: "running",
      });
      await params.replyOptions?.onAssistantMessageStart?.();
      await params.replyOptions?.onPartialReply?.({ text: followupAnswer });
      params.dispatcher.sendFinalReply({ text: firstAnswer });
      params.dispatcher.sendFinalReply({ text: followupAnswer });
      await params.dispatcher.waitForIdle();
    });

    expect(f.calls.filter(
      (call) => call.path.startsWith("/posts") && ["POST", "DELETE"].includes(call.method),
    ).map((call) => [call.method, call.path])).toEqual([
      ["POST", "/posts?silent=true"],
      ["POST", "/posts"],
      ["DELETE", "/posts/post-1"],
      ["POST", "/posts"],
    ]);
    expect([...f.posts.values()].map((post) => [post.id, post.root_id, post.message])).toEqual([
      ["post-2", "thread-1", firstAnswer],
      ["post-3", "thread-1", followupAnswer],
    ]);
  });

  it.each(["rest", "companion"] as const)(
    "retires a completed %s execution preview without control cleanup requests",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("progress", transport);
      f.monitor.account.config.streaming!.progress!.toolProgress = true;
      normalSend.mockImplementationOnce(async () => ({
        messageId: "final-post", channelId: "channel-1",
      }) as never);
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId: "completed-run", transcriptStart: null });
        await params.replyOptions?.onPlanUpdate?.({
          steps: [{ step: "Inspect", status: "in_progress" }],
        });
        await params.replyOptions?.onItemEvent?.({
          itemId: "read-1", kind: "tool", name: "read", phase: "start", status: "running",
        });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.get("post-2")?.props).not.toHaveProperty("attachments");
        await params.replyOptions?.onPlanUpdate?.({
          steps: [{ step: "Inspect", status: "completed" }],
        });
        await f.final(params, "All done.");
      });
      expect(f.posts.get("post-1")?.message).toContain("Task progress · Completed");
      expect(f.posts.has("post-2")).toBe(false);
      expect(normalSend).toHaveBeenCalledOnce();
      expect(f.calls.filter(call => call.path === "/posts/post-2" && call.method === "DELETE")).toHaveLength(1);
      expect(f.calls.some(call => call.path === "/posts/post-2" && call.method === "GET")).toBe(false);
      expect(f.calls.some(call => call.path === "/posts/post-2/patch" && call.body.props !== undefined)).toBe(false);
    },
  );

  it.each([
    { child: "hidden", timing: "before", outcome: "completed" },
    { child: "hidden", timing: "split", outcome: "completed" },
    { child: "hidden", timing: "after", outcome: "completed" },
    { child: "known", timing: "before", outcome: "completed" },
    { child: "hidden", timing: "before", outcome: "partial" },
    { child: "hidden", timing: "before", outcome: "error" },
    { child: "hidden", timing: "before", outcome: "aborted" },
    { child: "foreign", timing: "before", outcome: "fenced" },
    { child: "hidden", timing: "before", outcome: "human" },
    { child: "hidden", timing: "before", outcome: "no-plan" },
  ].flatMap(scenario => [
    { ...scenario, preview: "partial" as const },
    { ...scenario, preview: "progress" as const },
  ]))("projects $child-child settlement around original cleanup ($timing, $outcome, $preview)", async ({ child, timing, outcome, preview }) => {
    const f = fixture(preview, preview === "progress" ? "companion" : "rest");
    if (preview === "progress") setInteractionSecret("default", "test-token");
    f.monitor.account.config.replyToMode = "first";
    f.monitor.account.config.streaming!.progress!.toolProgress = preview === "progress";
    type Draft = Parameters<NonNullable<ReplyDispatchRuntimeInfo["adoptProgressDraft"]>>[0];
    let retained: Draft | undefined;
    const adopt = vi.fn((draft: Draft) => { retained = draft; return true; });
    if (preview === "progress") f.offerProgressDraft(adopt);
    type Events = MattermostMonitorContext["core"]["events"];
    const transcriptListeners = new Set<Parameters<Events["onSessionTranscriptUpdate"]>[0]>();
    const agentListeners = new Set<Parameters<Events["onAgentEvent"]>[0]>();
    const events = {
      onSessionTranscriptUpdate: (listener: Parameters<Events["onSessionTranscriptUpdate"]>[0]) => {
        transcriptListeners.add(listener);
        return () => { transcriptListeners.delete(listener); };
      },
      onAgentEvent: (listener: Parameters<Events["onAgentEvent"]>[0]) => {
        agentListeners.add(listener);
        return () => { agentListeners.delete(listener); };
      },
    } as Events;
    f.monitor.core.events = events;
    const bridge = createMattermostTaskCardContinuation({ events, log: vi.fn() });
    f.monitor.taskCardContinuation = bridge;
    const parent = "agent:main:mattermost:channel:channel-1:thread:thread-1";
    f.monitor.core.agent.session.listSessionEntries = () => [{
      sessionKey: "hidden-child",
      entry: { spawnedBy: parent, createdAt: Date.now(), status: "done", lastRunId: "child-run" },
    }] as never;
    let seq = 262;
    const emit = (message: unknown, runId?: string) => {
      for (const listener of transcriptListeners) listener({
        target: { agentId: "main", sessionId: "test-session", sessionKey: parent },
        messageSeq: ++seq, message, runId,
      });
    };
    const lifecycle = (runId: string, data: Record<string, unknown>) => {
      for (const listener of agentListeners) listener({ runId, sessionKey: parent, stream: "lifecycle", data });
    };
    const plan = ["Inspect", "Implement", "Verify"];
    const input = () => emit({ role: "user", provenance: {
      kind: "inter_session", sourceChannel: "internal", sourceTool: "subagent_settle",
      sourceSessionKey: child === "foreign" ? "foreign-child" : "hidden-child",
    }, content: [] });
    const complete = () => {
      emit({ role: "custom", customType: "openclaw.nested-tool.v1",
        display: true, excludeFromContext: true, content: "", timestamp: Date.now(),
        details: { runId: "successor-run", scopeId: "scope", afterEntryId: null, startOrder: 0,
          toolCallId: "progress-call", toolName: "progress_card", isError: false,
          startedAt: Date.now(), timestamp: Date.now(),
          input: { plan: plan.map((step, i) => ({
            step, status: outcome === "partial" && i === 2 ? "pending" : "completed",
          })) },
          result: { content: [], details: { revision: 4, steps: { completed: 3, total: 3 } } } } });
      emit({ role: "toolResult", __openclaw: { runId: "successor-run" },
        toolName: "dispatch_action", isError: false, content: [] });
      emit({ role: "assistant", __openclaw: { runId: "successor-run" },
        stopReason: outcome === "error" || outcome === "aborted" ? outcome : "stop",
        content: [{ type: "text", text: "Delivered separately" }] }, "successor-run");
      lifecycle("successor-run", { phase: outcome === "error" ? "error" : "end",
        aborted: outcome === "aborted" });
    };
    try {
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId: "initial-run", transcriptStart: null });
        if (outcome !== "no-plan") await params.replyOptions?.onPlanUpdate?.({
          source: "openclaw",
          steps: plan.map((step, i) => ({ step, status: i < 2 ? "completed" : "in_progress" })),
        });
        if (child === "known") params.replyOptions?.onVisibleWorkSessions?.([{ sessionKey: "hidden-child" }]);
        lifecycle("initial-run", { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" });
        if (outcome !== "no-plan") {
          expect(f.posts.get("post-1")?.message).toContain("Task progress · In progress");
          expect(f.posts.get("post-1")?.message).toContain("- [ ] **Verify**");
        }
        // A hidden child has no onVisibleWorkSessions callback. Core commits
        // its native settle input before the original inbound owner returns.
        if (timing !== "after") input();
        if (outcome === "human") emit({ role: "user", content: [{ type: "text", text: "Correction" }] });
        if (timing === "before") complete();
        if (outcome !== "no-plan") {
          // Candidate rows cannot edit until original cleanup proves the child.
          expect(f.posts.get("post-1")?.message).toContain("- [ ] **Verify**");
        }
        if (preview === "progress" && outcome !== "no-plan") {
          await params.replyOptions?.onItemEvent?.({
            itemId: "initial-tool", kind: "tool", name: "read", phase: "start", status: "running",
          });
          await f.final(params, "Waiting for delegated work");
          expect(adopt).toHaveBeenCalledOnce();
          expect(f.calls.some(call => call.path.endsWith("/capabilities"))).toBe(true);
          expect(f.posts.get("post-2")?.type).toBe("custom_openclaw_stream");
          expect(f.posts.get("post-2")?.root_id).toBe("thread-1");
          expect(f.calls.some(call => call.path.endsWith("/close") && call.body.post_id === "post-2")).toBe(true);
        }
      });
      if (timing !== "before") {
        expect(f.posts.get("post-1")?.message).toContain("Task progress · In progress");
        if (preview === "progress") {
          retained!.push({ itemId: "successor-tool", kind: "tool", name: "exec", phase: "start", status: "running" });
          await vi.waitFor(() => expect(f.posts.get("post-2")?.message).toContain("Exec"), { timeout: 2000 });
          expect(f.posts.get("post-1")?.message).not.toContain("Exec");
        }
        if (timing === "after") input();
        complete();
      }
      // Let queued continuation writes settle before asserting negative fences.
      for (let i = 0; i < 100; i++) await Promise.resolve();
      const status = outcome === "error" ? "Failed" : outcome === "aborted" ? "Cancelled"
        : outcome === "partial" ? "Incomplete" : ["fenced", "human"].includes(outcome) ? "In progress" : "Completed";
      if (outcome === "no-plan") expect(f.posts.size).toBe(0);
      else {
        await vi.waitFor(() => expect(f.posts.get("post-1")?.message).toContain(`Task progress · ${status}`));
        if (outcome === "completed") {
          for (const step of plan) expect(f.posts.get("post-1")?.message).toContain(`- [x] ${step}`);
        }
        if (["fenced", "human"].includes(outcome)) {
          expect(f.posts.get("post-1")?.message).toContain("- [ ] **Verify**");
        }
      }
      expect(f.calls.filter(call => call.path.split("?")[0] === "/posts"))
        .toHaveLength(outcome === "no-plan" ? 0 : preview === "progress" ? 2 : 1);
      expect(f.calls.filter(call => call.path.endsWith("/patch"))
        .every(call => call.path === "/posts/post-1/patch" ||
          preview === "progress" && call.path === "/posts/post-2/patch")).toBe(true);
    } finally {
      retained?.retire();
      bridge.stop();
    }
  });

  it.each(["before-result", "after-commentary"] as const)(
    "keeps DM task progress and the successor result in the inbound thread (%s plan)",
    async (boundary) => {
      vi.useFakeTimers();
      const f = fixture("partial", "rest", "D");
      f.monitor.account.config.replyToMode = "first";
      await f.run(async (params) => {
        await params.replyOptions?.onPartialReply?.({ text: "Early commentary" });
        if (boundary === "after-commentary") {
          await vi.advanceTimersByTimeAsync(1200);
          expect(f.posts.get("post-1")?.message).toBe("Early commentary");
          expect(f.posts.get("post-1")?.props?.openclaw_work_details).toMatchObject({
            source_message: "Early commentary",
          });
        } else {
          expect(f.posts.size).toBe(0);
        }
        await params.replyOptions?.onPlanUpdate?.({
          steps: [{ step: "Inspect", status: "in_progress" }],
        });
        await params.replyOptions?.onToolStart?.({ name: "read", toolCallId: "tool-1" });
        await params.replyOptions?.onPartialReply?.({ text: "Found the answer." });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.get("post-1")?.props?.openclaw_mattermost).toMatchObject({
          kind: "task_progress",
        });
        expect(f.posts.get("post-2")?.props?.openclaw_mattermost).toMatchObject({
          kind: "turn_result",
        });
        await params.replyOptions?.onPlanUpdate?.({
          steps: [{ step: "Inspect", status: "completed" }],
        });
        await f.final(params, "Found the answer.");
      });
      const creates = f.calls.filter((call) => call.path.split("?")[0] === "/posts");
      expect(creates).toHaveLength(2);
      expect(creates.map((call) => call.body.root_id)).toEqual(["thread-1", "thread-1"]);
      if (boundary === "after-commentary") {
        expect(creates[1]?.body.message).toBe("Early commentary");
      }
      expect(f.posts.get("post-1")?.message).toContain("Task progress · Completed");
      expect(f.posts.get("post-2")?.message).toBe("Found the answer.");
      expect(f.posts.get("post-1")?.props?.openclaw_work_details).toBeUndefined();
      expect(f.posts.get("post-2")?.props?.openclaw_work_details).toBeUndefined();
      if (boundary === "after-commentary") {
        const successor = f.calls.indexOf(creates[1]!);
        const claim = f.calls.findIndex((call) => call.path === "/posts/post-1/patch" &&
          String(call.body.message).startsWith("#### Task progress"));
        expect(successor).toBeGreaterThan(0);
        expect(claim).toBeGreaterThan(successor);
      } else {
        expect(creates[0]?.body.props).toMatchObject({openclaw_mattermost: {kind: "task_progress"}});
        expect(creates[1]?.body.props).toMatchObject({openclaw_mattermost: {kind: "turn_result"}});
      }
      const answerWrites = f.calls.filter(
        (call) => call.method === "PUT" && call.body.message === "Found the answer.",
      );
      expect(answerWrites.length).toBeGreaterThan(0);
      expect(answerWrites.every((call) => call.path === "/posts/post-2/patch")).toBe(true);
      expect(normalSend).not.toHaveBeenCalled();
    },
  );

  it.each(["before-result", "after-commentary"] as const)(
    "keeps a late %s plan above the result and finalizes host cancellation",
    async (boundary) => {
      vi.useFakeTimers();
      const f = fixture("partial");
      type AgentListener = Parameters<MattermostMonitorContext["core"]["events"]["onAgentEvent"]>[0];
      let onAgentEvent: AgentListener | undefined;
      f.monitor.core.events = {
        onAgentEvent: (listener: AgentListener) => {
          onAgentEvent = listener;
          return () => { onAgentEvent = undefined; };
        },
      } as never;
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId: "run-plan-cancel", transcriptStart: null });
        if (boundary === "after-commentary") {
          await params.replyOptions?.onPartialReply?.({ text: "Early commentary" });
          await vi.advanceTimersByTimeAsync(1200);
        }
        await params.replyOptions?.onPlanUpdate?.({
          steps: [{ step: "Inspect", status: "in_progress" }],
        });
        await params.replyOptions?.onPartialReply?.({ text: "Still working" });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.get("post-1")?.message).toContain("Task progress");
        expect(f.posts.get("post-1")?.props?.openclaw_mattermost).toMatchObject({ kind: "task_progress" });
        const result = f.posts.get("post-2")!;
        expect(result.props?.openclaw_mattermost).toMatchObject({ kind: "turn_result" });
        expect(result.props).not.toHaveProperty("attachments");
        onAgentEvent?.({
          runId: "run-plan-cancel", stream: "lifecycle", data: { phase: "end", aborted: true },
        });
        await f.final(params, "Stopped.");
      });
      expect(f.posts.get("post-1")?.message).toContain("Cancelled");
      expect(f.posts.get("post-1")?.message).toContain("Task cancelled; reason unavailable.");
      expect(f.posts.get("post-2")?.message).toBe("Stopped.");
      expect(f.posts.get("post-2")?.props).not.toHaveProperty("attachments");
      expect(f.calls.filter((call) => call.path.split("?")[0] === "/posts")).toHaveLength(2);
      const writes = f.calls.filter((call) => call.method === "PUT");
      expect(writes.some((call) => call.path === "/posts/post-2/patch" && call.body.message === "Stopped.")).toBe(true);
    },
  );

  it.each([
    { outcome: "aborted", cardStatus: "Cancelled" },
    { outcome: "failed", cardStatus: "Failed" },
  ] as const)("settles a $outcome run from the dispatch result alone", async ({ outcome, cardStatus }) => {
    const f = fixture("off");
    f.monitor.cfg.messages = {
      ackReaction: "eyes",
      ackReactionScope: "all",
      statusReactions: { enabled: true },
    };
    f.setRunOutcome(outcome);
    normalSend.mockResolvedValueOnce({ channelId: "channel-1", messageId: "outcome-reply" });
    await f.run(async (params) => {
      await params.replyOptions?.onPlanUpdate?.({
        steps: [{ step: "Inspect", status: "in_progress" }],
      });
      await f.final(params, outcome === "aborted" ? "Stopped." : "The run failed.");
    });

    expect(f.posts.get("post-1")?.message).toContain(`Task progress · ${cardStatus}`);
    const reactions = f.calls.filter((call) =>
      call.path === "/reactions" || call.path.startsWith("/users/bot/posts/source-post/reactions/"),
    );
    expect(reactions.some((call) => call.method === "DELETE")).toBe(true);
    const addedEmojis = reactions.filter((call) => call.method === "POST").map((call) => call.body.emoji_name);
    expect(addedEmojis).not.toContain(MATTERMOST_STATUS_REACTION_EMOJIS.done);
    if (outcome === "failed") {
      expect(addedEmojis).toContain(MATTERMOST_STATUS_REACTION_EMOJIS.error);
    } else {
      expect(addedEmojis).not.toContain(MATTERMOST_STATUS_REACTION_EMOJIS.error);
    }
  });

  it("records a post-dispatch provider failure on the task card above the error reply", async () => {
    const f = fixture("off");
    type AgentListener = Parameters<MattermostMonitorContext["core"]["events"]["onAgentEvent"]>[0];
    let onAgentEvent: AgentListener | undefined;
    f.monitor.core.events = {
      onAgentEvent: (listener: AgentListener) => {
        onAgentEvent = listener;
        return () => { onAgentEvent = undefined; };
      },
    } as never;
    normalSend.mockImplementationOnce(async (_to, text) => {
      const post = await f.monitor.client.request<MattermostPost>("/posts", {
        method: "POST",
        body: JSON.stringify({ channel_id: "channel-1", root_id: "thread-1", message: text }),
      });
      return { channelId: "channel-1", messageId: post.id };
    });
    const errorReply = "The AI request was sent, but its outcome could not be confirmed.";

    await f.run(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "provider-failure", transcriptStart: null });
      await params.replyOptions?.onPlanUpdate?.({
        steps: [
          { step: "Inspect", status: "completed" },
          { step: "Implement", status: "in_progress" },
        ],
      });
      onAgentEvent?.({
        runId: "provider-failure", stream: "lifecycle", data: {
          phase: "error",
          error: "SECRET_DIAGNOSTIC",
          errorObservation: {
            providerErrorCode: "PROVIDER_POST_DISPATCH_AMBIGUITY",
            providerRuntimeFailureKind: "unclassified",
          },
        },
      });
      params.dispatcher.sendFinalReply({ text: errorReply, isError: true });
      await params.dispatcher.waitForIdle();
    });

    expect(f.calls.filter((call) => call.method === "POST" && call.path.startsWith("/posts")).map(
      (call) => call.path,
    )).toEqual(["/posts?silent=true", "/posts"]);
    expect(f.calls.at(-1)?.path).toBe("/posts/post-1/patch");
    const card = f.posts.get("post-1");
    expect(card?.message).toContain("Task progress · Failed");
    expect(card?.message).toContain("- [x] Inspect");
    expect(card?.message).toContain("Task failed: the AI request was sent, but its outcome is unknown. Check for completed work before retrying.");
    expect(card?.message).not.toContain("SECRET_DIAGNOSTIC");
    expect(card?.props?.openclaw_task_progress).toMatchObject({ status: "failed", source_message: card?.message });
    expect(f.posts.get("post-2")?.message).toBe(errorReply);
    expect(normalSend).toHaveBeenCalledOnce();
  });

  it("records a Gateway restart on the original task card after clearing transient progress", async () => {
    vi.useFakeTimers();
    const f = fixture("progress");
    f.monitor.account.config.streaming!.progress!.toolProgress = true;
    const restart = Object.assign(new Error("agent run aborted for restart"), {
      name: "AbortError",
      code: "OPENCLAW_RESTART_ABORT",
    });
    await expect(f.run(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "interrupted-run", transcriptStart: null });
      await params.replyOptions?.onPlanUpdate?.({
        steps: [
          { step: "Inspect", status: "completed" },
          { step: "Implement", status: "in_progress" },
        ],
      });
      await params.replyOptions?.onItemEvent?.({
        itemId: "tool-1", kind: "tool", name: "read", phase: "start", status: "running",
      });
      await vi.advanceTimersByTimeAsync(1200);
      expect([...f.posts.keys()]).toEqual(["post-1", "post-2"]);
      throw restart;
    })).rejects.toBe(restart);

    expect([...f.posts.keys()]).toEqual(["post-1"]);
    const card = f.posts.get("post-1");
    expect(card?.message).toContain("Task progress · Cancelled");
    expect(card?.message).toContain("- [x] Inspect");
    expect(card?.props).toMatchObject({
      openclaw_mattermost: {
        kind: "task_progress",
        requester: { postId: "source-post", senderId: "user-1" },
      },
      openclaw_task_progress: {
        status: "cancelled",
        explanation: "Task cancelled: Gateway restart.",
        source_message: card?.message,
      },
    });
    expect(f.calls.filter((call) => call.method === "DELETE")).toEqual([
      expect.objectContaining({ path: "/posts/post-2" }),
    ]);
  });

  it.each(["same-run steer", "new run"] as const)(
    "routes a %s without losing the recovered task card",
    async (admission) => {
      const f = fixture("off");
      // The incident had 149 posts, with the request and card at 146 and 147.
      const inbound = seedRestartCancelledCard(f, 144);
      const newerCount = admission === "same-run steer" ? 2 : 200;
      for (let index = 0; index < newerCount; index++) {
        const id = `later-${String(index).padStart(3, "0")}`;
        f.posts.set(id, { ...inbound, id, create_at: inbound.create_at! - 1000, message: "Later reply" });
      }
      const requester = { postId: "original-input", senderId: "user-1" };
      Object.assign(f.posts.get("original-card")!.props!.openclaw_mattermost!, { requester });
      const target = { agentId: "main", sessionId: "test-session",
        sessionKey: "agent:main:mattermost:channel:channel-1:thread:thread-1" };
      type Events = MattermostMonitorContext["core"]["events"];
      const agents = new Set<Parameters<Events["onAgentEvent"]>[0]>();
      const transcripts = new Set<Parameters<Events["onSessionTranscriptUpdate"]>[0]>();
      const events: Events = {
        onAgentEvent: (listener) => { agents.add(listener); return () => { agents.delete(listener); }; },
        onSessionTranscriptUpdate: (listener) => {
          transcripts.add(listener);
          return () => { transcripts.delete(listener); };
        },
      };
      f.monitor.core.events = events;
      const continuation = createMattermostTaskCardContinuation({ events, log: vi.fn() });
      f.monitor.taskCardContinuation = continuation;
      const recovery = attachMattermostRestartRecoveryProgress(f.monitor);
      const runId = "recovered-run";
      const emit = (event: Partial<Parameters<Events["onAgentEvent"]>[0]>) => {
        for (const listener of agents) {
          listener({ ...target, runId, stream: "lifecycle", seq: 1, ts: 1, data: {}, ...event });
        }
      };
      const commit = (messageSeq: number, message: unknown, terminalRunId?: string, messageId?: string) => {
        for (const listener of transcripts) {
          listener({ target, messageSeq, message, runId: terminalRunId, messageId });
        }
      };
      const provenance = { kind: "internal_system", sourceTool: "restart", runId: "interrupted-run" };
      const labels = ["Inspect", "Reproduce", "Fix", "Verify"];
      const plan = (completed: number) => labels.map((step, index) => ({
        step, status: index < completed ? "completed" : index === completed ? "in_progress" : "pending",
      }));
      const updatePlan = (completed: number) => {
        emit({ stream: "plan", seq: completed + 2, data: {
          phase: "update", source: "openclaw", steps: plan(completed),
        } });
      };
      const patches = () => f.calls.filter(({ method, path }) =>
        method === "PUT" && path === "/posts/original-card/patch"
      ).map(({ body }) => (body.props as Record<string, unknown>).openclaw_task_progress);
      const resumedChecklist = expect.objectContaining({ status: "in_progress", steps: [
        { step: "Inspect", status: "completed" },
        { step: "Verify", status: "in_progress" },
      ] });
      try {
        emit({ data: { phase: "start" }, restartChannelSource: {
          channel: "mattermost", accountId: "default", to: "channel:channel-1",
          threadId: "thread-1", messageId: requester.postId, senderId: requester.senderId,
        } });
        commit(10, { role: "user", provenance });
        updatePlan(2);
        await vi.waitFor(() => expect(patches()).toEqual([
          resumedChecklist,
          expect.objectContaining({ status: "in_progress", steps: plan(2) }),
        ]));

        const queries = f.calls.filter(({ path }) => path.startsWith("/posts/thread-1/thread?"));
        expect(queries[0]?.path).toBe(
          `/posts/thread-1/thread?perPage=101&direction=up&fromCreateAt=${Number.MAX_SAFE_INTEGER}`,
        );
        const timestamp = inbound.create_at! - 1000;
        expect(queries.slice(1).map(({ path }) => path)).toEqual(
          (newerCount === 200 ? ["later-100", "later-000"] : []).map((id) =>
            `/posts/thread-1/thread?perPage=101&direction=up&fromCreateAt=${timestamp}&fromPost=${id}`),
        );
        await f.run(async ({ replyOptions }) => {
          const metadata = {
            senderId: inbound.user_id, transport: { channel: "mattermost", messageId: inbound.id },
          };
          commit(11, { role: "user", provenance, __openclaw: metadata }, undefined, "steered-input");
          updatePlan(3);
          if (admission === "new run") {
            replyOptions?.onPreparedAgentRunStart?.({ runId: "independent-run", transcriptStart: null });
          } else {
            const confirmed = { role: "user", provenance, __openclaw: { ...metadata, steerTargetRunId: runId } };
            commit(11, confirmed, undefined, "different-input");
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(patches()).toEqual([resumedChecklist, expect.objectContaining({
              status: "in_progress", steps: plan(2),
            })]);
            commit(11, confirmed, undefined, "steered-input");
          }
        }, undefined, inbound);
        updatePlan(4);
        commit(12, { role: "assistant", __openclaw: { runId }, stopReason: "stop" }, runId);
        emit({ data: { phase: "end", stopReason: "stop", executionSettled: true } });

        const expected = admission === "same-run steer" ? [
          { status: "in_progress", steps: plan(3) },
          { status: "in_progress", steps: plan(4) },
          { status: "completed", steps: plan(4) },
        ] : [{ status: "incomplete", steps: plan(2) }];
        await vi.waitFor(() => expect(patches()).toEqual([
          resumedChecklist,
          expect.objectContaining({ status: "in_progress", steps: plan(2) }),
          ...expected.map((snapshot) => expect.objectContaining(snapshot)),
        ]));
        expect(f.calls.filter(({ method, path }) => method === "POST" && path.startsWith("/posts"))).toEqual([]);
      } finally {
        await recovery.stop();
        continuation.stop();
      }
    },
  );

  it.each([false, true])("updates the same restart-cancelled post with resumed plan, subagent and terminal status (recorded requester: %s)", async (hasBinding) => {
    vi.useFakeTimers();
    const f = fixture("partial");
    const inbound = seedRestartCancelledCard(f, 431);
    const original = f.posts.get("original-card")!;
    original.type = "custom_openclaw_task";
    original.props!.openclaw_task_mobile = { version: 1, source_message: original.message };
    original.message = "#### Task progress · Cancelled";
    f.posts.set("webhook-card", {
      ...original,
      id: "webhook-card",
      create_at: original.create_at! + 1000,
      props: { ...original.props, from_webhook: "true" },
    });
    const requester = { postId: "original-input", senderId: "user-1" };
    if (hasBinding) {
      f.posts.get("older-430")!.user_id = "user-2";
      Object.assign(f.posts.get("original-card")!.props!.openclaw_mattermost!, { requester });
    }
    await f.run(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "resume-run", transcriptStart: null });
      await params.replyOptions?.onPlanUpdate?.({
        steps: [
          { step: "Inspect", status: "completed" },
          { step: "Verify", status: "completed" },
        ],
      });
      await params.replyOptions?.onVisibleWorkSessions?.([{
        sessionKey: "agent:main:subagent:validation", label: "Validation", status: "running",
      }]);
      await params.replyOptions?.onVisibleWorkSessions?.([{
        sessionKey: "agent:main:subagent:validation", label: "Validation", status: "done",
      }]);
      await params.replyOptions?.onPartialReply?.({ text: "Verified." });
      await vi.advanceTimersByTimeAsync(1200);
      await f.final(params, "Verified.");
    }, undefined, inbound);

    const writes = f.calls.filter((call) => call.path === "/posts/original-card/patch");
    expect(writes.map((call) => call.body.props)).toEqual(expect.arrayContaining([
      expect.objectContaining({ openclaw_task_progress: expect.objectContaining({
        status: "in_progress",
        steps: [{ step: "Inspect", status: "completed" }, { step: "Verify", status: "completed" }],
      }) }),
      expect.objectContaining({ openclaw_task_progress: expect.objectContaining({
        work_sessions: [expect.objectContaining({ label: "Validation", status: "running" })],
      }) }),
    ]));
    expect(f.posts.get("original-card")?.props?.openclaw_task_progress).toMatchObject({
      status: "completed",
      work_sessions: [expect.objectContaining({ label: "Validation", status: "completed" })],
    });
    if (hasBinding) {
      expect(f.posts.get("original-card")?.props?.openclaw_mattermost).toMatchObject({ requester });
    }
    const creates = f.calls.filter((call) => call.path === "/posts" && call.method === "POST");
    expect(creates).toHaveLength(1);
    expect(f.calls.some((call) => call.path === "/posts/webhook-card/patch")).toBe(false);
    expect(f.calls.indexOf(writes[0]!)).toBeLessThan(f.calls.indexOf(creates[0]!));
    expect(f.posts.get("post-1")).toMatchObject({
      message: "Verified.",
      props: { openclaw_mattermost: { kind: "turn_result" } },
    });
    expect(normalSend).not.toHaveBeenCalled();
    expect(f.calls).toContainEqual(expect.objectContaining({
      path: `/posts/thread-1/thread?perPage=31&direction=up&fromCreateAt=${inbound.create_at}`,
    }));
  });

  it.each(["ordinary input", "different requester", "other participant before a legacy card",
    "different persisted requester", "newer task", "intervening task without a card",
    "new task before restart", "other participant in the 30th preceding reply", "truncated before requester"])(
    "keeps a new task separate from a restart-cancelled card for %s",
    async (scenario) => {
      const f = fixture("off");
      const atWindowBoundary = scenario === "other participant in the 30th preceding reply";
      const inbound = seedRestartCancelledCard(f, atWindowBoundary ? 29 : 0);
      if (atWindowBoundary) f.posts.get("older-1")!.user_id = "user-2";
      const original = f.posts.get("original-card")!;
      const originalMessage = original.message;
      if (scenario === "ordinary input") inbound.message = "Please tackle a new task.";
      if (scenario === "different requester") f.posts.get("original-input")!.user_id = "user-2";
      if (scenario === "other participant before a legacy card" || scenario === "different persisted requester") {
        const input = f.posts.get("original-input")!;
        f.posts.set("participant-request", {
          ...input, id: "participant-request", user_id: "user-2", create_at: input.create_at! - 1000,
        });
        if (scenario === "different persisted requester") {
          Object.assign(original.props!.openclaw_mattermost!, {
            requester: { postId: "participant-request", senderId: "user-2" },
          });
        }
      }
      if (scenario === "newer task") {
        f.posts.set("newer-card", {
          ...original, id: "newer-card", create_at: inbound.create_at! - 1000,
          message: "#### Task progress · Completed",
        });
      }
      if (scenario === "intervening task without a card" || scenario === "new task before restart") {
        f.posts.set("new-input", {
          ...inbound, id: "new-input",
          create_at: scenario === "new task before restart" ? original.update_at! - 1000 : inbound.create_at! - 1000,
          message: "Check the release calendar.",
        });
      }
      if (scenario === "truncated before requester") {
        for (let index = 0; index < 29; index += 1) {
          const id = `later-${index}`;
          f.posts.set(id, { ...inbound, id, create_at: inbound.create_at! - 500 + index });
        }
        f.posts.set("older-discussion", {
          ...inbound, id: "older-discussion", create_at: inbound.create_at! - 150_000,
        });
      }
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId: "new-run", transcriptStart: null });
        await params.replyOptions?.onPlanUpdate?.({
          steps: [{ step: "New work", status: "completed" }],
        });
      }, undefined, inbound);

      expect(f.posts.get("original-card")?.message).toBe(originalMessage);
      expect(f.posts.get("post-1")?.message).toContain("- [x] New work");
      expect(f.calls.some((call) => call.path === "/posts/original-card/patch")).toBe(false);
      if (scenario === "ordinary input") {
        expect(f.calls.some((call) => call.path.startsWith("/posts/thread-1/thread?"))).toBe(false);
      }
    },
  );

  it.each([true, false])("handles a resumed run that yields without a plan (exec receipt: %s)", async (hasReceipt) => {
    const f = fixture("off");
    const inbound = seedRestartCancelledCard(f);
    const target = {
      agentId: "main", sessionId: "test-session",
      sessionKey: "agent:main:mattermost:channel:channel-1:thread:thread-1",
    };
    const runId = "resumed-run";
    type Events = MattermostMonitorContext["core"]["events"];
    const transcriptListeners = new Set<Parameters<Events["onSessionTranscriptUpdate"]>[0]>();
    const lifecycleListeners = new Set<Parameters<Events["onAgentEvent"]>[0]>();
    const exec = Promise.withResolvers<"completed">();
    const getPendingExecContinuations = vi.fn((scope: typeof target & { runId: string }) =>
      hasReceipt && scope.runId === runId ? [exec.promise] : []);
    const events = {
      getPendingExecContinuations,
      onSessionTranscriptUpdate: (listener: Parameters<Events["onSessionTranscriptUpdate"]>[0]) => {
        transcriptListeners.add(listener);
        return () => { transcriptListeners.delete(listener); };
      },
      onAgentEvent: (listener: Parameters<Events["onAgentEvent"]>[0]) => {
        lifecycleListeners.add(listener);
        return () => { lifecycleListeners.delete(listener); };
      },
    } as Events;
    f.monitor.core.events = events;
    const continuation = createMattermostTaskCardContinuation({ events, log: vi.fn() });
    f.monitor.taskCardContinuation = continuation;
    let sequence = 0;
    const transcript = (message: unknown, committedRunId?: string) => {
      for (const listener of transcriptListeners) {
        listener({ target, messageSeq: ++sequence, message, runId: committedRunId });
      }
    };
    const end = (runId: string, data: Record<string, unknown>) => {
      for (const listener of lifecycleListeners) {
        listener({ ...target, runId, stream: "lifecycle", data: { phase: "end", ...data } });
      }
    };
    try {
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId, transcriptStart: null });
        transcript({ role: "user", __openclaw: {
          senderId: "user-1", transport: { channel: "mattermost", messageId: inbound.id },
        } });
        end(runId, { yielded: true, livenessState: "paused", stopReason: "end_turn" });
      }, undefined, inbound);
      expect(getPendingExecContinuations).toHaveBeenCalledWith({ ...target, runId });
      if (hasReceipt) {
        expect(f.posts.get("original-card")?.message).toContain("Task progress · In progress");
        expect(f.posts.get("original-card")?.message).toContain("- [ ] **Verify**");
        transcript({ role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId } });
        transcript({ role: "custom", customType: "openclaw.nested-tool.v1",
          details: { runId: "wake-run", toolName: "progress_card", isError: false,
            input: { plan: [{ step: "Verify", status: "completed" }] },
            result: { details: { revision: 2 } } },
        });
        transcript({ role: "assistant", stopReason: "stop", content: [] }, "wake-run");
        end("wake-run", { stopReason: "stop" });
        exec.resolve("completed");
        await vi.waitFor(() => {
          expect(f.posts.get("original-card")?.message).toContain("Task progress · Completed");
        });
      } else {
        transcript({ role: "user", provenance: { kind: "internal_system" } });
        transcript({ role: "custom", customType: "openclaw.nested-tool.v1",
          details: { runId: "unbound-run", toolName: "progress_card", isError: false,
            input: { plan: [{ step: "Unrelated work", status: "completed" }] },
            result: { details: { revision: 2 } } },
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(f.calls.some((call) => call.path === "/posts/original-card/patch")).toBe(false);
        expect(f.posts.get("original-card")?.message).toContain("Task progress · Cancelled");
        f.posts.set(inbound.id, inbound);
        await f.run(async (params) => {
          params.replyOptions?.onPreparedAgentRunStart?.({ runId: "next-resume", transcriptStart: null });
          await params.replyOptions?.onVisibleWorkSessions?.([{
            sessionKey: "agent:main:subagent:check", label: "Check", status: "done",
          }]);
        }, undefined, { ...inbound, id: "second-resume", create_at: inbound.create_at! + 1000 });
        expect(f.posts.get("original-card")?.message).toContain("Task progress · Incomplete");
        expect(f.posts.get("original-card")?.message).toContain("- [ ] **Verify**");
        expect(f.posts.get("original-card")?.props?.openclaw_task_progress).toMatchObject({
          work_sessions: [expect.objectContaining({ label: "Check", status: "completed" })],
        });
      }
      expect(f.calls.filter((call) => call.path === "/posts" && call.method === "POST")).toEqual([]);
    } finally {
      continuation.stop();
    }
  });

  it.each([false, true])("fails a completed plan when the media block fails without a final reply (partial=%s)", async (partial) => {
    const f = fixture("off");
    const error = new Error("PRIVATE_UPLOAD_DETAIL");
    normalSend.mockRejectedValueOnce(partial
      ? createChannelPartialDeliveryError(error, { visibleReplySent: true, messageIds: ["accepted"] })
      : error);
    await f.run(async (params) => {
      await params.replyOptions?.onPlanUpdate?.({
        steps: [{ step: "Export", status: "completed" }],
      });
      params.dispatcher.sendBlockReply({ text: "Arrow", mediaUrls: ["preview.jpg", "package.tendies"] });
      await params.dispatcher.waitForIdle();
    });
    expect(normalSend).toHaveBeenCalledTimes(1);
    expect(f.posts.get("post-1")?.message).toContain("Task progress · Failed");
    expect(f.posts.get("post-1")?.message).not.toContain("PRIVATE_UPLOAD_DETAIL");
  });

  it("records a final reply delivery failure on the existing task card", async () => {
    const f = fixture("off");
    normalSend.mockRejectedValueOnce(new Error("PRIVATE_DELIVERY_DETAIL"));
    await f.run(async (params) => {
      await params.replyOptions?.onPlanUpdate?.({
        steps: [{ step: "Inspect", status: "completed" }],
      });
      await f.final(params, "Inspection complete.");
    });

    expect([...f.posts.keys()]).toEqual(["post-1"]);
    expect(f.posts.get("post-1")?.message).toContain("Task progress · Failed");
    expect(f.posts.get("post-1")?.message).toContain("Task failed: Mattermost could not publish a reply.");
    expect(f.posts.get("post-1")?.message).not.toContain("PRIVATE_DELIVERY_DETAIL");
  });

  it("completes the original task card when final delivery succeeds on fallback", async () => {
    const f = fixture("off");
    const inboundRun = vi.spyOn(f.monitor.core.channel.inbound, "run");
    const primaryError = new Error("Primary delivery failed");
    normalSend.mockRejectedValueOnce(primaryError).mockResolvedValueOnce({
      messageId: "fallback-result",
      channelId: "channel-1",
      content: "Fallback answer",
      receipt: createMessageReceiptFromOutboundResults({
        kind: "text",
        results: [{ channel: "mattermost", channelId: "channel-1", messageId: "fallback-result" }],
      }),
    });

    await f.run(async (params, delivery) => {
      await params.replyOptions?.onPlanUpdate?.({
        steps: [{ step: "Inspect", status: "completed" }],
      });
      const info = { kind: "final" } as const;
      await expect(delivery.deliver({ text: "Primary answer" }, info)).rejects.toBe(primaryError);
      await delivery.onError?.(primaryError, info);
      await f.final(params, "Fallback answer");
    });

    const result = await inboundRun.mock.results[0]?.value;
    expect(result).toMatchObject({
      dispatchResult: {
        settledReceipt: {
          anyVisibleDelivered: true,
          counts: { final: { delivered: 1, failedBeforeSend: 0, failedAfterSend: 0 } },
        },
      },
    });
    expect(result?.dispatched && result.dispatchResult).not.toHaveProperty("failedCounts");
    expect(normalSend.mock.calls.map(([, text]) => text)).toEqual(["Primary answer", "Fallback answer"]);
    expect([...f.posts.keys()]).toEqual(["post-1"]);
    expect(f.posts.get("post-1")?.message).toContain("Task progress · Completed");
  });

  it.each([
    { outcome: "completed", savesPlan: true, chained: false, expectedStatus: "Completed" },
    { outcome: "completed", savesPlan: false, chained: false, expectedStatus: "Incomplete" },
    { outcome: "completed", savesPlan: false, chained: true, expectedStatus: "Completed" },
    { outcome: "failed", savesPlan: false, chained: false, expectedStatus: "Failed" },
    { outcome: "cancelled", savesPlan: false, chained: false, expectedStatus: "Cancelled" },
    { outcome: "skipped", savesPlan: false, chained: false, expectedStatus: "Incomplete" },
    { outcome: undefined, savesPlan: false, chained: false, expectedStatus: "Incomplete" },
  ] as const)("projects the original task card across a normal exec checkpoint ($outcome/$savesPlan/$chained)", async ({
    outcome,
    savesPlan,
    chained,
    expectedStatus,
  }) => {
    vi.useFakeTimers();
    const f = fixture("partial");
    type Events = MattermostMonitorContext["core"]["events"];
    const agents = new Set<Parameters<Events["onAgentEvent"]>[0]>();
    const transcripts = new Set<Parameters<Events["onSessionTranscriptUpdate"]>[0]>();
    const { promise, resolve } = Promise.withResolvers<NonNullable<typeof outcome>>();
    const next = Promise.withResolvers<"completed">();
    const sessionKey = "agent:main:mattermost:channel:channel-1:thread:thread-1";
    const runId = "initial-run";
    const target = { agentId: "main", sessionId: "test-session", sessionKey };
    const getPendingExecContinuations = vi.fn((scope: typeof target & { runId: string }) => {
      if (outcome && scope.runId === runId) return [promise];
      return chained && scope.runId === "wake-run" ? [next.promise] : [];
    });
    const events = {
      getPendingExecContinuations,
      onAgentEvent: (listener: Parameters<Events["onAgentEvent"]>[0]) => {
        agents.add(listener);
        return () => { agents.delete(listener); };
      },
      onSessionTranscriptUpdate: (listener: Parameters<Events["onSessionTranscriptUpdate"]>[0]) => {
        transcripts.add(listener);
        return () => { transcripts.delete(listener); };
      },
    } as Events;
    f.monitor.core.events = events;
    const continuation = createMattermostTaskCardContinuation({ events, log: vi.fn() });
    f.monitor.taskCardContinuation = continuation;
    let messageSeq = 0;
    const emit = (message: unknown, terminalRunId?: string) => {
      for (const listener of transcripts) listener({ target, messageSeq: ++messageSeq, message, runId: terminalRunId });
    };
    const end = (endedRunId: string) => {
      for (const listener of agents) listener({
        runId: endedRunId, sessionKey, sessionId: target.sessionId, stream: "lifecycle", seq: 2, ts: Date.now(),
        data: { phase: "end", status: "ok", stopReason: "stop", livenessState: "working" },
      });
    };
    const savedPlan = (savedRunId: string) => ({
      role: "custom", customType: "openclaw.nested-tool.v1",
      details: { runId: savedRunId, toolName: "progress_card", isError: false,
        input: { plan: [{ step: "Verify result", status: "completed" }] },
        result: { details: { revision: 2 } } },
    });
    try {
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId, transcriptStart: null });
        await params.replyOptions?.onToolStart?.({ name: "exec", phase: "start", toolCallId: "exec-call" });
        emit({
          role: "toolResult", toolName: "exec", toolCallId: "exec-call", isError: false,
          __openclaw: { runId },
          details: { status: "running", sessionId: "process-1" },
          content: [{ type: "text", text: outcome
            ? "Command still running. Its exit wakes this conversation."
            : "Command still running. Use process poll to collect the result." }],
        });
        await params.replyOptions?.onPlanUpdate?.({
          source: "openclaw", steps: [
            { step: "Wait for command", status: "in_progress" },
            { step: "Verify result", status: "pending" },
          ],
        });
        const checkpoint = "Checkpoint. I will continue once the command exits.";
        await params.replyOptions?.onPartialReply?.({ text: checkpoint });
        await vi.advanceTimersByTimeAsync(1200);
        end(runId);
        await f.final(params, checkpoint);
      });
      expect(f.posts.get("post-2")?.message).toBe("Checkpoint. I will continue once the command exits.");
      expect(f.calls.filter(call => call.path.split("?")[0] === "/posts")).toHaveLength(2);
      expect(f.posts.get("post-1")?.message).toContain(`Task progress · ${outcome ? "In progress" : expectedStatus}`);
      if (!outcome) return;
      expect(getPendingExecContinuations).toHaveBeenCalledWith({ ...target, runId });
      if (outcome === "completed") {
        emit({ role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId: "foreign-origin" } });
        emit(savedPlan("foreign-wake"));
        emit({ role: "assistant", __openclaw: { runId: "foreign-wake" }, stopReason: "stop" }, "foreign-wake");
        end("foreign-wake");
        await vi.advanceTimersByTimeAsync(0);
        expect(f.posts.get("post-1")?.message).toContain("Wait for command");
        emit({ role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId } });
        if (savesPlan) emit(savedPlan("wake-run"));
        emit({ role: "assistant", __openclaw: { runId: "wake-run" }, stopReason: "stop" }, "wake-run");
        end("wake-run");
        await vi.advanceTimersByTimeAsync(0);
        expect(f.posts.get("post-1")?.message).toContain("Task progress · In progress");
        if (savesPlan) expect(f.posts.get("post-1")?.message).toContain("- [x] Verify result");
      }
      resolve(outcome);
      if (chained) {
        await vi.advanceTimersByTimeAsync(0);
        expect(f.posts.get("post-1")?.message).toContain("Task progress · In progress");
        expect(getPendingExecContinuations).toHaveBeenCalledWith({ ...target, runId: "wake-run" });
        emit({ role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId: "wake-run" } });
        emit(savedPlan("second-wake"));
        emit({ role: "assistant", __openclaw: { runId: "second-wake" }, stopReason: "stop" }, "second-wake");
        end("second-wake");
        await vi.advanceTimersByTimeAsync(0);
        expect(f.posts.get("post-1")?.message).toContain("Task progress · In progress");
        next.resolve("completed");
      }
      await vi.waitFor(() =>
        expect(f.posts.get("post-1")?.message).toContain(`Task progress · ${expectedStatus}`));
      expect(f.calls.filter(call => call.path === "/posts/post-1/patch" &&
        String(call.body.message).includes(`Task progress · ${expectedStatus}`))).toHaveLength(1);
      expect(f.calls.filter(call => call.path.split("?")[0] === "/posts")).toHaveLength(2);
      const writes = f.calls.length;
      emit({ role: "user", provenance: { kind: "internal_system", sourceTool: "exec" } });
      emit(savedPlan("late-generic-exec"));
      emit({ role: "assistant", __openclaw: { runId: "late-generic-exec" }, stopReason: "stop" }, "late-generic-exec");
      end("late-generic-exec");
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls).toHaveLength(writes);
    } finally {
      continuation.stop();
    }
  });

  it.each(["rest", "companion"] as const)(
    "preserves ingress cancellation without adding controls to a planless %s reply",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("partial", transport);
      const controller = new AbortController();
      const lifecycle = {
        abortSignal: controller.signal,
        onAdopted: vi.fn(), onDeferred: vi.fn(),
        onAdoptionFinalizing: vi.fn(), onAbandoned: vi.fn(),
      };
      await f.run(async (params) => {
        params.replyOptions?.onPreparedAgentRunStart?.({ runId: "planless-run", transcriptStart: null });
        await params.replyOptions?.onPartialReply?.({ text: "Working" });
        await vi.advanceTimersByTimeAsync(1200);
        const post = f.posts.get("post-1")!;
        expect(post.props).not.toHaveProperty("attachments");
        expect(post.props).not.toHaveProperty("openclaw_preview_stop");
        const adoption = params.replyOptions?.turnAdoptionLifecycle;
        expect(adoption?.abortSignal).toBe(controller.signal);
        await adoption?.onAbandoned?.();
        expect(lifecycle.onAbandoned).toHaveBeenCalledOnce();
        expect(adoption?.onSettled).toEqual(expect.any(Function));
        controller.abort();
        expect(adoption?.abortSignal?.aborted).toBe(true);
        await f.final(params, "Stopped.");
      }, lifecycle);
      expect(f.posts.get("post-1")!.message).toBe("Stopped.");
      expect(f.posts.get("post-1")!.props).not.toHaveProperty("attachments");
      expect(f.calls.filter(call => call.path.split("?")[0] === "/posts")).toHaveLength(1);
    },
  );
  it.each((["rest", "companion"] as const).flatMap(transport =>
    (["silent", "error", "status"] as const).map(terminal => ({ transport, terminal }))))(
    "removes tool progress after a $terminal terminal turn with $transport previews",
    async ({ transport, terminal }) => {
      vi.useFakeTimers();
      const f = fixture("progress", transport);
      f.monitor.account.config.streaming!.progress!.toolProgress = true;
      if (terminal === "status") {
        normalSend.mockImplementationOnce(async () => ({
          messageId: "final-post", channelId: "channel-1",
        }) as never);
      }
      const turn = f.run(async (params) => {
        await params.replyOptions?.onItemEvent?.({
          itemId: "tool-1", kind: "tool", name: "read", phase: "start", status: "running",
        });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.size).toBe(1);
        if (terminal === "error") throw new Error("execution failed");
        if (terminal === "status") {
          params.dispatcher.sendFinalReply({ text: "Session resolved.", isStatusNotice: true });
          await params.dispatcher.waitForIdle();
        }
      });
      if (terminal === "error") await expect(turn).rejects.toThrow("execution failed");
      else await turn;
      expect(f.posts.size).toBe(0);
      expect(f.calls.filter((call) => call.method === "DELETE")).toEqual([
        expect.objectContaining({ path: "/posts/post-1" }),
      ]);
      if (terminal === "status") expect(normalSend).toHaveBeenCalledOnce();
    },
  );
  it.each([
    { scenario: "existing-preview", transport: "rest" },
    { scenario: "existing-preview", transport: "companion" },
    { scenario: "no-preview", transport: "rest" },
    { scenario: "no-preview", transport: "companion" },
    { scenario: "multiple-execs", transport: "companion" },
    { scenario: "rejected", transport: "rest" },
    { scenario: "disabled", transport: "rest" },
  ] as const)(
    "keeps a planless exec waiting notice on the host-adopted progress post ($scenario, $transport)",
    async ({ scenario, transport }) => {
      vi.useFakeTimers();
      const f = fixture("progress", transport);
      f.monitor.account.config.streaming!.progress!.toolProgress = scenario !== "disabled";
      if (scenario === "no-preview" && transport === "companion") {
        f.monitor.core.agent.session.getSessionEntry = () => {
          throw new Error("PostgreSQL connections must run in a worker");
        };
      }
      const events = {
        onSessionTranscriptUpdate: () => () => {},
        onAgentEvent: () => () => {},
      } as MattermostMonitorContext["core"]["events"];
      f.monitor.core.events = events;
      const bridge = createMattermostTaskCardContinuation({ events, log: vi.fn() });
      f.monitor.taskCardContinuation = bridge;
      type Draft = Parameters<NonNullable<ReplyDispatchRuntimeInfo["adoptProgressDraft"]>>[0];
      let retained: Draft | undefined;
      const adopt = vi.fn((draft: Draft) => {
        retained = draft;
        if (scenario === "no-preview" || scenario === "multiple-execs") {
          draft.push({ itemId: "pending-exec", kind: "tool", name: "exec", status: "running" });
        }
        if (scenario === "multiple-execs") {
          draft.push({ itemId: "second-exec", kind: "tool", name: "exec", status: "running" });
        }
        return scenario !== "rejected";
      });
      f.offerProgressDraft(adopt);
      const text = "I’m continuing this work and will send the result when it is ready.";
      normalSend.mockResolvedValueOnce({ channelId: "channel-1", messageId: "status" } as never);

      try {
        await f.run(async (params) => {
          params.replyOptions?.onPreparedAgentRunStart?.({ runId: "exec-origin", transcriptStart: null });
          if (scenario !== "no-preview") {
            await params.replyOptions?.onItemEvent?.({
              itemId: "first-exec", kind: "tool", name: "exec", phase: "start", status: "running",
            });
            await vi.advanceTimersByTimeAsync(1200);
          }
          if (scenario === "multiple-execs") {
            expect(f.posts.get("post-1")?.message).toContain("Exec");
            expect(f.posts.get("post-1")?.message).not.toContain(text);
          }
          params.dispatcher.sendFinalReply({ text, isStatusNotice: true });
          await params.dispatcher.waitForIdle();
        });

        if (scenario === "rejected" || scenario === "disabled") {
          expect(adopt).toHaveBeenCalledTimes(scenario === "rejected" ? 1 : 0);
          expect(normalSend).toHaveBeenCalledOnce();
          expect(f.posts.size).toBe(0);
          return;
        }
        expect(adopt).toHaveBeenCalledOnce();
        expect(normalSend).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1500);
        expect(f.posts.get("post-1")).toMatchObject({
          root_id: "thread-1",
          message: expect.stringContaining("Exec"),
          props: {
            openclaw_mattermost: { kind: "turn_result" },
            openclaw_work_details: { source_message: expect.stringContaining(text) },
          },
        });
        expect(f.posts.get("post-1")?.message).toContain(text);
        if (transport === "companion") {
          expect(f.calls.some((call) => call.path.endsWith("/close") && call.body.post_id === "post-1"))
            .toBe(true);
        }
        if (scenario === "multiple-execs") {
          retained!.push({
            itemId: "pending-exec", kind: "tool", name: "exec", phase: "end", status: "completed",
          });
          await vi.advanceTimersByTimeAsync(1500);
          expect(f.posts.get("post-1")?.message).toContain("Exec: running");
          expect(f.posts.get("post-1")?.message).toContain(text);
        }

        retained!.push({
          itemId: "exec-successor:read", kind: "tool", name: "read", phase: "start",
          title: "Verify Jira menu", status: "running",
        });
        await vi.advanceTimersByTimeAsync(1500);
        const updated = f.posts.get("post-1");
        expect(updated?.message).toContain(text);
        expect(updated?.message).toContain("Verify Jira menu");
        expect(updated?.props?.openclaw_work_details).toMatchObject({ source_message: updated?.message });
        expect(f.calls.filter((call) => call.path.split("?")[0] === "/posts")).toHaveLength(1);
        expect(f.calls.filter((call) => call.path.endsWith("/patch"))
          .every((call) => call.path === "/posts/post-1/patch")).toBe(true);

        retained!.retire();
        await vi.advanceTimersByTimeAsync(1500);
        expect(f.posts.size).toBe(0);
        expect(f.calls.filter((call) => call.method === "DELETE")).toEqual([
          expect.objectContaining({ path: "/posts/post-1" }),
        ]);
      } finally {
        retained?.retire();
        bridge.stop();
      }
    },
  );
  it.each(["rest", "companion"] as const)(
    "finalizes a status notice matching its %s preview below the task card",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("progress", transport);
      f.monitor.account.config.streaming!.progress!.toolProgress = true;
      const status = "I’ll check the result once the command exits.";
      const waitingText = `${status}\n\`codex/test-model\``;

      await f.run(async (params) => {
        await params.replyOptions?.onItemEvent?.({
          itemId: "codex-preamble", kind: "preamble", phase: "end", progressText: status,
        });
        await params.replyOptions?.onItemEvent?.({
          itemId: "command", kind: "tool", name: "exec", phase: "start", status: "running",
        });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.get("post-1")?.props?.openclaw_mattermost).toMatchObject({
          kind: "turn_result",
        });
        await params.replyOptions?.onPlanUpdate?.({
          source: "openclaw", steps: [{ step: "Check the command", status: "in_progress" }],
        });
        expect(f.posts.get("post-1")?.props?.openclaw_mattermost).toMatchObject({
          kind: "task_progress",
        });
        expect(f.posts.get("post-2")?.message).toContain(status);
        expect(f.posts.get("post-2")?.props?.openclaw_work_details).toBeDefined();
        params.dispatcher.sendFinalReply({ text: waitingText, isStatusNotice: true });
        await params.dispatcher.waitForIdle();
        await params.replyOptions?.onPlanUpdate?.({
          source: "openclaw", steps: [{ step: "Check the command", status: "completed" }],
        });
      });

      expect(normalSend).not.toHaveBeenCalled();
      expect(f.calls.filter(
        (call) => call.path.startsWith("/posts") && ["POST", "DELETE"].includes(call.method),
      ).map((call) => [call.method, call.path])).toEqual([
        ["POST", "/posts?silent=true"],
        ["POST", "/posts?silent=true"],
      ]);
      expect(f.posts.get("post-1")?.message).toContain("Task progress · Completed");
      const waiting = f.posts.get("post-2");
      expect(waiting).toMatchObject({
        root_id: "thread-1", message: waitingText, props: { silent_notification: true },
      });
      expect(waiting?.props?.openclaw_work_details).toBeUndefined();
      if (transport === "companion") {
        const close = f.calls.findIndex((call) =>
          call.path.endsWith("/close") && call.body.post_id === "post-2");
        const edit = f.calls.findIndex((call) =>
          call.path === "/posts/post-2/patch" && call.body.message === waitingText);
        expect(close).toBeGreaterThanOrEqual(0);
        expect(edit).toBeGreaterThan(close);
      }
    },
  );
  it.each(["rest", "companion"] as const)(
    "keeps a yielded preamble out of final posts when commentary is off with %s previews",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("progress", transport);
      const progress = f.monitor.account.config.streaming!.progress!;
      progress.commentary = false;
      progress.toolProgress = true;
      const preamble = "I’ll check the result once the command exits.";
      const answer = "The command completed successfully.";
      normalSend.mockImplementationOnce(async (_to, text, options) => {
        const post = await f.monitor.client.request<MattermostPost>("/posts", {
          method: "POST",
          body: JSON.stringify({
            channel_id: "channel-1",
            root_id: options.replyToId,
            message: text,
          }),
        });
        return { channel: "mattermost", channelId: "channel-1", messageId: post.id };
      });

      await f.run(async (params) => {
        await params.replyOptions?.onItemEvent?.({
          itemId: "codex-preamble", kind: "preamble", phase: "end", progressText: preamble,
        });
        await params.replyOptions?.onItemEvent?.({
          itemId: "command", kind: "tool", name: "exec", phase: "start", status: "running",
        });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.get("post-1")?.props?.openclaw_work_details).toBeDefined();

        if (params.replyOptions?.progressPreambleEnabled) {
          params.dispatcher.sendFinalReply({ text: preamble, isStatusNotice: true });
          await params.dispatcher.waitForIdle();
        }
      });

      expect(f.posts.size).toBe(0);
      await f.run((params) => f.final(params, answer));

      expect([...f.posts.values()]).toEqual([
        expect.objectContaining({ root_id: "thread-1", message: answer }),
      ]);
      expect(f.calls.filter((call) =>
        (call.method === "POST" && call.path.split("?")[0] === "/posts") ||
        (call.method === "DELETE" && call.path.startsWith("/posts/"))
      ).map((call) => [call.method, call.path])).toEqual([
        ["POST", "/posts?silent=true"],
        ["DELETE", "/posts/post-1"],
        ["POST", "/posts"],
      ]);
    },
  );
  it.each(["rest", "companion"] as const)(
    "publishes completed commentary before the following work with %s progress previews",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("progress", transport);
      const progress = f.monitor.account.config.streaming!.progress!;
      progress.commentary = true;
      progress.toolProgress = true;
      const direction = "**Recommended settings**\n\n| Per database | Per process |\n| --- | --- |\n| 32 | 64 |";
      const preamble = {
        itemId: "direction",
        kind: "preamble",
        progressText: `[[reply_to_current]] ${direction}`,
      };
      const checkpoint = "The isolated run passed. I’ll build the candidate.";
      const releaseCommentary = Promise.withResolvers<void>();
      normalSend.mockImplementation(async (_to, text, options) => {
        if (text === direction) await releaseCommentary.promise;
        const post = await f.monitor.client.request<MattermostPost>("/posts", {
          method: "POST",
          body: JSON.stringify({
            channel_id: "channel-1",
            root_id: options.replyToId,
            message: text,
            props: options.props,
          }),
        });
        const result = { channel: "mattermost" as const, channelId: "channel-1", messageId: post.id };
        return {
          ...result,
          content: text,
          receipt: createMessageReceiptFromOutboundResults({ kind: "text", results: [result] }),
        };
      });

      await f.run(async (params) => {
        expect(params.replyOptions?.progressPreambleEnabled).toBe(true);
        await params.replyOptions?.onItemEvent?.({ ...preamble, phase: "update" });
        await params.replyOptions?.onItemEvent?.({
          ...preamble, phase: "end", hideFromChannelProgress: true,
        });
        await params.replyOptions?.onItemEvent?.({
          ...preamble, itemId: "silent", phase: "end", progressText: "NO_REPLY",
        });
        expect(f.posts.size).toBe(0);
        const completed = params.replyOptions?.onItemEvent?.({ ...preamble, phase: "end" });
        const duplicate = params.replyOptions?.onItemEvent?.({ ...preamble, phase: "end" });
        const followingTool = params.replyOptions?.onItemEvent?.({
          itemId: "read-1", kind: "tool", name: "read", phase: "start", status: "running",
        });
        await vi.advanceTimersByTimeAsync(1200);
        const postsBeforeCommentary = f.posts.size;
        releaseCommentary.resolve();
        await Promise.all([completed, duplicate, followingTool]);
        expect(postsBeforeCommentary).toBe(0);
        expect(f.posts.get("post-1")).toMatchObject({
          root_id: "thread-1", message: direction,
        });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.get("post-2")?.props?.openclaw_work_details).toBeDefined();
        await params.replyOptions?.onItemEvent?.({
          ...preamble, itemId: "checkpoint", phase: "end", progressText: checkpoint,
        });
        expect(f.posts.get("post-3")?.message).toBe(checkpoint);
        await f.final(params, "Verification complete.");
      });

      expect(f.calls.filter((call) => call.method === "POST" && call.path.startsWith("/posts"))
        .map((call) => call.path)).toEqual(["/posts", "/posts?silent=true", "/posts", "/posts"]);
      expect([...f.posts.values()].map((post) => [post.id, post.message])).toEqual([
        ["post-1", direction],
        ["post-3", checkpoint],
        ["post-4", "Verification complete."],
      ]);
      expect(f.posts.get("post-1")?.props?.openclaw_work_details).toBeUndefined();
    },
  );

  it("keeps preambles in transient progress when source replies require the message tool", async () => {
    vi.useFakeTimers();
    const f = fixture("progress");
    f.monitor.cfg.messages!.visibleReplies = "message_tool";
    const progress = f.monitor.account.config.streaming!.progress!;
    progress.commentary = true;
    progress.toolProgress = true;
    await f.run(async (params) => {
      await params.replyOptions?.onItemEvent?.({
        itemId: "direction", kind: "preamble", phase: "end", progressText: "I will check.",
      });
      expect(f.posts.get("post-1")?.props?.openclaw_work_details).toBeDefined();
    });
    expect(normalSend).not.toHaveBeenCalled();
    expect(f.posts.size).toBe(0);
  });

  it.each(["rest", "companion"] as const)(
    "removes transient tool progress while retaining prose with %s block previews",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("block", transport);
      f.monitor.account.config.streaming!.progress!.toolProgress = true;
      await f.run(async (params) => {
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "I will check." });
        await vi.advanceTimersByTimeAsync(1200);
        await params.replyOptions?.onItemEvent?.({
          itemId: "tool-1", kind: "tool", name: "read", phase: "start", status: "running",
        });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.size).toBe(2);
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "Found the answer." });
        await vi.advanceTimersByTimeAsync(1200);
        await f.final(params, "I will check.\n\nFound the answer.");
      });
      expect([...f.posts.values()].map((post) => post.message)).toEqual([
        "I will check.",
        "Found the answer.",
      ]);
      expect(f.calls.filter((call) => call.method === "DELETE")).toEqual([
        expect.objectContaining({ path: "/posts/post-2" }),
      ]);
    },
  );
  it.each(["rest", "companion"] as const)(
    "retains pre-tool prose and final post ownership with %s previews",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("block", transport);
      await f.run(async (params) => {
        expect(params.replyOptions?.preserveProgressCallbackStartOrder).toBe(true);
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "I will check." });
        await vi.advanceTimersByTimeAsync(1200);
        await params.replyOptions?.onToolStart?.({ name: "read", toolCallId: "tool-1" });
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "Found the answer." });
        await vi.advanceTimersByTimeAsync(1200);
        await f.final(params, "I will check.\n\nFound the answer.");
      });
      expect([...f.posts.values()].map((post) => post.message)).toEqual([
        "I will check.",
        "Found the answer.",
      ]);
      const creates = f.calls.filter((call) => call.path.split("?")[0] === "/posts");
      expect(creates).toHaveLength(2);
      expect(creates.every((call) => call.body.root_id === "thread-1")).toBe(true);
      expect(f.calls.filter((call) => call.method === "PUT").at(-1)?.path).toBe(
        "/posts/post-2/patch",
      );
      expect(f.calls.filter((call) => call.method === "DELETE")).toEqual([]);
    },
  );

  it.each(["rest", "companion"] as const)(
    "allows a shorter final without a matching partial to edit the same %s preview",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("partial", transport);
      await f.run(async (params) => {
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "Correct answer. Old draft tail." });
        await vi.advanceTimersByTimeAsync(1200);
        await f.final(params, "Correct answer.");
      });
      expect(normalSend).not.toHaveBeenCalled();
      expect([...f.posts.values()].map((post) => post.message)).toEqual(["Correct answer."]);
      expect(f.calls.filter((call) => call.path.split("?")[0] === "/posts")).toHaveLength(1);
      expect(f.calls.filter((call) => call.method === "PUT").at(-1)?.path).toBe(
        "/posts/post-1/patch",
      );
    },
  );

  it.each(["rest", "companion"] as const)(
    "accepts a shorter authoritative snapshot within the same message with %s",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("partial", transport);
      await f.run(async (params) => {
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "Correct answer. Old draft tail." });
        await vi.advanceTimersByTimeAsync(1200);
        await params.replyOptions?.onPartialReply?.({ text: "Correct answer." });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.get("post-1")?.message).toBe("Correct answer.");
        await f.final(params, "Correct answer.");
      });
      expect([...f.posts.values()].map((post) => post.message)).toEqual(["Correct answer."]);
      expect(f.calls.filter((call) => call.path.split("?")[0] === "/posts")).toHaveLength(1);
    },
  );

  it.each(["rest", "companion"] as const)(
    "does not duplicate sealed prose when the cumulative final shortens the current %s block",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("block", transport);
      await f.run(async (params) => {
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "I will check." });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.get("post-1")?.props?.openclaw_work_details).toMatchObject({
          source_message: "I will check.",
        });
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "Correct answer. Old draft tail." });
        await vi.advanceTimersByTimeAsync(1200);
        await f.final(params, "I will check.\n\nCorrect answer.");
      });
      expect(normalSend).not.toHaveBeenCalled();
      expect([...f.posts.values()].map((post) => post.message)).toEqual([
        "I will check.",
        "Correct answer.",
      ]);
      expect(f.calls.filter((call) => call.path.split("?")[0] === "/posts")).toHaveLength(2);
      expect([...f.posts.values()].every((post) => post.props?.openclaw_work_details === undefined)).toBe(true);
      expect(f.calls.filter((call) => call.method === "PUT").at(-1)?.path).toBe(
        "/posts/post-2/patch",
      );
    },
  );

  it.each(["rest", "companion"] as const)(
    "preserves sealed post identity when flattening local links in %s previews and the final",
    async (transport) => {
      vi.useFakeTimers();
      const f = fixture("block", transport);
      const preview = "See [**Build report**](</tmp/result files/validation.json>).";
      const final = "Published [PR](https://example.com/pull/42).";
      await f.run(async (params) => {
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: preview });
        await vi.advanceTimersByTimeAsync(1200);
        expect(f.posts.get("post-1")?.message).toBe("See **Build report**.");
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "Published" });
        await vi.advanceTimersByTimeAsync(1200);
        await f.final(params, `${preview}\n\n${final}`);
      });
      expect([...f.posts.entries()].map(([id, post]) => [id, post.message])).toEqual([
        ["post-1", "See **Build report**."],
        ["post-2", final],
      ]);
      expect(normalSend).not.toHaveBeenCalled();
    },
  );

  it("stops typing between failed recovery attempts and permits a later successful turn", async () => {
    vi.useFakeTimers();
    const f = fixture("off");
    const typing = () => f.calls.filter((call) => call.path.endsWith("/typing"));
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = typing().length;
      await expect(
        f.run(async (params) => {
          await params.replyOptions?.onReplyStart?.();
          await vi.advanceTimersByTimeAsync(3000);
          expect(typing().length).toBeGreaterThan(before + 1);
          throw new Error("prepared reply dispatch runtime owner was not published for default");
        }),
      ).rejects.toThrow("prepared reply dispatch runtime owner was not published");
      const settled = typing().length;
      await vi.advanceTimersByTimeAsync(9000);
      expect(typing()).toHaveLength(settled);
    }
    const beforeSuccess = typing().length;
    await f.run(async (params) => {
      await params.replyOptions?.onReplyStart?.();
      await vi.advanceTimersByTimeAsync(3000);
      expect(typing().length).toBeGreaterThan(beforeSuccess + 1);
    });
    const settled = typing().length;
    await vi.advanceTimersByTimeAsync(9000);
    expect(typing()).toHaveLength(settled);
    expect(typing().every((call) => call.body.channel_id === "channel-1" &&
      call.body.parent_id === "thread-1")).toBe(true);
    expect(f.posts.size).toBe(0);
  });
});

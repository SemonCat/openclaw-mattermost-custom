// Mattermost tests cover monitor.inbound system event plugin behavior.
import { once } from "node:events";
import { createServer } from "node:http";
import { projectAgentToolActivity } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  createInboundDebouncer,
  resolveInboundDebounceMs,
} from "openclaw/plugin-sdk/channel-inbound-debounce";
import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import {
  hasControlCommand,
  shouldComputeCommandAuthorized,
} from "openclaw/plugin-sdk/command-auth-native";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { MattermostPost } from "./client.js";
import type { MattermostEventPayload } from "./monitor-websocket.js";
import { monitorMattermostProvider } from "./monitor.js";
import type { OpenClawConfig, ReplyPayload, RuntimeEnv } from "./runtime-api.js";

type TestInboundLifecycle = {
  abortSignal?: AbortSignal;
  onAdopted?: () => void | Promise<void>;
  onDeferred?: () => void;
  onDeferredHeartbeat?: () => void;
  onAdoptionFinalizing?: () => void;
  onFailed?: (error: unknown) => void | Promise<void>;
  onAbandoned?: () => void | Promise<void>;
};

type TestInboundDispatch = (params: {
  abortSignal: AbortSignal;
  onAdopted: () => Promise<void>;
  onDeferred: () => void;
  onDeferredHeartbeat?: () => void;
  onAdoptionFinalizing: () => void;
  onFailed?: (error: unknown) => Promise<void>;
  onAbandoned: () => Promise<void>;
}) => Promise<void>;

// Keep this standalone integration suite runnable against the published SDK.
// The monorepo helper is intentionally not part of the npm package.
const createTestInboundDebounceFlush = (params: {
  lifecycle?: TestInboundLifecycle;
  dispatch: TestInboundDispatch;
}) => {
  const source = params.lifecycle;
  const completion = params.dispatch({
    abortSignal: source?.abortSignal ?? new AbortController().signal,
    onAdopted: async () => await source?.onAdopted?.(),
    onDeferred: () => source?.onDeferred?.(),
    onDeferredHeartbeat: () => source?.onDeferredHeartbeat?.(),
    onAdoptionFinalizing: () => source?.onAdoptionFinalizing?.(),
    onFailed: source?.onFailed ? async (error) => await source.onFailed?.(error) : undefined,
    onAbandoned: async () => await source?.onAbandoned?.(),
  });
  return { admission: completion, completion };
};

class FakeWebSocket {
  public readonly sent: string[] = [];
  private readonly openListeners: Array<() => void> = [];
  private readonly messageListeners: Array<(data: Buffer) => void | Promise<void>> = [];
  private readonly pongListeners: Array<(data: Buffer) => void> = [];
  private readonly closeListeners: Array<(code: number, reason: Buffer) => void> = [];
  private readonly errorListeners: Array<(err: unknown) => void> = [];

  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: Buffer) => void | Promise<void>): void;
  on(event: "pong", listener: (data: Buffer) => void): void;
  on(event: "close", listener: (code: number, reason: Buffer) => void): void;
  on(event: "error", listener: (err: unknown) => void): void;
  on(event: "open" | "message" | "pong" | "close" | "error", listener: unknown): void {
    if (event === "open") {
      this.openListeners.push(listener as () => void);
      return;
    }
    if (event === "message") {
      this.messageListeners.push(listener as (data: Buffer) => void | Promise<void>);
      return;
    }
    if (event === "pong") {
      this.pongListeners.push(listener as (data: Buffer) => void);
      return;
    }
    if (event === "close") {
      this.closeListeners.push(listener as (code: number, reason: Buffer) => void);
      return;
    }
    this.errorListeners.push(listener as (err: unknown) => void);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  ping(): void {}

  close(): void {}

  terminate(): void {
    this.emitClose(1000);
  }

  get openListenerCount(): number {
    return this.openListeners.length;
  }

  emitOpen(): void {
    for (const listener of this.openListeners) {
      listener();
    }
    const challenge = this.sent
      .map((entry) => JSON.parse(entry) as { action?: string; seq?: number })
      .find((entry) => entry.action === "authentication_challenge");
    if (typeof challenge?.seq === "number") {
      void this.emitMessage({ status: "OK", seq_reply: challenge.seq });
    }
  }

  async emitMessage(payload: unknown): Promise<void> {
    const buffer = Buffer.from(JSON.stringify(payload), "utf8");
    await Promise.all(this.messageListeners.map((listener) => Promise.resolve(listener(buffer))));
  }

  emitClose(code: number, reason = ""): void {
    const buffer = Buffer.from(reason, "utf8");
    for (const listener of this.closeListeners) {
      listener(code, buffer);
    }
  }

  emitError(err: unknown): void {
    for (const listener of this.errorListeners) {
      listener(err);
    }
  }
}

const mockState = vi.hoisted(() => ({
  abortController: undefined as AbortController | undefined,
  agentEventListeners: [] as Array<
    (event: {
      runId?: string;
      stream: string;
      data: Record<string, unknown>;
      sessionKey?: string;
      mainSessionRestartRecovery?: true;
    }) => void
  >,
  createReplyDispatcherWithTyping: vi.fn(),
  createMattermostClient: vi.fn(),
  createMattermostPost: vi.fn(),
  createMattermostDraftStream: vi.fn(),
  deliveryPlanObserver: vi.fn(),
  onModelSelected: vi.fn(),
  dispatchInboundMessage: vi.fn(),
  enqueueSystemEvent: vi.fn(),
  fetchMattermostMe: vi.fn(),
  fetchMattermostPost: vi.fn(),
  getSessionEntry: vi.fn(),
  listSessionEntries: vi.fn(),
  getGlobalHookRunner: vi.fn(),
  hasMattermostThreadParticipation: vi.fn(),
  ingressOnDeferredHeartbeat: vi.fn(),
  sessionTranscriptListeners: [] as Array<(update: {
    target: { agentId: string; sessionId: string; sessionKey: string };
    message?: unknown;
    messageId?: string;
    messageSeq?: number;
    runId?: string;
  }) => void>,
  progressDrafts: [] as Array<{ getSnapshot: () => { lines: readonly unknown[] } }>,
  registerMattermostMonitorSlashCommands: vi.fn(),
  registerPluginHttpRoute: vi.fn(),
  recordMattermostThreadParticipation: vi.fn(),
  resolveChannelInfo: vi.fn(),
  resolveMattermostMedia: vi.fn(),
  resolveUserInfo: vi.fn(),
  runtimeCore: undefined as unknown,
  sendTypingIndicator: vi.fn(async () => {}),
  sendMessageMattermost: vi.fn(),
  updateMattermostPost: vi.fn(),
  updateMattermostPostMessageWithReadback: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/plugin-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/plugin-runtime")>()),
  getGlobalHookRunner: mockState.getGlobalHookRunner,
}));

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>()),
  resolveInboundSessionEnvelopeContextAsync: async (params: { cfg: OpenClawConfig }) => {
    const userTimezone = params.cfg.agents?.defaults?.userTimezone;
    return {
      envelopeOptions: {
        timezone: userTimezone,
        includeTimestamp: true,
        includeElapsed: true,
        userTimezone,
      },
      previousTimestamp: undefined,
    };
  },
}));

vi.mock("openclaw/plugin-sdk/channel-outbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-outbound")>();
  return {
    ...actual,
    createChannelProgressDraftCompositor: (
      ...args: Parameters<typeof actual.createChannelProgressDraftCompositor>
    ) => {
      const draft = actual.createChannelProgressDraftCompositor(...args);
      mockState.progressDrafts.push(draft);
      return draft;
    },
  };
});

vi.mock("openclaw/plugin-sdk/reply-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/reply-runtime")>();
  return {
    ...actual,
    createReplyDispatcherWithTyping: (...args: unknown[]) =>
      mockState.createReplyDispatcherWithTyping(...args),
    dispatchInboundMessage: async (params: Parameters<typeof actual.dispatchInboundMessage>[0]) => {
      try {
        return await mockState.dispatchInboundMessage(params);
      } finally {
        await params.onSettled?.();
      }
    },
  };
});

vi.mock("./client.js", async () => {
  const actual = await vi.importActual<typeof import("./client.js")>("./client.js");
  return {
    ...actual,
    createMattermostClient: mockState.createMattermostClient,
    createMattermostPost: mockState.createMattermostPost,
    fetchMattermostMe: mockState.fetchMattermostMe,
    fetchMattermostPost: mockState.fetchMattermostPost,
    normalizeMattermostBaseUrl: (value: string | undefined) => value?.trim() ?? "",
    updateMattermostPost: mockState.updateMattermostPost,
    updateMattermostPostMessageWithReadback: mockState.updateMattermostPostMessageWithReadback,
  };
});

vi.mock("./draft-stream.js", async () => {
  const actual = await vi.importActual<typeof import("./draft-stream.js")>("./draft-stream.js");
  return {
    createMattermostDraftStream: mockState.createMattermostDraftStream,
    createMattermostDraftPreviewBoundaryController:
      actual.createMattermostDraftPreviewBoundaryController,
  };
});

vi.mock("./monitor-resources.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./monitor-resources.js")>()),
  createMattermostMonitorResources: () => ({
    resolveMattermostMedia: mockState.resolveMattermostMedia,
    sendTypingIndicator: mockState.sendTypingIndicator,
    resolveChannelInfo: mockState.resolveChannelInfo,
    resolveUserInfo: mockState.resolveUserInfo,
    updateModelPickerPost: vi.fn(async () => {}),
  }),
}));

vi.mock("./monitor-ingress.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./monitor-ingress.js")>();
  return {
    ...actual,
    createMattermostIngressMonitor: (
      options: Parameters<typeof actual.createMattermostIngressMonitor>[0],
    ) => ({
      receive: async (rawEvent: string) => {
        const payload = JSON.parse(rawEvent) as MattermostEventPayload;
        const post =
          typeof payload.data?.post === "string"
            ? (JSON.parse(payload.data.post) as MattermostPost)
            : (payload.data?.post as MattermostPost | undefined);
        if (payload.event !== "posted" || !post) {
          return;
        }
        const senderId = post.user_id?.trim();
        if (!senderId) {
          throw new Error("Mattermost posted event is missing post.user_id");
        }
        await options.dispatch({ ...post, user_id: senderId }, payload, {
          abortSignal: new AbortController().signal,
          onAdopted: async () => {},
          onDeferred: () => {},
          onDeferredHeartbeat: mockState.ingressOnDeferredHeartbeat,
          onAdoptionFinalizing: () => {},
          onAbandoned: async () => {},
        });
      },
      stop: async () => {},
      waitForIdle: async () => {},
    }),
  };
});

vi.mock("./interaction-ingress.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./interaction-ingress.js")>();
  return {
    ...actual,
    createMattermostInteractionIngressMonitor: (options: {
      dispatch: (interaction: never) => Promise<void>;
    }) => ({
      admit: options.dispatch,
      stop: async () => {},
      waitForIdle: async () => {},
    }),
  };
});

vi.mock("./monitor-slash.js", () => ({
  registerMattermostMonitorSlashCommands: mockState.registerMattermostMonitorSlashCommands,
}));

vi.mock("./thread-participation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./thread-participation.js")>()),
  hasMattermostThreadParticipation: mockState.hasMattermostThreadParticipation,
  recordMattermostThreadParticipation: mockState.recordMattermostThreadParticipation,
}));

vi.mock("./runtime-api.js", async () => {
  const actual = await vi.importActual<typeof import("./runtime-api.js")>("./runtime-api.js");
  return {
    ...actual,
    buildAgentMediaPayload: vi.fn(() => ({})),
    createChannelPairingController: vi.fn(() => ({
      readStoreForDmPolicy: vi.fn(async () => []),
      upsertPairingRequest: vi.fn(async () => ({ code: "123456", created: true })),
    })),
    createChannelMessageReplyPipeline: vi.fn((params: { cfg: OpenClawConfig }) => ({
      onModelSelected: mockState.onModelSelected,
      typingCallbacks: {},
      resolveResponsePrefix: () => params.cfg.channels?.mattermost?.responsePrefix,
    })),
    registerPluginHttpRoute: mockState.registerPluginHttpRoute,
    resolveChannelMediaMaxBytes: vi.fn(() => 8 * 1024 * 1024),
    warnMissingProviderGroupPolicyFallbackOnce: vi.fn(),
  };
});

vi.mock("./send.js", async () => {
  const actual = await vi.importActual<typeof import("./send.js")>("./send.js");
  return {
    ...actual,
    sendMessageMattermost: mockState.sendMessageMattermost,
  };
});

function createRuntimeCore(
  cfg: OpenClawConfig,
  routeOverride?: {
    accountId?: string;
    agentId?: string;
    lastRoutePolicy?: "main" | "session";
    mainSessionKey?: string;
    sessionKey?: string;
  },
  overrides: {
    inboundDebounceMs?: number;
    resolveInboundDebounceMs?: typeof resolveInboundDebounceMs;
    isControlCommandMessage?: (text?: string) => boolean;
    shouldComputeCommandAuthorized?: (text?: string) => boolean;
    shouldHandleTextCommands?: () => boolean;
    textHasControlCommand?: (text?: string) => boolean;
    createInboundDebouncer?: typeof createInboundDebouncer;
    verboseDebug?: (message: string) => void;
    chunkMarkdownTextWithMode?: (
      text: string,
      limit: number,
      mode: "length" | "newline",
    ) => string[];
    chunkMode?: "length" | "newline";
    textChunkLimit?: number;
  } = {},
) {
  type ReplyDispatcherOptions = {
    deliver: (payload: ReplyPayload, info: { kind: "tool" | "block" | "final" }) => Promise<void>;
  };
  mockState.createReplyDispatcherWithTyping.mockImplementation(
    (options: ReplyDispatcherOptions) => ({
      dispatcher: {},
      replyOptions: {},
      markDispatchIdle: vi.fn(),
      markRunComplete: vi.fn(),
      options,
    }),
  );
  type RecordInboundSessionInput = {
    storePath: string;
    sessionKey: string;
    ctx: unknown;
    createIfMissing?: boolean;
    groupResolution?: unknown;
    onRecordError?: (error: unknown) => void;
    updateLastRoute?: {
      accountId?: string;
      channel?: string;
      mainDmOwnerPin?: {
        onSkip?: () => void;
        ownerRecipient?: string;
        senderRecipient?: string;
      };
      sessionKey?: string;
      to?: string;
    };
  };
  const recordInboundSession = vi.fn(async (_params: RecordInboundSessionInput) => {});
  const dispatchPlanForTest = vi.fn(
    async (turn: {
      cfg: OpenClawConfig;
      channel: string;
      route: { agentId: string; sessionKey: string };
      ctxPayload: { SessionKey?: string };
      dispatcherOptions?: Record<string, unknown>;
      delivery: {
        observeMessageSent?: true;
        deliver: (
          payload: ReplyPayload,
          info: { kind: "tool" | "block" | "final" },
        ) => Promise<unknown>;
        onDelivered?: (
          payload: ReplyPayload,
          info: { kind: "tool" | "block" | "final" },
          result?: {
            messageIds?: string[];
            visibleReplySent?: boolean;
            content?: string;
          },
        ) => Promise<void> | void;
        onError?: unknown;
      };
      replyOptions?: Record<string, unknown>;
      record?: {
        groupResolution?: unknown;
        createIfMissing?: boolean;
        updateLastRoute?: RecordInboundSessionInput["updateLastRoute"];
        onRecordError?: (err: unknown) => void;
      };
    }) => {
      mockState.deliveryPlanObserver(turn.delivery);
      await recordInboundSession({
        storePath: "/tmp/openclaw-test-sessions.json",
        sessionKey: turn.ctxPayload.SessionKey ?? turn.route.sessionKey,
        ctx: turn.ctxPayload,
        groupResolution: turn.record?.groupResolution,
        createIfMissing: turn.record?.createIfMissing,
        updateLastRoute: turn.record?.updateLastRoute,
        onRecordError: turn.record?.onRecordError ?? (() => undefined),
      });
      const prepared = mockState.createReplyDispatcherWithTyping({
        ...turn.dispatcherOptions,
        deliver: turn.delivery.deliver,
        onError: turn.delivery.onError,
      }) as { dispatcher: unknown; replyOptions?: Record<string, unknown> };
      const replyOptions = { ...prepared.replyOptions, ...turn.replyOptions } as {
        turnAdoptionLifecycle?: { onAdopted?: () => void | Promise<void> };
      };
      await replyOptions.turnAdoptionLifecycle?.onAdopted?.();
      const dispatchResult = await mockState.dispatchInboundMessage({
        ctx: turn.ctxPayload,
        cfg: turn.cfg,
        dispatcher: prepared.dispatcher,
        replyOptions,
        onSettled: turn.dispatcherOptions?.onSettled,
      });
      return {
        admission: { kind: "dispatch" as const },
        dispatched: true,
        ctxPayload: turn.ctxPayload,
        routeSessionKey: turn.route.sessionKey,
        dispatchResult,
      };
    },
  );
  const run = vi.fn(
    async (params: {
      raw: unknown;
      adapter: {
        ingest: (raw: unknown) => unknown;
        resolveTurn: (
          input: unknown,
          eventClass: { kind: "message"; canStartAgentTurn: true },
          preflight: Record<string, never>,
        ) => Parameters<typeof dispatchPlanForTest>[0];
      };
    }) => {
      const input = params.adapter.ingest(params.raw);
      const turn = params.adapter.resolveTurn(
        input,
        { kind: "message", canStartAgentTurn: true },
        {},
      );
      return await dispatchPlanForTest(turn);
    },
  );
  return {
    agent: {
      session: {
        getSessionEntry: mockState.getSessionEntry,
        getSessionEntryAsync: async (params: Parameters<typeof mockState.getSessionEntry>[0]) =>
          mockState.getSessionEntry(params),
        listSessionEntries: mockState.listSessionEntries,
      },
    },
    config: {
      current: () => cfg,
    },
    events: {
      onAgentEvent: (
        listener: (typeof mockState.agentEventListeners)[number],
      ) => {
        mockState.agentEventListeners.push(listener);
        return () => {
          const index = mockState.agentEventListeners.indexOf(listener);
          if (index >= 0) {
            mockState.agentEventListeners.splice(index, 1);
          }
        };
      },
      onSessionTranscriptUpdate: (listener: (typeof mockState.sessionTranscriptListeners)[number]) => {
        mockState.sessionTranscriptListeners.push(listener);
        return () => {
          const index = mockState.sessionTranscriptListeners.indexOf(listener);
          if (index >= 0) {
            mockState.sessionTranscriptListeners.splice(index, 1);
          }
        };
      },
    },
    logging: {
      shouldLogVerbose: () => Boolean(overrides.verboseDebug),
      getChildLogger: () => ({
        debug: overrides.verboseDebug ?? vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
    },
    media: {
      mediaKindFromMime: () => "document",
    },
    system: {
      enqueueSystemEvent: mockState.enqueueSystemEvent,
    },
    channel: {
      activity: {
        record: vi.fn(),
      },
      commands: {
        isControlCommandMessage: overrides.isControlCommandMessage ?? (() => false),
        shouldComputeCommandAuthorized: overrides.shouldComputeCommandAuthorized ?? (() => false),
        shouldHandleTextCommands: overrides.shouldHandleTextCommands ?? (() => false),
      },
      debounce: {
        resolveInboundDebounceMs:
          overrides.resolveInboundDebounceMs ?? (() => overrides.inboundDebounceMs ?? 0),
        createInboundDebouncer:
          overrides.createInboundDebouncer ??
          (<T>(params: {
            onFlush: (
              entries: T[],
              createFlush: typeof createTestInboundDebounceFlush,
            ) => { completion: Promise<void> };
          }) => ({
            enqueue: async (entry: T) => {
              await params.onFlush([entry], createTestInboundDebounceFlush).completion;
            },
            flushKey: async () => {},
            cancelKey: () => false,
            drain: async () => {},
          })),
      },
      groups: {
        resolveRequireMention: (params: { requireMentionOverride?: boolean }) =>
          params.requireMentionOverride ?? false,
      },
      media: {
        readRemoteMediaBuffer: vi.fn(),
        saveMediaBuffer: vi.fn(),
      },
      mentions: {
        buildMentionRegexes: () => [],
        matchesMentionPatterns: () => false,
      },
      pairing: {
        buildPairingReply: () => "pairing required",
      },
      reply: {
        settleReplyDispatcher: vi.fn(async ({ onSettled }) => onSettled?.()),
      },
      routing: {
        resolveAgentRoute: () => ({
          accountId: routeOverride?.accountId ?? "default",
          agentId: routeOverride?.agentId ?? "main",
          lastRoutePolicy: routeOverride?.lastRoutePolicy ?? "main",
          mainSessionKey: routeOverride?.mainSessionKey ?? "mattermost:default:channel:chan-1",
          sessionKey: routeOverride?.sessionKey ?? "mattermost:default:channel:chan-1",
        }),
      },
      session: {
        resolveStorePath: () => "/tmp/openclaw-test-sessions.json",
        recordInboundSession,
        updateLastRoute: vi.fn(async () => {}),
      },
      inbound: {
        run,
      },
      text: {
        chunkMarkdownTextWithMode:
          overrides.chunkMarkdownTextWithMode ?? ((text: string) => [text]),
        convertMarkdownTables: (text: string) => text,
        hasControlCommand: overrides.textHasControlCommand ?? (() => false),
        resolveChunkMode: () => overrides.chunkMode ?? "length",
        resolveMarkdownTableMode: () => "off",
        resolveTextChunkLimit: () => overrides.textChunkLimit ?? 4000,
      },
    },
  };
}

const testConfig: OpenClawConfig = {
  channels: {
    mattermost: {
      enabled: true,
      baseUrl: "https://mattermost.example.com",
      botToken: "bot-token",
      chatmode: "onmessage",
      dmPolicy: "open",
      groupPolicy: "open",
    },
  },
};

vi.mock("../runtime.js", () => ({
  getMattermostRuntime: () => mockState.runtimeCore,
  getOptionalMattermostRuntime: () => mockState.runtimeCore,
}));

const testRuntime = (): RuntimeEnv =>
  ({
    log: vi.fn(),
    error: vi.fn(),
    exit: ((code: number): never => {
      throw new Error(`exit ${code}`);
    }) as RuntimeEnv["exit"],
  }) satisfies RuntimeEnv;

function withAgentRunTerminalOutcome<T extends object>(
  result: T,
  outcome: "completed" | "failed",
): T {
  return Object.assign(result, {
    [Symbol.for("openclaw.agentRunTerminalOutcome")]: outcome,
  });
}

async function emitMattermostChannelPost(
  socket: FakeWebSocket,
  params: {
    id: string;
    message: string;
    rootId?: string;
    senderId?: string;
    senderName?: string;
    createAt?: number;
    type?: string;
  },
) {
  const senderId = params.senderId ?? "user-1";
  await socket.emitMessage({
    event: "posted",
    data: {
      channel_id: "chan-1",
      channel_name: "town-square",
      channel_display_name: "Town Square",
      sender_name: params.senderName ?? "alice",
      post: JSON.stringify({
        id: params.id,
        channel_id: "chan-1",
        user_id: senderId,
        message: params.message,
        root_id: params.rootId,
        create_at: params.createAt ?? 1_714_000_000_000,
        type: params.type,
      }),
    },
    broadcast: {
      channel_id: "chan-1",
      user_id: senderId,
    },
  });
}

describe("mattermost inbound user posts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.abortController = undefined;
    mockState.agentEventListeners.length = 0;
    mockState.progressDrafts.length = 0;
    mockState.sessionTranscriptListeners.length = 0;
    mockState.getGlobalHookRunner.mockReturnValue(null);
    mockState.getSessionEntry.mockReturnValue(undefined);
    mockState.listSessionEntries.mockReturnValue([]);
    mockState.hasMattermostThreadParticipation.mockResolvedValue(false);
    mockState.runtimeCore = createRuntimeCore(testConfig);
    mockState.createMattermostClient.mockReturnValue({});
    mockState.createMattermostPost.mockResolvedValue({ id: "task-card-post" });
    mockState.createMattermostDraftStream.mockReturnValue({
      update: vi.fn(),
      updateAssistantText: vi.fn(),
      flush: vi.fn(async () => {}),
      postId: vi.fn(() => undefined),
      clear: vi.fn(async () => {}),
      discardPending: vi.fn(async () => {}),
      seal: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      forceNewMessage: vi.fn(async () => {}),
      settleBoundaries: vi.fn(async () => {}),
      promoteFinalParts: vi.fn(async () => {}),
      resolveFinalText: (text: string) => ({ kind: "full" as const, text, publishedParts: [] }),
    });
    mockState.fetchMattermostMe.mockResolvedValue({
      id: "bot-user",
      username: "openclaw",
      update_at: 1,
    });
    mockState.fetchMattermostPost.mockResolvedValue({ message: "" });
    mockState.registerMattermostMonitorSlashCommands.mockResolvedValue(undefined);
    mockState.registerPluginHttpRoute.mockReturnValue(vi.fn());
    mockState.resolveChannelInfo.mockResolvedValue({
      id: "chan-1",
      name: "town-square",
      display_name: "Town Square",
      team_id: "team-1",
      type: "O",
    });
    mockState.resolveMattermostMedia.mockResolvedValue([]);
    mockState.resolveUserInfo.mockResolvedValue({ id: "user-1", username: "alice" });
    mockState.sendMessageMattermost.mockResolvedValue({});
    mockState.updateMattermostPostMessageWithReadback.mockResolvedValue({ id: "patched" });
    mockState.dispatchInboundMessage.mockImplementation(async () => {
      mockState.abortController?.abort();
    });
  });

  it("changes Mattermost debounce at admission without replacing the socket", async () => {
    const cfg = { ...testConfig, messages: { inbound: { debounceMs: 0 } } };
    setRuntimeConfigSnapshot(cfg, cfg);
    const enqueued: unknown[] = [];
    const flushes: unknown[][] = [];
    let resolveBufferedDispatch = () => {};
    const bufferedDispatched = new Promise<void>((resolve) => {
      resolveBufferedDispatch = resolve;
    });
    mockState.dispatchInboundMessage.mockImplementation(async ({ ctx }) => {
      if (ctx.BodyForAgent === "buffered") {
        resolveBufferedDispatch();
      }
    });
    mockState.runtimeCore = createRuntimeCore(cfg, undefined, {
      createInboundDebouncer: (options) => {
        const debouncer = createInboundDebouncer({
          ...options,
          onFlush: (entries, createFlush) => {
            flushes.push([...entries]);
            return options.onFlush(entries, createFlush);
          },
        });
        return {
          ...debouncer,
          enqueue: (entry) => {
            enqueued.push(entry);
            return debouncer.enqueue(entry);
          },
        };
      },
      resolveInboundDebounceMs,
    });
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const socketFactory = vi.fn(() => socket);
    const monitor = monitorMattermostProvider({
      config: cfg,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: socketFactory,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    const bodies = () =>
      mockState.dispatchInboundMessage.mock.calls.map(([params]) => params.ctx.BodyForAgent);
    const publishDebounce = (debounceMs: number) => {
      const current = {
        ...cfg,
        messages: { inbound: { byChannel: { mattermost: debounceMs } } },
      };
      setRuntimeConfigSnapshot(current, current);
    };

    try {
      await emitMattermostChannelPost(socket, { id: "debounce-1", message: "immediate" });
      await vi.waitFor(() => expect(bodies()).toEqual(["immediate"]));
      publishDebounce(500);
      await emitMattermostChannelPost(socket, { id: "debounce-2", message: "buffered" });
      // Enqueue has returned, but the real debouncer has not started this flush.
      expect(enqueued).toMatchObject([
        { post: { id: "debounce-1" } },
        { post: { id: "debounce-2" } },
      ]);
      expect(flushes).toMatchObject([[{ post: { id: "debounce-1" } }]]);
      expect(bodies()).toEqual(["immediate"]);
      publishDebounce(0);
      await bufferedDispatched;
      expect(bodies()).toEqual(["immediate", "buffered"]);
      await emitMattermostChannelPost(socket, { id: "debounce-3", message: "after disable" });
      expect(flushes).toMatchObject([
        [{ post: { id: "debounce-1" } }],
        [{ post: { id: "debounce-2" } }],
        [{ post: { id: "debounce-3" } }],
      ]);
      await vi.waitFor(() =>
        expect(bodies()).toEqual(["immediate", "buffered", "after disable"]),
      );
      expect(socketFactory).toHaveBeenCalledOnce();
    } finally {
      abortController.abort();
      socket.emitClose(1000);
      await monitor;
      clearRuntimeConfigSnapshot();
    }
  });

  it("publishes recovering while API authentication retries, including 401", async () => {
    const abortController = new AbortController();
    const statusSink = vi.fn();
    mockState.fetchMattermostMe.mockRejectedValue(new Error("HTTP 401 Unauthorized"));

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      statusSink,
    });

    await vi.waitFor(() => {
      expect(statusSink).toHaveBeenCalledWith({
        connected: false,
        lifecycle: "recovering",
        lastError: "Error: HTTP 401 Unauthorized",
      });
    });
    abortController.abort();
    await monitor;
  });

  it("rejects startup before opening the websocket when interactions cannot bind", async () => {
    const statusSink = vi.fn();
    const webSocketFactory = vi.fn(() => new FakeWebSocket());
    mockState.registerPluginHttpRoute.mockImplementationOnce(() => {
      throw new Error("Mattermost interactions route conflict");
    });

    await expect(
      monitorMattermostProvider({
        config: testConfig,
        runtime: testRuntime(),
        abortSignal: new AbortController().signal,
        statusSink,
        webSocketFactory,
      }),
    ).rejects.toThrow("Mattermost interactions route conflict");

    expect(mockState.registerPluginHttpRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "default",
        pluginId: "mattermost",
        source: "mattermost-interactions",
        replaceExisting: true,
        throwOnFailure: true,
      }),
    );
    expect(mockState.registerMattermostMonitorSlashCommands).not.toHaveBeenCalled();
    expect(webSocketFactory).not.toHaveBeenCalled();
    expect(statusSink).not.toHaveBeenCalledWith(expect.objectContaining({ lifecycle: "ready" }));
  });

  it("keeps websocket startup ready when slash command reconciliation rejects", async () => {
    const unregisterInteractions = vi.fn();
    const statusSink = vi.fn();
    const socket = new FakeWebSocket();
    const webSocketFactory = vi.fn(() => socket);
    const abortController = new AbortController();
    const runtime = testRuntime();
    mockState.registerPluginHttpRoute.mockReturnValueOnce(unregisterInteractions);
    mockState.registerMattermostMonitorSlashCommands.mockRejectedValueOnce(
      new Error("Mattermost slash setup failed"),
    );

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime,
      abortSignal: abortController.signal,
      statusSink,
      webSocketFactory,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();
    await socket.emitMessage({ status: "OK", seq_reply: 1 });

    await vi.waitFor(() => {
      expect(statusSink).toHaveBeenCalledWith(expect.objectContaining({ lifecycle: "ready" }));
      expect(runtime.error).toHaveBeenCalledWith(
        "mattermost: slash command reconciliation failed in background (message send/receive unaffected): Error: Mattermost slash setup failed",
      );
    });

    abortController.abort();
    await monitor;
    expect(unregisterInteractions).toHaveBeenCalledOnce();
    expect(webSocketFactory).toHaveBeenCalledOnce();
  });

  it("reattaches restart recovery typing and tool progress to the original thread", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const draftStream = mockState.createMattermostDraftStream();
    mockState.createMattermostDraftStream.mockReturnValue(draftStream);
    const config: OpenClawConfig = {
      channels: {
        mattermost: {
          ...testConfig.channels?.mattermost,
          streaming: { mode: "progress", progress: { toolProgress: true } },
        },
      },
    };
    mockState.runtimeCore = createRuntimeCore(config);

    const monitor = monitorMattermostProvider({
      config,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));

    const emitAgentEvent = (event: Parameters<(typeof mockState.agentEventListeners)[number]>[0]) => {
      for (const listener of [...mockState.agentEventListeners]) {
        listener(event);
      }
    };
    emitAgentEvent({
      runId: "restart-run-1",
      sessionKey: "agent:main:mattermost:channel:chan-1:thread:root-1",
      mainSessionRestartRecovery: true,
      stream: "lifecycle",
      data: { phase: "start" },
    });
    emitAgentEvent({
      runId: "restart-run-1",
      mainSessionRestartRecovery: true,
      stream: "tool",
      data: { phase: "start", name: "read", toolCallId: "tool-1", args: { path: "a" } },
    });

    await vi.waitFor(() => {
      expect(mockState.sendTypingIndicator).toHaveBeenCalledWith("chan-1", "root-1");
      expect(draftStream.update.mock.calls.map(([text]) => String(text)).join("\n")).toContain("📖 Read");
    });
    expect(mockState.createMattermostDraftStream).toHaveBeenLastCalledWith(
      expect.objectContaining({ channelId: "chan-1", rootId: "root-1" }),
    );

    emitAgentEvent({
      runId: "restart-run-1",
      mainSessionRestartRecovery: true,
      stream: "item",
      data: {
        kind: "tool",
        phase: "update",
        itemId: "tool-2",
        name: "exec",
        status: "running",
      },
    });
    await vi.waitFor(() => {
      expect(draftStream.update.mock.calls.map(([text]) => String(text)).join("\n")).toContain("🛠️ Exec");
    });

    emitAgentEvent({
      runId: "restart-run-1",
      sessionKey: "agent:main:mattermost:channel:chan-1:thread:root-1",
      mainSessionRestartRecovery: true,
      stream: "lifecycle",
      data: { phase: "end" },
    });
    await vi.waitFor(() => expect(draftStream.clear).toHaveBeenCalledOnce());

    abortController.abort();
    await monitor;
  });

  it("does not enqueue regular user posts as system events", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "chan-1",
        channel_name: "town-square",
        channel_display_name: "Town Square",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-inbound-system-event-regular",
          channel_id: "chan-1",
          user_id: "user-1",
          message: "hello from mattermost",
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: {
        channel_id: "chan-1",
        user_id: "user-1",
      },
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.enqueueSystemEvent).not.toHaveBeenCalled();
    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    expect(mockState.deliveryPlanObserver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ observeMessageSent: true }),
    );
    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(ctx?.BodyForAgent).toBe("hello from mattermost");
    expect(ctx?.ConversationLabel).toBe("Town Square id:chan-1");
    expect(ctx?.MessageSid).toBe("post-inbound-system-event-regular");
    expect(ctx?.ConversationRouteContextObserved).toBe(true);
    expect(ctx?.ConversationRoutePeerId).toBe("chan-1");
    expect(ctx?.GroupSpace).toBe("team-1");
    expect(ctx?.InboundAccessAuthorized).toBe(true);
    expect(ctx?.OriginatingChannel).toBe("mattermost");
    expect(ctx?.Provider).toBe("mattermost");
    expect(ctx?.NativeChannelId).toBe("chan-1");
  }, 30_000);

  it("keeps the first thread reply distinct from the hydrated automation alert", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const rootId = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const replyId = "bbbbbbbbbbbbbbbbbbbbbbbbbb";
    mockState.fetchMattermostPost.mockResolvedValueOnce({
      id: rootId,
      channel_id: "chan-1",
      user_id: "bot-user",
      message: 'Automation "daily-diary" failed: delivery timed out',
      create_at: 1_714_000_000_000,
    });
    const request = vi.fn(async (path: string) => {
      if (path === "/channels/chan-1") {
        return {
          id: "chan-1",
          name: "town-square",
          display_name: "Town Square",
          type: "O",
        };
      }
      if (path === `/posts/${rootId}/thread?perPage=51`) {
        return {
          order: [rootId, replyId],
          posts: {
            [rootId]: {
              id: rootId,
              channel_id: "chan-1",
              user_id: "bot-user",
              message: 'Automation "daily-diary" failed: delivery timed out',
              create_at: 1_714_000_000_000,
            },
            [replyId]: {
              id: replyId,
              root_id: rootId,
              channel_id: "chan-1",
              user_id: "user-1",
              message: "這又怎麼了",
              create_at: 1_714_000_001_000,
            },
          },
        };
      }
      if (path === "/users/ids") {
        return [
          { id: "bot-user", username: "openclaw" },
          { id: "user-1", username: "alice" },
        ];
      }
      throw new Error(`Unexpected Mattermost request: ${path}`);
    });
    mockState.createMattermostClient.mockReturnValue({
      baseUrl: "https://mattermost.example.com",
      apiBaseUrl: "https://mattermost.example.com/api/v4",
      token: "bot-token",
      request,
      fetchImpl: vi.fn(),
    });

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();
    await emitMattermostChannelPost(socket, {
      id: replyId,
      rootId,
      message: "這又怎麼了",
    });
    await monitor;

    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(mockState.fetchMattermostPost).toHaveBeenCalledWith(expect.anything(), rootId);
    expect(ctx?.BodyForAgent).toBe("這又怎麼了");
    expect(ctx?.Body).not.toContain('Automation "daily-diary" failed');
    expect(ctx?.CommandBody).toBe("這又怎麼了");
    expect(ctx?.ChannelStructuredContext).toContainEqual({
      label: "Mattermost thread context",
      source: "mattermost",
      payload: expect.stringContaining('Automation "daily-diary" failed'),
    });
  });

  it.each(["before", "after"])("forwards the pipeline model callback %s run start without owning a footer", async (order) => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const selected = { provider: "configured-provider", model: "selected-model", thinkLevel: "high" };
    mockState.dispatchInboundMessage.mockImplementation(async ({ replyOptions, ctx }) => {
      expect(replyOptions.onModelSelected).toBe(mockState.onModelSelected);
      if (order === "before") replyOptions.onModelSelected(selected);
      replyOptions.onPreparedAgentRunStart({ runId: "selected-run", transcriptStart: null });
      if (order === "after") replyOptions.onModelSelected(selected);
      expect(mockState.agentEventListeners.length).toBeGreaterThan(0);
      for (const listener of mockState.agentEventListeners) {
        listener({ runId: "selected-run", sessionKey: ctx.SessionKey, stream: "usage", data: { inputTokens: 50, outputTokens: 100 } });
      }
      expect(mockState.deliveryPlanObserver.mock.calls.at(-1)![0].onDelivered).toBeUndefined();
      abortController.abort();
    });

    const monitor = monitorMattermostProvider({
      config: testConfig, runtime: testRuntime(), abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    await emitMattermostChannelPost(socket, { id: `model-${order}`, message: "reply" });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.onModelSelected).toHaveBeenCalledExactlyOnceWith(selected);
    expect(mockState.updateMattermostPost).not.toHaveBeenCalled();
    expect(mockState.sessionTranscriptListeners).toHaveLength(0);
  });

  it("formats current and pending-history timestamps in the configured user timezone", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          envelopeTimezone: "user",
          userTimezone: "Asia/Jakarta",
        },
      },
      messages: { groupChat: { historyLimit: 1 } },
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "allowlist",
          groupAllowFrom: ["allowed-user"],
        },
      },
    };
    mockState.runtimeCore = createRuntimeCore(config);

    const monitor = monitorMattermostProvider({
      config,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await emitMattermostChannelPost(socket, {
      id: "timezone-history",
      message: "history in Jakarta",
      senderId: "denied-user",
      senderName: "mallory",
      createAt: 1_714_000_000_000,
    });
    await emitMattermostChannelPost(socket, {
      id: "timezone-current",
      message: "current in Jakarta",
      senderId: "allowed-user",
      senderName: "alice",
      createAt: 1_714_003_600_000,
    });
    socket.emitClose(1000);
    await monitor;

    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(ctx?.Body).toContain("Thu 2024-04-25 06:06:40");
    expect(ctx?.Body).toContain("Thu 2024-04-25 07:06:40");
    expect(ctx?.Body).toContain("history in Jakarta");
    expect(ctx?.Body).toContain("current in Jakarta");
  });

  it.each([
    {
      name: "default visibility",
      contextVisibility: undefined,
      expectedHistory: ["denied second", "denied third"],
    },
    {
      name: "explicit all visibility",
      contextVisibility: "all",
      expectedHistory: ["denied second", "denied third"],
    },
    {
      name: "allowlist visibility",
      contextVisibility: "allowlist",
      expectedHistory: [],
    },
    {
      name: "allowlist quote visibility",
      contextVisibility: "allowlist_quote",
      expectedHistory: [],
    },
  ] as const)(
    "keeps denied group history bounded and policy-safe with $name",
    async ({ contextVisibility, expectedHistory }) => {
      const socket = new FakeWebSocket();
      const abortController = new AbortController();
      mockState.abortController = abortController;
      const config: OpenClawConfig = {
        messages: { groupChat: { historyLimit: 2 } },
        channels: {
          ...(contextVisibility ? { defaults: { contextVisibility } } : {}),
          mattermost: {
            enabled: true,
            baseUrl: "https://mattermost.example.com",
            botToken: "bot-token",
            chatmode: "onmessage",
            dmPolicy: "open",
            groupPolicy: "allowlist",
            groupAllowFrom: ["allowed-user"],
          },
        },
      };
      const isControlCommandMessage = vi.fn((text?: string) => text?.trim() === "/reset");
      const runtimeCore = createRuntimeCore(config, undefined, {
        isControlCommandMessage,
        shouldHandleTextCommands: () => true,
      });
      mockState.runtimeCore = runtimeCore;

      const monitor = monitorMattermostProvider({
        config,
        runtime: testRuntime(),
        abortSignal: abortController.signal,
        webSocketFactory: () => socket,
      });

      await vi.waitFor(() => {
        expect(socket.openListenerCount).toBeGreaterThan(0);
      });
      socket.emitOpen();

      for (const [index, message] of ["/reset", "denied second", "denied third"].entries()) {
        await emitMattermostChannelPost(socket, {
          id: `denied-history-${index}`,
          message,
          senderId: "denied-user",
          senderName: "mallory",
        });
        expect(mockState.dispatchInboundMessage).not.toHaveBeenCalled();
        expect(runtimeCore.channel.session.recordInboundSession).not.toHaveBeenCalled();
        expect(mockState.createReplyDispatcherWithTyping).not.toHaveBeenCalled();
        expect(mockState.sendMessageMattermost).not.toHaveBeenCalled();
      }

      await emitMattermostChannelPost(socket, {
        id: "allowed-history-request",
        message: "summarize the conversation",
        senderId: "allowed-user",
        senderName: "alice",
      });
      socket.emitClose(1000);
      await monitor;

      expect(isControlCommandMessage).toHaveBeenCalledWith("/reset", config);
      expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
      expect(runtimeCore.channel.session.recordInboundSession).toHaveBeenCalledTimes(1);
      expect(mockState.createReplyDispatcherWithTyping).toHaveBeenCalledTimes(1);
      const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
      expect(ctx?.SenderId).toBe("allowed-user");
      expect(ctx?.BodyForAgent).toBe("summarize the conversation");
      expect(ctx?.CommandSource).toBeUndefined();
      expect(ctx?.InboundHistory?.map((entry: { body: string }) => entry.body) ?? []).toEqual(
        expectedHistory,
      );
      expect(ctx?.Body).not.toContain("/reset");
      for (const history of expectedHistory) {
        expect(ctx?.Body).toContain(history);
      }
      if (expectedHistory.length === 0) {
        expect(ctx?.Body).not.toContain("denied second");
        expect(ctx?.Body).not.toContain("denied third");
      }
    },
  );

  it.each([
    { name: "default visibility", contextVisibility: undefined, expectedHistory: true },
    { name: "allowlist visibility", contextVisibility: "allowlist", expectedHistory: false },
  ] as const)(
    "preserves denied history policy over authenticated Mattermost HTTP and WebSocket with $name",
    async ({ contextVisibility, expectedHistory }) => {
      const token = "mattermost-loopback-proof-token";
      const requests: Array<{ path: string; authorization?: string }> = [];
      const server = createServer((request, response) => {
        requests.push({
          path: request.url ?? "",
          authorization: request.headers.authorization,
        });
        response.setHeader("content-type", "application/json");
        if (request.headers.authorization !== `Bearer ${token}`) {
          response.writeHead(401);
          response.end(JSON.stringify({ message: "unauthorized" }));
          return;
        }
        if (request.url === "/api/v4/users/me") {
          response.end(JSON.stringify({ id: "bot-user", username: "openclaw", update_at: 1 }));
          return;
        }
        if (request.url === "/api/v4/channels/chan-1") {
          response.end(
            JSON.stringify({
              id: "chan-1",
              name: "town-square",
              display_name: "Town Square",
              team_id: "team-1",
              type: "O",
            }),
          );
          return;
        }
        response.writeHead(404);
        response.end(JSON.stringify({ message: "unknown loopback endpoint" }));
      });
      const websocket = new WebSocketServer({ server, path: "/api/v4/websocket" });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("expected a Mattermost loopback TCP address");
      }

      const abortController = new AbortController();
      mockState.abortController = abortController;
      const verboseDebug = vi.fn();
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const config: OpenClawConfig = {
        messages: { groupChat: { historyLimit: 2 } },
        channels: {
          ...(contextVisibility ? { defaults: { contextVisibility } } : {}),
          mattermost: {
            enabled: true,
            baseUrl,
            botToken: token,
            chatmode: "onmessage",
            dmPolicy: "open",
            groupPolicy: "allowlist",
            groupAllowFrom: ["allowed-user"],
            network: { dangerouslyAllowPrivateNetwork: true },
          },
        },
      };
      const runtimeCore = createRuntimeCore(config, undefined, { verboseDebug });
      mockState.runtimeCore = runtimeCore;
      const actualClient = await vi.importActual<typeof import("./client.js")>("./client.js");
      mockState.createMattermostClient.mockImplementation(actualClient.createMattermostClient);
      mockState.fetchMattermostMe.mockImplementation(actualClient.fetchMattermostMe);
      mockState.resolveChannelInfo.mockImplementation(async (channelId: string) => {
        const client = mockState.createMattermostClient.mock.results.at(-1)?.value;
        if (!client) {
          throw new Error("expected the production Mattermost HTTP client");
        }
        return await actualClient.fetchMattermostChannel(client, channelId);
      });

      const connection = once(websocket, "connection");
      let monitor: Promise<void> | undefined;
      try {
        monitor = monitorMattermostProvider({
          config,
          runtime: testRuntime(),
          abortSignal: abortController.signal,
        });
        const [socket] = await connection;
        const [rawAuthentication] = await once(socket, "message");
        expect(JSON.parse(String(rawAuthentication))).toMatchObject({
          action: "authentication_challenge",
          data: { token },
        });

        const sendPost = (params: { id: string; message: string; senderId: string }) => {
          socket.send(
            JSON.stringify({
              event: "posted",
              data: {
                channel_id: "chan-1",
                channel_name: "town-square",
                channel_display_name: "Town Square",
                sender_name: params.senderId === "allowed-user" ? "alice" : "mallory",
                post: JSON.stringify({
                  id: params.id,
                  channel_id: "chan-1",
                  user_id: params.senderId,
                  message: params.message,
                  create_at: 1_714_000_000_000,
                }),
              },
              broadcast: { channel_id: "chan-1", user_id: params.senderId },
            }),
          );
        };

        for (const [index, message] of ["denied first", "denied second"].entries()) {
          sendPost({
            id: `loopback-denied-${index}`,
            message,
            senderId: "denied-user",
          });
          await vi.waitFor(() => {
            const drops = verboseDebug.mock.calls.filter(([line]) =>
              String(line).includes("drop group sender=denied-user"),
            );
            expect(drops).toHaveLength(index + 1);
          });
          expect(mockState.dispatchInboundMessage).not.toHaveBeenCalled();
          expect(runtimeCore.channel.session.recordInboundSession).not.toHaveBeenCalled();
          expect(mockState.sendMessageMattermost).not.toHaveBeenCalled();
        }

        sendPost({
          id: "loopback-allowed",
          message: "summarize the conversation",
          senderId: "allowed-user",
        });
        await vi.waitFor(() => {
          expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
        });

        const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
        expect(ctx?.SenderId).toBe("allowed-user");
        expect(ctx?.BodyForAgent).toBe("summarize the conversation");
        expect(ctx?.InboundHistory?.map((entry: { body: string }) => entry.body) ?? []).toEqual(
          expectedHistory ? ["denied first", "denied second"] : [],
        );
        expect(requests.length).toBeGreaterThanOrEqual(4);
        expect(requests.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
        expect(requests.some((request) => request.path === "/api/v4/users/me")).toBe(true);
        expect(requests.some((request) => request.path === "/api/v4/channels/chan-1")).toBe(true);
      } finally {
        abortController.abort();
        for (const client of websocket.clients) {
          client.terminate();
        }
        if (monitor) {
          await monitor;
        }
        await new Promise<void>((resolve, reject) => {
          websocket.close((error) => (error ? reject(error) : resolve()));
        });
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    },
  );

  it("logs inbound identity and length without copying message content", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const verboseDebug = vi.fn();
    mockState.abortController = abortController;
    mockState.runtimeCore = createRuntimeCore(testConfig, undefined, { verboseDebug });

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "chan-1",
        channel_name: "town-square",
        channel_display_name: "Town Square",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-verbose-preview",
          channel_id: "chan-1",
          user_id: "user-1",
          message: `${"a".repeat(199)}😀tail`,
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: {
        channel_id: "chan-1",
        user_id: "user-1",
      },
    });
    socket.emitClose(1000);
    await monitor;

    expect(verboseDebug).toHaveBeenCalledWith(
      "mattermost inbound: from=mattermost:channel:chan-1 id=post-verbose-preview len=205",
    );
    expect(verboseDebug.mock.calls.flat().join("\n")).not.toContain("a".repeat(199));
  });

  it("dispatches a bare bot mention whose body is empty after normalization as a wake event", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "chan-1",
        channel_name: "town-square",
        channel_display_name: "Town Square",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-bare-mention",
          channel_id: "chan-1",
          user_id: "user-1",
          message: "@openclaw",
          create_at: 1_714_000_000_001,
        }),
      },
      broadcast: {
        channel_id: "chan-1",
        user_id: "user-1",
      },
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(ctx?.BodyForAgent).toBe("@openclaw");
    expect(ctx?.MessageSid).toBe("post-bare-mention");
    expect(ctx?.OriginatingChannel).toBe("mattermost");
    expect(ctx?.Provider).toBe("mattermost");
  });

  it("merges Mattermost progress preview updates and clears after message-tool delivery", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const draftStream = {
      update: vi.fn(),
      flush: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    mockState.createMattermostDraftStream.mockReturnValue(draftStream);
    const progressConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "open",
          streaming: {
            mode: "progress",
            progress: {
              label: false,
              toolProgress: true,
            },
          },
        },
      },
    };
    mockState.runtimeCore = createRuntimeCore(progressConfig);
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      await params.replyOptions?.onItemEvent?.(
        projectAgentToolActivity({
          toolCallId: "read-1",
          name: "read",
          phase: "start",
        }),
      );
      await params.replyOptions?.onToolStart?.({
        toolCallId: "read-1",
        name: "read",
        phase: "start",
      });
      params.replyOptions?.onAssistantMessageStart?.();
      params.replyOptions?.onReasoningEnd?.();
      await params.replyOptions?.onItemEvent?.(
        projectAgentToolActivity({
          toolCallId: "exec-1",
          name: "exec",
          phase: "start",
        }),
      );
      await params.replyOptions?.onToolStart?.({
        toolCallId: "exec-1",
        name: "exec",
        phase: "start",
      });
      await params.replyOptions?.onItemEvent?.({
        itemId: "tool:read-1",
        kind: "tool",
        name: "read",
        status: "completed",
        progressText: "done",
      });
      await params.replyOptions?.onReasoningStream?.({ text: "Thinking" });
      await params.replyOptions?.onReasoningEnd?.();
      await params.replyOptions?.onReasoningStream?.({ text: "Checking" });
      await params.replyOptions?.onItemEvent?.({
        itemId: "tool:read-1",
        kind: "tool",
        name: "read",
        status: "completed",
        progressText: "done",
      });
      await params.replyOptions?.onObservedReplyDelivery?.();
      abortController.abort();
    });

    const monitor = monitorMattermostProvider({
      config: progressConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "chan-1",
        channel_name: "town-square",
        channel_display_name: "Town Square",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-progress",
          channel_id: "chan-1",
          user_id: "user-1",
          message: "run this",
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: {
        channel_id: "chan-1",
        user_id: "user-1",
      },
    });
    socket.emitClose(1000);
    await monitor;

    const replyOptions = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].replyOptions;
    expect(replyOptions?.allowProgressCallbacksWhenSourceDeliverySuppressed).toBe(true);
    expect(draftStream.clear).toHaveBeenCalled();
    const updates = draftStream.update.mock.calls.map((call) => String(call[0]));
    expect(updates.at(-1)).toContain("📖 Read");
    expect(updates.at(-1)).toContain("🛠️ Exec");
    expect(updates.at(-1)).toContain("done");
    expect(updates.at(-1)).toContain("Checking");
    expect(updates.at(-1)).not.toContain("ThinkingChecking");
  });

  it("keeps a threaded durable plan card separate from tool progress and the final answer", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const draftStream = {
      update: vi.fn(),
      updateAssistantText: vi.fn(),
      flush: vi.fn(async () => {}),
      postId: vi.fn(() => undefined),
      clear: vi.fn(async () => {}),
      discardPending: vi.fn(async () => {}),
      seal: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      forceNewMessage: vi.fn(async () => {}),
      settleBoundaries: vi.fn(async () => {}),
      promoteFinalParts: vi.fn(async () => {}),
      resolveFinalText: (text: string) => ({ kind: "full" as const, text, publishedParts: [] }),
    };
    mockState.createMattermostDraftStream.mockReturnValue(draftStream);
    mockState.sendMessageMattermost.mockResolvedValue({
      messageId: "final-answer-post",
      channelId: "chan-1",
      receipt: createMessageReceiptFromOutboundResults({
        results: [{ messageId: "final-answer-post", channelId: "chan-1" }],
        kind: "text",
      }),
      content: "Final answer",
    });
    const progressConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "open",
          replyToMode: "all",
          streaming: {
            mode: "progress",
            progress: { label: false, toolProgress: true },
          },
        },
      },
    };
    mockState.runtimeCore = createRuntimeCore(progressConfig);
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "run-plan-1", transcriptStart: null });
      await params.replyOptions?.onPlanUpdate?.({
        title: "Implement durable cards",
        steps: [{ step: "Inspect", status: "in_progress" }],
      });
      await params.replyOptions?.onItemEvent?.(
        projectAgentToolActivity({
          toolCallId: "tool-1",
          name: "read",
          phase: "start",
        }),
      );
      await params.replyOptions?.onToolStart?.({
        toolCallId: "tool-1",
        name: "read",
        phase: "start",
      });
      await params.replyOptions?.onPlanUpdate?.({
        title: "Implement durable cards",
        steps: [
          { step: "Inspect", status: "completed" },
          { step: "Test", status: "in_progress" },
        ],
      });
      const delivery = mockState.deliveryPlanObserver.mock.calls.at(-1)?.[0] as {
        deliver: (payload: ReplyPayload, info: { kind: "final" }) => Promise<unknown>;
      };
      await delivery.deliver({ text: "Final answer" }, { kind: "final" });
      return withAgentRunTerminalOutcome({ counts: { final: 1 } }, "completed");
    });

    const monitor = monitorMattermostProvider({
      config: progressConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    await emitMattermostChannelPost(socket, {
      id: "post-durable-plan",
      rootId: "thread-root-1",
      message: "implement this",
    });
    await vi.waitFor(() => {
      expect(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message).toContain(
        "Task progress · Incomplete",
      );
    });
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    expect(mockState.createMattermostPost).toHaveBeenCalledOnce();
    expect(mockState.createMattermostPost).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        channelId: "chan-1",
        rootId: "thread-root-1",
        props: expect.objectContaining({
          openclaw_mattermost: {
            version: 1,
            kind: "task_progress",
            accountId: "default",
            agentId: "main",
            channelId: "chan-1",
            threadId: "thread-root-1",
            requester: { postId: "post-durable-plan", senderId: "user-1" },
          },
          openclaw_task_progress: expect.objectContaining({
            version: 1,
            status: "in_progress",
            steps: [{ step: "Inspect", status: "in_progress" }],
          }),
        }),
      }),
    );
    expect(mockState.createMattermostDraftStream).toHaveBeenCalledWith(
      expect.objectContaining({
        postProps: {
          openclaw_mattermost: {
            version: 1,
            kind: "turn_result",
            accountId: "default",
            agentId: "main",
            channelId: "chan-1",
            threadId: "thread-root-1",
          },
        },
      }),
    );
    expect(mockState.updateMattermostPost).toHaveBeenCalledTimes(2);
    expect(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message).toContain(
      "Task progress · Incomplete",
    );
    expect(draftStream.update).toHaveBeenCalled();
    expect(String(draftStream.update.mock.calls.at(-1)?.[0])).toContain("Read");
    expect(mockState.sendMessageMattermost).toHaveBeenCalledWith(
      "channel:chan-1",
      "Final answer",
      expect.objectContaining({ replyToId: "thread-root-1" }),
    );
    expect(mockState.createMattermostPost.mock.invocationCallOrder[0]).toBeLessThan(
      mockState.sendMessageMattermost.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("keeps the task card subscribed until a visible child work session settles", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    mockState.getSessionEntry.mockReturnValue({
      lastRunId: "child-run-1",
      status: "running",
    });
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "parent-run-1", transcriptStart: null });
      await params.replyOptions?.onPlanUpdate?.({
        title: "Parallel investigation",
        steps: [{ step: "Delegate focused check", status: "completed" }],
      });
      params.replyOptions?.onVisibleWorkSessions?.([
        {
          sessionKey: "agent:main:subagent:child-one",
          url: "https://control.example.com/sessions/child-one",
          label: "Inspect upstream",
          publicRead: true,
        },
      ]);
      return withAgentRunTerminalOutcome({ counts: {} }, "completed");
    });

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    const baselineAgentEventListenerCount = mockState.agentEventListeners.length;
    const baselineTranscriptListenerCount = mockState.sessionTranscriptListeners.length;
    await emitMattermostChannelPost(socket, {
      id: "post-visible-work-session",
      rootId: "thread-visible-work-session",
      message: "investigate in parallel",
    });

    await vi.waitFor(() => {
      expect(String(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message)).toContain(
        "[Inspect upstream](https://control.example.com/sessions/child-one) · Running",
      );
    });
    expect(mockState.agentEventListeners).toHaveLength(baselineAgentEventListenerCount + 1);
    expect(mockState.sessionTranscriptListeners).toHaveLength(baselineTranscriptListenerCount);

    for (const listener of [...mockState.agentEventListeners]) {
      listener({
        runId: "child-run-1",
        sessionKey: "agent:main:subagent:child-one",
        stream: "item",
        data: {
          phase: "update",
          kind: "tool",
          title: "Comparing callback order",
          status: "running",
        },
      });
    }
    await vi.waitFor(() => {
      expect(String(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message)).toContain(
        "Comparing callback order",
      );
    });

    for (const listener of [...mockState.agentEventListeners]) {
      listener({
        runId: "child-run-1",
        sessionKey: "agent:main:subagent:child-one",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    }
    await vi.waitFor(() => {
      expect(String(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message)).toContain(
        "Task progress · Completed",
      );
      expect(mockState.agentEventListeners).toHaveLength(baselineAgentEventListenerCount);
    });

    expect(mockState.getSessionEntry).toHaveBeenCalledWith({
      sessionKey: "agent:main:subagent:child-one",
    });
    expect(mockState.updateMattermostPost.mock.calls.at(-1)?.[1]).toBe("task-card-post");
    expect(String(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message)).toContain(
      "- [x] [Inspect upstream](https://control.example.com/sessions/child-one) · Completed",
    );

    abortController.abort();
    socket.emitClose(1000);
    await monitor;
    expect(mockState.sessionTranscriptListeners).toHaveLength(0);
  });

  it.each([[false, false], [true, false], [false, true], [true, true]] as const)(
    "completes the original task card across automatic parent continuation, children before return=%s, one successor=%s",
    async (childrenBeforeReturn, singleSuccessor) => {
      const socket = new FakeWebSocket();
      const abortController = new AbortController();
      const parentSessionKey = "agent:main:mattermost:channel:chan-1:thread:thread-continuation";
      const target = { agentId: "main", sessionId: "parent-incarnation", sessionKey: parentSessionKey };
      const planSteps = [
        "Collect full May/September PO and replies",
        "Verify roles, gaps, and monthly statistics",
        "Update concise HTML and source links",
      ];
      const childLabels = ["May first half", "May second half", "September first half", "September second half"];
      const children = childLabels.map((label, index) => ({ sessionKey: `child-${index}`, label }));
      mockState.getSessionEntry.mockImplementation(({ sessionKey }) => ({
        sessionId: sessionKey === parentSessionKey ? target.sessionId : `incarnation-${sessionKey}`,
        lastRunId: `${sessionKey}-run`, status: "running",
      }));
      mockState.runtimeCore = createRuntimeCore(testConfig, { sessionKey: "agent:main:mattermost:channel:chan-1" });
      mockState.sendMessageMattermost.mockImplementation(async (_to, text) => ({
        messageId: "separate-result-post", channelId: "chan-1", content: text,
        receipt: createMessageReceiptFromOutboundResults({
          results: [{ messageId: "separate-result-post", channelId: "chan-1" }], kind: "text",
        }),
      }));
      const endChildren = () => {
        for (const child of children) for (const listener of [...mockState.agentEventListeners]) {
          listener({ sessionKey: child.sessionKey, runId: `${child.sessionKey}-run`,
            stream: "lifecycle", data: { phase: "end" } });
        }
      };
      mockState.dispatchInboundMessage.mockImplementation(async (params) => {
        expect(params.ctx.SessionKey).toBe(parentSessionKey);
        params.replyOptions?.onPreparedAgentRunStart?.({ runId: "parent-initial-run", transcriptStart: null });
        await params.replyOptions?.onPlanUpdate?.({
          source: "openclaw", steps: planSteps.map((step) => ({ step, status: "pending" })),
        });
        params.replyOptions?.onVisibleWorkSessions?.(children);
        if (childrenBeforeReturn) endChildren();
        const delivery = mockState.deliveryPlanObserver.mock.calls.at(-1)?.[0];
        await delivery.deliver({ text: "Continuing this work; result will follow" }, { kind: "final" });
        for (const listener of [...mockState.agentEventListeners]) {
          listener({ sessionKey: parentSessionKey, runId: "parent-initial-run",
            stream: "lifecycle", data: { phase: "end", yielded: true,
              livenessState: "paused", stopReason: "end_turn" } });
        }
        return withAgentRunTerminalOutcome({ counts: { final: 1 } }, "completed");
      });
      let seq = 0;
      const emit = (message: unknown, runId?: string) => {
        for (const listener of [...mockState.sessionTranscriptListeners]) {
          listener({ target, message, messageSeq: ++seq, runId });
        }
      };
      const continuePlan = (allCompleted: boolean) => {
        const runId = singleSuccessor ? "one-parent-successor" : `parent-continuation-${allCompleted}`;
        const toolCallId = `continued-plan-${allCompleted}`;
        if (!singleSuccessor || !allCompleted) emit({ role: "user", provenance: { kind: "inter_session", sourceChannel: "internal",
          sourceTool: "subagent_settle", sourceSessionKey: children[0].sessionKey }, content: [] });
        emit({ role: "assistant", __openclaw: { runId }, stopReason: "toolUse",
          content: [{ type: "toolCall", id: toolCallId, name: "tool_call", arguments: {
            id: "openclaw:core:progress_card", args: { plan: planSteps.map((step, index) => ({
              step, status: !allCompleted && index === 2 ? "in_progress" : "completed",
            })) },
          } }] });
        emit({ role: "toolResult", __openclaw: { runId }, toolName: "tool_call", toolCallId, isError: false,
          content: [{ type: "text", text: JSON.stringify({
            tool: { id: "openclaw:core:progress_card", name: "progress_card", source: "openclaw" },
            result: { content: [], details: { revision: allCompleted ? 3 : 2,
              steps: { completed: allCompleted ? 3 : 2, total: 3 } } },
          }) }] });
        if (!singleSuccessor || allCompleted) {
          emit({ role: "assistant", __openclaw: { runId }, stopReason: "stop", content: [] }, runId);
          for (const listener of [...mockState.agentEventListeners]) {
            listener({ sessionKey: parentSessionKey, runId, stream: "lifecycle",
              data: { phase: "end", ...(!allCompleted
                ? { yielded: true, livenessState: "paused", stopReason: "end_turn" } : {}) } });
          }
        }
      };
      const monitor = monitorMattermostProvider({
        config: testConfig, runtime: testRuntime(), abortSignal: abortController.signal,
        webSocketFactory: () => socket,
      });
      try {
        await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
        socket.emitOpen();
        const transcriptBaseline = mockState.sessionTranscriptListeners.length;
        await emitMattermostChannelPost(socket, {
          id: "post-continuation", rootId: "thread-continuation", message: "Analyze the two months",
        });
        await vi.waitFor(() => expect(mockState.sessionTranscriptListeners).toHaveLength(transcriptBaseline));
        if (!childrenBeforeReturn) endChildren();
        await vi.waitFor(() => {
          const message = String(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message);
          expect(message).toContain("Task progress · In progress");
          for (const label of childLabels) expect(message).toContain(`${label} · Completed`);
        });
        continuePlan(false);
        await vi.waitFor(() => {
          const message = String(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message);
          expect(message).toContain("Task progress · In progress");
          expect(message).toContain(`- [x] ${planSteps[0]}`);
          expect(message).toContain(`- [ ] **${planSteps[2]}**`);
        });
        continuePlan(true);
        await vi.waitFor(() => {
          const message = String(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message);
          expect(message).toContain("Task progress · Completed");
          for (const step of planSteps) expect(message).toContain(`- [x] ${step}`);
        });
        const delivery = mockState.deliveryPlanObserver.mock.calls.at(-1)?.[0];
        await delivery.deliver({ text: "Both months analyzed; original HTML updated and validated" }, { kind: "final" });
        expect(mockState.dispatchInboundMessage).toHaveBeenCalledOnce();
        expect(mockState.createMattermostPost).toHaveBeenCalledOnce();
        expect(mockState.createMattermostPost.mock.invocationCallOrder[0]).toBeLessThan(
          mockState.sendMessageMattermost.mock.invocationCallOrder[0],
        );
        expect(mockState.updateMattermostPost.mock.calls.every((call) => call[1] === "task-card-post")).toBe(true);
        expect(mockState.sendMessageMattermost).toHaveBeenLastCalledWith(
          "channel:chan-1", "Both months analyzed; original HTML updated and validated",
          expect.objectContaining({ replyToId: "thread-continuation" }),
        );
      } finally {
        abortController.abort(); socket.emitClose(1000); await monitor;
      }
      expect(mockState.sessionTranscriptListeners).toHaveLength(0);
      expect(mockState.agentEventListeners).toHaveLength(0);
    },
  );

  it.each(["accepted", "rejected", "read-failure", "terminal-retire", "post-adoption-steer", "reset"] as const)(
    "keeps the real steer/yield continuation sequence safe with adoption=%s", async (adoption) => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const parentSessionKey = "agent:main:mattermost:channel:chan-1:thread:thread-live-continuation";
    const target = { agentId: "main", sessionId: "parent-incarnation", sessionKey: parentSessionKey };
    const cfg: OpenClawConfig = { ...testConfig, channels: { mattermost: {
      ...testConfig.channels?.mattermost, streaming: { mode: "progress", progress: { toolProgress: true } },
    } } };
    mockState.runtimeCore = createRuntimeCore(cfg, { sessionKey: "agent:main:mattermost:channel:chan-1" });
    mockState.getSessionEntry.mockImplementation(({ sessionKey }) => ({
      sessionId: sessionKey === parentSessionKey ? target.sessionId : "child-incarnation",
      lastRunId: sessionKey === parentSessionKey ? "initial-run" : "child-run", status: "running",
    }));
    const posts = new Map<string, MattermostPost>();
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.split("?")[0] === "/posts" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        const post = { ...body, id: `post-${posts.size + 1}`, user_id: "bot-user" };
        posts.set(post.id, post);
        return post;
      }
      const id = path.split("/")[2];
      if (adoption === "read-failure" && path === "/posts/post-2" && !init?.method) {
        throw new Error("Transient adoption confirmation failure");
      }
      if (init?.method === "DELETE") { posts.delete(id); return; }
      const post = posts.get(id);
      if (!post) throw new Error("Unknown test post");
      if (init?.method === "PUT") Object.assign(post, JSON.parse(String(init.body)));
      return { ...post };
    });
    const client = { baseUrl: "https://mattermost.example.com", apiBaseUrl: "https://mattermost.example.com/api/v4",
      token: "test-token", request, fetchImpl: vi.fn() };
    mockState.createMattermostClient.mockReturnValue(client);
    const actualClient = await vi.importActual<typeof import("./client.js")>("./client.js");
    mockState.createMattermostPost.mockImplementation(actualClient.createMattermostPost);
    mockState.fetchMattermostPost.mockImplementation(actualClient.fetchMattermostPost);
    mockState.updateMattermostPost.mockImplementation(actualClient.updateMattermostPost);
    mockState.updateMattermostPostMessageWithReadback.mockImplementation(actualClient.updateMattermostPostMessageWithReadback);
    const actualDraft = await vi.importActual<typeof import("./draft-stream.js")>("./draft-stream.js");
    mockState.createMattermostDraftStream.mockImplementation(actualDraft.createMattermostDraftStream);
    mockState.sendMessageMattermost.mockImplementation(async (_to, text) => {
      const post = await request("/posts", { method: "POST", body: JSON.stringify({
        channel_id: "chan-1", root_id: "thread-live-continuation", message: text,
      }) });
      return { messageId: post!.id, channelId: "chan-1", content: text };
    });
    let releaseOriginal: () => void = () => {};
    const originalGate = new Promise<void>((resolve) => { releaseOriginal = resolve; });
    let originalStarted = false;
    type Draft = Parameters<NonNullable<import("openclaw/plugin-sdk/reply-runtime").ReplyDispatchRuntimeInfo["adoptProgressDraft"]>>[0];
    let retained: Draft | undefined;
    const adopt = vi.fn((draft: Draft) => { retained = draft; return adoption !== "rejected"; });
    let originalDelivery: { deliver: (payload: ReplyPayload, info: unknown) => Promise<unknown> };
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      if (params.ctx.MessageSid !== "original-input") return { counts: {}, deferredToActiveRun: "steer" };
      originalDelivery = mockState.deliveryPlanObserver.mock.calls.at(-1)?.[0];
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "initial-run", transcriptStart: null });
      await params.replyOptions?.onPlanUpdate?.({ source: "openclaw", explanation: "Investigating the task" });
      params.replyOptions?.onVisibleWorkSessions?.([{ sessionKey: "child-1", label: "Evidence" }]);
      await params.replyOptions?.onItemEvent?.(projectAgentToolActivity({ toolCallId: "first-read", name: "read", phase: "start" }));
      originalStarted = true;
      await originalGate;
      await originalDelivery.deliver({ text: "Waiting for delegated work" }, { kind: "final", adoptProgressDraft: adopt });
      for (const listener of [...mockState.agentEventListeners]) listener({
        sessionKey: parentSessionKey, runId: "initial-run", stream: "lifecycle",
        data: { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" },
      });
      return withAgentRunTerminalOutcome({ counts: { final: 1 } }, "completed");
    });
    const monitor = monitorMattermostProvider({ config: cfg, runtime: testRuntime(),
      abortSignal: abortController.signal, webSocketFactory: () => socket });
    let original: Promise<void> | undefined;
    let seq = 0;
    const emit = (message: unknown, runId?: string) => {
      for (const listener of [...mockState.sessionTranscriptListeners]) listener({ target, message, messageSeq: ++seq, runId });
    };
    try {
      await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
      socket.emitOpen();
      original = emitMattermostChannelPost(socket, {
        id: "original-input", rootId: "thread-live-continuation", message: "Investigate",
      });
      await vi.waitFor(() => expect(originalStarted).toBe(true));
      for (let i = 0; i < 3; i++) {
        await emitMattermostChannelPost(socket, { id: `steer-${i}`,
          rootId: "thread-live-continuation", message: `Additional constraint ${i}` });
        emit({ role: "user", content: [{ type: "text", text: "Private steer body" }] });
      }
      releaseOriginal();
      await original;
      if (adoption === "read-failure") expect(adopt).not.toHaveBeenCalled();
      else expect(adopt).toHaveBeenCalledOnce();
      const creates = () => request.mock.calls.filter(([path, init]) => path.split("?")[0] === "/posts" && init?.method === "POST");
      const fallsBackToFinal = adoption === "rejected" || adoption === "read-failure";
      expect(mockState.sendMessageMattermost).toHaveBeenCalledTimes(fallsBackToFinal ? 1 : 0);
      expect(creates()).toHaveLength(fallsBackToFinal ? 3 : 2);
      expect(posts.get("post-1")?.message).toContain("Task progress · In progress");
      if (fallsBackToFinal) {
        expect(posts.has("post-2")).toBe(false);
        expect(posts.get("post-3")?.message).toBe("Waiting for delegated work");
        expect(request.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true);
        if (adoption === "read-failure") return;
        const count = request.mock.calls.length;
        retained!.push({ itemId: "rejected", kind: "tool", name: "exec", status: "running" });
        retained!.retire();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(request.mock.calls).toHaveLength(count);
        return;
      }
      expect(posts.get("post-2")?.message).not.toContain("Task progress");
      if (adoption === "reset") {
        for (const listener of [...mockState.sessionTranscriptListeners]) listener({
          target: { ...target, sessionId: "replaced-session" }, messageSeq: ++seq,
          message: { role: "user", content: [] },
        });
        await vi.waitFor(() => expect(posts.has("post-2")).toBe(false));
        const count = request.mock.calls.length;
        retained!.push({ itemId: "wrong-session", kind: "tool", name: "exec", status: "running" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(request.mock.calls).toHaveLength(count);
        expect(creates()).toHaveLength(2);
        return;
      }
      if (adoption === "post-adoption-steer") {
        await emitMattermostChannelPost(socket, { id: "late-steer",
          rootId: "thread-live-continuation", message: "Continue with this additional constraint" });
        emit({ role: "user", content: [{ type: "text", text: "Private late steer" }] });
        expect(posts.has("post-2")).toBe(true);
        expect(request.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
      }
      for (const listener of [...mockState.agentEventListeners]) listener({
        sessionKey: "child-1", runId: "child-run", stream: "lifecycle", data: { phase: "end" },
      });
      emit({ role: "user", provenance: { kind: "inter_session", sourceChannel: "internal",
        sourceTool: "subagent_settle", sourceSessionKey: "child-1" } });
      emit({ role: "assistant", __openclaw: { runId: "settle-run" },
        content: [{ type: "text", text: "Private suppressed commentary" }] });
      retained!.push({ itemId: "requester:tool", kind: "tool", name: "exec", phase: "update", status: "running" });
      await vi.waitFor(() => expect(posts.get("post-2")?.message).toContain("Exec: running"), { timeout: 3000 });
      retained!.push({ itemId: "requester:tool", kind: "tool", name: "exec", phase: "end", status: "completed" });
      await vi.waitFor(() => {
        expect(posts.get("post-2")?.message).toContain("Exec");
        expect(posts.get("post-2")?.message).not.toContain("Exec: running");
      }, { timeout: 3000 });
      expect(creates()).toHaveLength(2);
      expect(request.mock.calls.filter(([, init]) => init?.method === "PUT").every(
        ([path]) => path === "/posts/post-1/patch" || path === "/posts/post-2/patch",
      )).toBe(true);
      expect(JSON.stringify(request.mock.calls)).not.toContain("Private");
      emit({ role: "assistant", __openclaw: { runId: "settle-run" }, content: [], stopReason: "stop" }, "settle-run");
      for (const listener of [...mockState.agentEventListeners]) listener({
        sessionKey: parentSessionKey, runId: "settle-run", stream: "lifecycle", data: { phase: "end" },
      });
      if (adoption === "terminal-retire") retained!.retire();
      await vi.waitFor(() => expect(posts.get("post-1")?.message).toContain("Task progress · Completed"));
      retained!.retire();
      await vi.waitFor(() => expect(posts.has("post-2")).toBe(false));
      await originalDelivery!.deliver({ text: "Verified final result" }, { kind: "final" });
      expect(creates()).toHaveLength(3);
      expect(mockState.sendMessageMattermost).toHaveBeenCalledOnce();
      const count = request.mock.calls.length;
      retained!.push({ itemId: "stale", kind: "tool", name: "read", status: "running" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(request.mock.calls).toHaveLength(count);
    } finally {
      releaseOriginal();
      await original;
      abortController.abort(); socket.emitClose(1000); await monitor;
    }
    },
  );

  it("discovers a hidden child session from this turn and keeps the task card live", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    mockState.listSessionEntries.mockReturnValue([
      {
        sessionKey: "agent:main:subagent:hidden-child",
        entry: {
          spawnedBy:
            "mattermost:default:channel:chan-1:thread:thread-hidden-work-session",
          createdAt: Number.MAX_SAFE_INTEGER,
          label: "Context Mode source comparison",
          lastRunId: "hidden-child-run",
          status: "running",
        },
      },
      {
        sessionKey: "agent:main:subagent:old-child",
        entry: {
          spawnedBy:
            "mattermost:default:channel:chan-1:thread:thread-hidden-work-session",
          createdAt: 1,
          label: "Old investigation",
          status: "running",
        },
      },
      {
        sessionKey: "agent:main:subagent:other-parent",
        entry: {
          spawnedBy: "agent:main:another-thread",
          createdAt: Number.MAX_SAFE_INTEGER,
          label: "Unrelated investigation",
          status: "running",
        },
      },
    ]);
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "parent-run-hidden-child", transcriptStart: null });
      await params.replyOptions?.onPlanUpdate?.({
        title: "Compare context modes",
        steps: [{ step: "Delegate source comparison", status: "completed" }],
      });
      return withAgentRunTerminalOutcome({ counts: {} }, "completed");
    });

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    const baselineAgentEventListenerCount = mockState.agentEventListeners.length;
    await emitMattermostChannelPost(socket, {
      id: "post-hidden-work-session",
      rootId: "thread-hidden-work-session",
      message: "compare context modes",
    });

    await vi.waitFor(() => {
      const message = String(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message);
      expect(message).toContain("Task progress · In progress");
      expect(message).toContain("Context Mode source comparison · Running");
      expect(message).not.toContain("Old investigation");
      expect(message).not.toContain("Unrelated investigation");
    });
    expect(mockState.agentEventListeners).toHaveLength(baselineAgentEventListenerCount + 1);
    expect(mockState.listSessionEntries).toHaveBeenCalledWith({
      agentId: "main",
      readOnly: true,
    });

    for (const listener of [...mockState.agentEventListeners]) {
      listener({
        runId: "hidden-child-run",
        sessionKey: "agent:main:subagent:hidden-child",
        stream: "item",
        data: {
          phase: "update",
          title: "Reviewing source differences",
        },
      });
    }
    // No public-read grant: raw child event prose cannot cross into the channel.
    await Promise.resolve();
    expect(String(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message))
      .not.toContain("Reviewing source differences");

    for (const listener of [...mockState.agentEventListeners]) {
      listener({
        runId: "hidden-child-run",
        sessionKey: "agent:main:subagent:hidden-child",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    }
    await vi.waitFor(() => {
      const message = String(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message);
      expect(message).toContain("Task progress · Completed");
      expect(message).toContain("- [x] Context Mode source comparison · Completed");
      expect(mockState.agentEventListeners).toHaveLength(baselineAgentEventListenerCount);
    });

    abortController.abort();
    socket.emitClose(1000);
    await monitor;
  });

  it("renders markdown-only native progress cards instead of an empty placeholder", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const nativeMarkdown = [
      '<progress aria-label="Deploy · 4/5" value="4" max="5"></progress>',
      "**AWS deployment in progress**",
      "",
      "- Build complete",
      "- Running canary",
    ].join("\n");
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({ runId: "run-markdown-progress", transcriptStart: null });
      await params.replyOptions?.onToolStart?.({
        toolCallId: "progress-card-1",
        name: "progress_card",
        phase: "start",
        args: { markdown: nativeMarkdown },
      });
      await params.replyOptions?.onPlanUpdate?.({
        phase: "update",
        title: "Plan updated",
        source: "openclaw",
        steps: [],
      });
      return withAgentRunTerminalOutcome({ counts: {} }, "completed");
    });

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    await emitMattermostChannelPost(socket, {
      id: "post-markdown-progress",
      rootId: "thread-markdown-progress",
      message: "deploy this",
    });
    await vi.waitFor(() => expect(mockState.createMattermostPost).toHaveBeenCalledOnce());
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    const createdMessage = String(mockState.createMattermostPost.mock.calls[0]?.[1].message);
    expect(createdMessage).toContain("Deploy · 4/5");
    expect(createdMessage).toContain("AWS deployment in progress");
    expect(createdMessage).toContain("Running canary");
    expect(createdMessage).not.toContain("Plan updated");
  });

  it("does not reuse markdown from a failed native progress-card call", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      await params.replyOptions?.onToolStart?.({
        toolCallId: "failed-progress-card",
        name: "progress_card",
        phase: "start",
        args: { markdown: "Failed draft" },
      });
      await params.replyOptions?.onItemEvent?.({
        toolCallId: "failed-progress-card",
        kind: "tool",
        name: "progress_card",
        phase: "end",
        status: "failed",
      });
      await params.replyOptions?.onToolStart?.({
        toolCallId: "accepted-progress-card",
        name: "progress_card",
        phase: "start",
        args: { markdown: "Accepted progress" },
      });
      await params.replyOptions?.onPlanUpdate?.({
        phase: "update",
        title: "Plan updated",
        source: "openclaw",
        steps: [],
      });
      return withAgentRunTerminalOutcome({ counts: {} }, "completed");
    });

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    await emitMattermostChannelPost(socket, {
      id: "post-after-failed-progress",
      message: "continue after a failed progress update",
    });
    await vi.waitFor(() => expect(mockState.createMattermostPost).toHaveBeenCalledOnce());
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    const createdMessage = String(mockState.createMattermostPost.mock.calls[0]?.[1].message);
    expect(createdMessage).toContain("Accepted progress");
    expect(createdMessage).not.toContain("Failed draft");
  });

  it("keeps queued follow-up presentation alive until its deferred lifecycle settles", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    let stopped = false;
    let toolUpdateAfterStop = false;
    const draftStream = {
      update: vi.fn(() => {
        toolUpdateAfterStop ||= stopped;
      }),
      updateAssistantText: vi.fn(),
      flush: vi.fn(async () => {}),
      postId: vi.fn(() => undefined),
      clear: vi.fn(async () => {}),
      discardPending: vi.fn(async () => {}),
      seal: vi.fn(async () => {}),
      stop: vi.fn(async () => {
        stopped = true;
      }),
      forceNewMessage: vi.fn(async () => {}),
      settleBoundaries: vi.fn(async () => {}),
      promoteFinalParts: vi.fn(async () => {}),
      resolveFinalText: (text: string) => ({ kind: "full" as const, text, publishedParts: [] }),
    };
    mockState.createMattermostDraftStream.mockReturnValue(draftStream);

    let followupReplyOptions:
      | {
          onQueuedFollowupAdmitted?: () => void;
          onPreparedAgentRunStart?: (start: { runId: string; transcriptStart: null }) => void;
          onPlanUpdate?: (plan: {
            title: string;
            steps: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<boolean> | boolean;
          onToolStart?: (payload: {
            toolCallId: string;
            name: string;
            phase: "start";
          }) => Promise<boolean> | boolean;
          onItemEvent?: (payload: ReturnType<typeof projectAgentToolActivity>) =>
            | Promise<boolean>
            | boolean;
          onQueuedFollowupSettled?: () => Promise<void> | void;
          turnAdoptionLifecycle?: { onSettled?: () => void };
        }
      | undefined;
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      followupReplyOptions = params.replyOptions as typeof followupReplyOptions;
      return {
        queuedFinal: false,
        counts: {},
        deferredToActiveRun: "followup",
      };
    });

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    const inbound = emitMattermostChannelPost(socket, {
      id: "post-queued-late-plan",
      rootId: "thread-root-queued",
      message: "continue after the current turn",
    });
    await vi.waitFor(() => expect(followupReplyOptions).toBeDefined());
    await new Promise<void>((resolve) => setImmediate(resolve));
    const stoppedBeforeFollowupCallbacks = draftStream.stop.mock.calls.length > 0;
    await inbound;

    followupReplyOptions?.onQueuedFollowupAdmitted?.();
    followupReplyOptions?.onPreparedAgentRunStart?.({ runId: "run-queued-late-plan", transcriptStart: null });
    await followupReplyOptions?.onPlanUpdate?.({
      title: "Continue queued work",
      steps: [{ step: "Inspect live state", status: "in_progress" }],
    });
    await followupReplyOptions?.onItemEvent?.(
      projectAgentToolActivity({
        toolCallId: "tool-queued-1",
        name: "read",
        phase: "start",
      }),
    );
    await followupReplyOptions?.onToolStart?.({
      toolCallId: "tool-queued-1",
      name: "read",
      phase: "start",
    });
    for (const listener of mockState.agentEventListeners) {
      listener({
        runId: "run-queued-late-plan",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    }
    await followupReplyOptions?.onQueuedFollowupSettled?.();
    followupReplyOptions?.turnAdoptionLifecycle?.onSettled?.();
    await vi.waitFor(() => expect(draftStream.stop).toHaveBeenCalledOnce());

    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    expect(stoppedBeforeFollowupCallbacks).toBe(false);
    expect(toolUpdateAfterStop).toBe(false);
    expect(mockState.createMattermostPost).toHaveBeenCalledOnce();
    expect(mockState.createMattermostPost).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        rootId: "thread-root-queued",
        message: expect.stringContaining("Task progress · In progress"),
      }),
    );
    expect(String(draftStream.update.mock.calls.at(-1)?.[0])).toContain("Read");
    expect(mockState.updateMattermostPost.mock.calls.at(-1)?.[2].message).toContain(
      "Task progress · Incomplete",
    );
    expect(draftStream.stop).toHaveBeenCalledOnce();
  });

  it("heartbeats deferred ingress while core steer admission remains pending", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    let resolveRunStarted = () => {};
    const runStarted = new Promise<void>((resolve) => {
      resolveRunStarted = resolve;
    });
    let resolveRun = () => {};
    const runGate = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    const runtimeCore = createRuntimeCore(testConfig);
    runtimeCore.channel.inbound.run.mockImplementation(async (params) => {
      const input = params.adapter.ingest(params.raw);
      const turn = params.adapter.resolveTurn(
        input,
        { kind: "message", canStartAgentTurn: true },
        {},
      );
      const lifecycle = turn.replyOptions?.turnAdoptionLifecycle as
        | {
            onAdopted?: () => void | Promise<void>;
            onDeferred?: () => void;
          }
        | undefined;
      lifecycle?.onDeferred?.();
      resolveRunStarted();
      await runGate;
      await lifecycle?.onAdopted?.();
      return {
        admission: { kind: "dispatch" as const },
        dispatched: true,
        ctxPayload: turn.ctxPayload,
        routeSessionKey: turn.route.sessionKey,
        dispatchResult: {
          queuedFinal: false,
          counts: {},
          deferredToActiveRun: "steer" as const,
        },
      };
    });
    mockState.runtimeCore = runtimeCore;

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    vi.useFakeTimers();
    try {
      const inbound = emitMattermostChannelPost(socket, {
        id: "post-pending-steer-admission",
        message: "continue while the active run is busy",
      });
      await runStarted;

      await vi.advanceTimersByTimeAsync(60_001);
      expect(mockState.ingressOnDeferredHeartbeat).toHaveBeenCalled();

      resolveRun();
      await inbound;
      mockState.ingressOnDeferredHeartbeat.mockClear();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(mockState.ingressOnDeferredHeartbeat).not.toHaveBeenCalled();
      abortController.abort();
      socket.emitClose(1000);
      await monitor;
    } finally {
      resolveRun();
      abortController.abort();
      socket.emitClose(1000);
      vi.useRealTimers();
    }
  });

  // These are already-formatted core payloads; mode/template resolution is core-owned.
  it.each([
    { layout: "off", text: "Direct answer" },
    { layout: "model-only", text: "Direct answer\nModel: native-model" },
    { layout: "full", text: "Direct answer\nUsage: 50 in / 100 out · est $0.0010" },
  ].flatMap((entry) => [false, true].map((media) => ({ ...entry, media }))))(
    "preserves the core $layout final through retry and acknowledgement (media=$media)",
    async ({ text, media }) => {
      const socket = new FakeWebSocket();
      const abortController = new AbortController();
      mockState.abortController = abortController;
      const mediaUrls = ["https://example.com/one.png", "https://example.com/two.png"];
      const payload: ReplyPayload = {
        text,
        replyToId: "reply-root",
        ...(media ? { mediaUrls } : {}),
      };
      const originalPayload = structuredClone(payload);
      mockState.sendMessageMattermost
        .mockRejectedValueOnce(new Error("temporary send failure"))
        .mockResolvedValue({
          messageId: "native-final-post",
          channelId: "chan-1",
          receipt: createMessageReceiptFromOutboundResults({
            results: [{ messageId: "native-final-post", channelId: "chan-1" }],
            kind: media ? "media" : "text",
          }),
          content: text,
        });
      mockState.dispatchInboundMessage.mockImplementation(async ({ replyOptions }) => {
        replyOptions.onModelSelected({ provider: "provider", model: "different-selection", thinkLevel: undefined });
        replyOptions.onPreparedAgentRunStart({ runId: "final-run", transcriptStart: null });
        const delivery = mockState.deliveryPlanObserver.mock.calls.at(-1)![0];
        await expect(delivery.deliver(payload, { kind: "final" })).rejects.toThrow("temporary send failure");
        const result = await delivery.deliver(payload, { kind: "final" });
        expect(result.visibleReplySent).toBe(true);
        expect(result.content).toBe(text);
        expect(delivery.onDelivered).toBeUndefined();
        await delivery.onDelivered?.(payload, { kind: "final" }, result);
        await delivery.onDelivered?.(payload, { kind: "final" }, result);
        expect(payload).toEqual(originalPayload);
        return withAgentRunTerminalOutcome({ counts: { final: 1 } }, "completed");
      });

      const monitor = monitorMattermostProvider({
        config: testConfig,
        runtime: testRuntime(),
        abortSignal: abortController.signal,
        webSocketFactory: () => socket,
      });
      await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
      socket.emitOpen();
      await emitMattermostChannelPost(socket, { id: "native-final", message: "answer directly" });
      abortController.abort();
      socket.emitClose(1000);
      await monitor;

      expect(mockState.createMattermostPost).not.toHaveBeenCalled();
      expect(mockState.updateMattermostPost).not.toHaveBeenCalled();
      expect(mockState.sendMessageMattermost).toHaveBeenCalledTimes(2);
      for (const call of mockState.sendMessageMattermost.mock.calls) {
        expect(call[0]).toBe("channel:chan-1");
        expect(call[1]).toBe(text);
        expect(call[2]).toMatchObject({ replyToId: "reply-root" });
        if (media) expect(call[2].mediaUrls).toEqual(mediaUrls);
        else expect(call[2].mediaUrls).toBeUndefined();
      }
    },
  );

  it("keeps final delivery successful when durable card creation fails", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    mockState.createMattermostPost.mockRejectedValue(new Error("card API unavailable"));
    mockState.sendMessageMattermost.mockResolvedValue({
      messageId: "final-after-card-error",
      channelId: "chan-1",
      receipt: createMessageReceiptFromOutboundResults({
        results: [{ messageId: "final-after-card-error", channelId: "chan-1" }],
        kind: "text",
      }),
      content: "Final survives",
    });
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      await params.replyOptions?.onPlanUpdate?.({
        steps: [{ step: "Attempt work", status: "in_progress" }],
      });
      const delivery = mockState.deliveryPlanObserver.mock.calls.at(-1)?.[0] as {
        deliver: (payload: ReplyPayload, info: { kind: "final" }) => Promise<unknown>;
      };
      await delivery.deliver({ text: "Final survives" }, { kind: "final" });
      return withAgentRunTerminalOutcome({ counts: { final: 1 } }, "completed");
    });

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    await emitMattermostChannelPost(socket, {
      id: "post-card-create-failure",
      message: "do this even if status fails",
    });
    await vi.waitFor(() => expect(mockState.createMattermostPost).toHaveBeenCalledOnce());
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    expect(mockState.sendMessageMattermost).toHaveBeenCalledWith(
      "channel:chan-1",
      "Final survives",
      expect.any(Object),
    );
    expect(mockState.createMattermostPost).toHaveBeenCalledOnce();
    expect(mockState.updateMattermostPost).not.toHaveBeenCalled();
  });

  it("routes a direct-message task card to the resolved DM channel", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const directConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "allowlist",
          groupPolicy: "open",
          allowFrom: ["user-1"],
        },
      },
    };
    mockState.runtimeCore = createRuntimeCore(directConfig);
    mockState.resolveChannelInfo.mockResolvedValue({
      id: "dm-1",
      name: "",
      display_name: "",
      type: "D",
    });
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      await params.replyOptions?.onPlanUpdate?.({
        steps: [{ step: "Handle DM task", status: "in_progress" }],
      });
    });

    const monitor = monitorMattermostProvider({
      config: directConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "dm-1",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-dm-plan",
          channel_id: "dm-1",
          user_id: "user-1",
          message: "do a task",
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: { channel_id: "dm-1", user_id: "user-1" },
    });
    await vi.waitFor(() => expect(mockState.createMattermostPost).toHaveBeenCalledOnce());
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    expect(mockState.createMattermostPost).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ channelId: "dm-1", rootId: undefined }),
    );
  });

  it("does not drop inline command-looking group text from non-command-authorized senders", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const inlineCommandConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "open",
        },
      },
    };
    const isControlCommandMessage = vi.fn(() => false);
    const shouldComputeCommandAuthorized = vi.fn(() => true);
    mockState.runtimeCore = createRuntimeCore(inlineCommandConfig, undefined, {
      isControlCommandMessage,
      shouldComputeCommandAuthorized,
      shouldHandleTextCommands: () => true,
    });

    const monitor = monitorMattermostProvider({
      config: inlineCommandConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "chan-1",
        channel_name: "town-square",
        channel_display_name: "Town Square",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-inline-command",
          channel_id: "chan-1",
          user_id: "user-1",
          message: "hello /status",
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: {
        channel_id: "chan-1",
        user_id: "user-1",
      },
    });
    socket.emitClose(1000);
    await monitor;

    expect(isControlCommandMessage).toHaveBeenCalledWith("hello /status", inlineCommandConfig);
    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(ctx?.BodyForAgent).toBe("hello /status");
    expect(ctx?.CommandAuthorized).toBe(false);
    // Inline non-control text must not be tagged as an explicit text-slash command turn —
    // only authorized control commands take the source-reply suppression bypass.
    expect(ctx?.CommandSource).toBeUndefined();
  });

  it("routes a mention-prefixed text command without treating it as debounced prose", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const mentionConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "oncall",
          dmPolicy: "open",
          groupPolicy: "open",
          groupAllowFrom: ["user-1"],
        },
      },
    };
    const debounceDecisions: boolean[] = [];
    const createDebouncer = vi.fn((params: {
      shouldDebounce: (entry: unknown) => boolean;
      onFlush: (
        entries: unknown[],
        createFlush: typeof createTestInboundDebounceFlush,
      ) => { completion: Promise<void> };
    }) => ({
      enqueue: async (entry: unknown) => {
        debounceDecisions.push(params.shouldDebounce(entry));
        await params.onFlush([entry], createTestInboundDebounceFlush).completion;
      },
      flushKey: async () => {},
      cancelKey: () => false,
      drain: async () => {},
    })) as unknown as typeof createInboundDebouncer;
    const isControlCommandMessage = vi.fn((text?: string) => text?.trim() === "/reset");
    mockState.runtimeCore = createRuntimeCore(mentionConfig, undefined, {
      createInboundDebouncer: createDebouncer,
      isControlCommandMessage,
      shouldComputeCommandAuthorized: () => true,
      shouldHandleTextCommands: () => true,
    });

    const monitor = monitorMattermostProvider({
      config: mentionConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    await emitMattermostChannelPost(socket, {
      id: "post-mention-command",
      message: "@openclaw /reset",
    });
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    expect(debounceDecisions).toEqual([false]);
    expect(isControlCommandMessage).toHaveBeenCalledWith("/reset", mentionConfig);
    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(ctx?.BodyForAgent).toBe("/reset");
    expect(ctx?.CommandBody).toBe("/reset");
    expect(ctx?.CommandAuthorized).toBe(true);
    expect(ctx?.CommandSource).toBe("text");
  });

  // Regression for issue #86664: typed `/reset` (and `/new`) on a Mattermost DM under
  // message_tool_only source delivery (e.g. Codex harness default) silently dropped the
  // acknowledgement because the inbound context was not tagged as an explicit text-slash
  // command turn. The explicit-command exception in source-reply-delivery-mode.ts only
  // fires when CommandSource is "text" (or "native") AND CommandAuthorized is true. Mirrors
  // the iMessage fix from #82642.
  it("tags authorized typed text-slash control commands with CommandSource: text", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const directConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "allowlist",
          groupPolicy: "open",
          allowFrom: ["user-1"],
        },
      },
    };
    const isControlCommandMessage = vi.fn((text?: string) =>
      ["/reset", "/new"].includes(text?.trim() ?? ""),
    );
    const shouldComputeCommandAuthorized = vi.fn(() => true);
    mockState.runtimeCore = createRuntimeCore(directConfig, undefined, {
      isControlCommandMessage,
      shouldComputeCommandAuthorized,
      shouldHandleTextCommands: () => true,
    });
    mockState.resolveChannelInfo.mockResolvedValue({
      id: "dm-1",
      name: "",
      display_name: "",
      team_id: "team-1",
      type: "D",
    });

    const monitor = monitorMattermostProvider({
      config: directConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "dm-1",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-reset",
          channel_id: "dm-1",
          user_id: "user-1",
          message: " /reset",
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: {
        channel_id: "dm-1",
        user_id: "user-1",
      },
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(ctx?.BodyForAgent).toBe("/reset");
    expect(ctx?.CommandBody).toBe("/reset");
    expect(ctx?.CommandAuthorized).toBe(true);
    expect(ctx?.CommandSource).toBe("text");
  });

  it("uses websocket channel type when REST channel lookup fails", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const runtimeCore = createRuntimeCore(testConfig);
    mockState.runtimeCore = runtimeCore;
    mockState.resolveChannelInfo.mockResolvedValue(null);

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "chan-1",
        channel_name: "town-square",
        channel_display_name: "Town Square",
        channel_type: "O",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-ws-kind",
          channel_id: "chan-1",
          user_id: "user-1",
          message: "hello with websocket kind",
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: {
        channel_id: "chan-1",
        user_id: "user-1",
      },
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(ctx?.BodyForAgent).toBe("hello with websocket kind");
    expect(ctx?.ChatType).toBe("channel");
    expect(ctx?.ConversationLabel).toBe("Town Square id:chan-1");
    expect(runtimeCore.channel.session.recordInboundSession).toHaveBeenCalledTimes(1);
  });

  it("drops posts when neither REST nor websocket channel type can be resolved", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const channelTypeConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "allowlist",
          groupPolicy: "open",
          allowFrom: ["trusted-user"],
        },
      },
    };
    const runtimeCore = createRuntimeCore(channelTypeConfig);
    mockState.runtimeCore = runtimeCore;
    mockState.resolveChannelInfo.mockResolvedValue(null);

    const monitor = monitorMattermostProvider({
      config: channelTypeConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "dm-1",
        sender_name: "mallory",
        post: JSON.stringify({
          id: "post-missing-kind",
          channel_id: "dm-1",
          user_id: "new-user",
          message: "hello",
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: {
        channel_id: "dm-1",
        user_id: "new-user",
      },
    });
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    expect(mockState.dispatchInboundMessage).not.toHaveBeenCalled();
    expect(runtimeCore.channel.session.recordInboundSession).not.toHaveBeenCalled();
  });

  it("does not debounce denied senders or system posts into an allowed turn", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const config: OpenClawConfig = {
      channels: {
        defaults: { contextVisibility: "allowlist" },
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "allowlist",
          groupAllowFrom: ["allowed-user"],
        },
      },
    };
    mockState.runtimeCore = createRuntimeCore(config, undefined, {
      inboundDebounceMs: 10,
      createInboundDebouncer,
    });

    const monitor = monitorMattermostProvider({
      config,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await emitMattermostChannelPost(socket, {
      id: "post-denied",
      message: "denied text",
      senderId: "denied-user",
      senderName: "mallory",
    });
    await emitMattermostChannelPost(socket, {
      id: "post-system",
      message: "system text",
      senderId: "allowed-user",
      senderName: "alice",
      type: "system_join_channel",
    });
    await emitMattermostChannelPost(socket, {
      id: "post-allowed",
      message: "allowed text",
      senderId: "allowed-user",
      senderName: "alice",
    });

    await vi.waitFor(() => {
      expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    });
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(ctx?.SenderId).toBe("allowed-user");
    expect(ctx?.BodyForAgent).toBe("allowed text");
    expect(ctx?.Body).not.toContain("denied text");
    expect(ctx?.Body).not.toContain("system text");
  });

  it("flushes unmentioned group text before /stop and leaves plain stop words as chat", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const mentionConfig: OpenClawConfig = {
      messages: { inbound: { debounceMs: 60_000 } },
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "oncall",
          dmPolicy: "open",
          groupPolicy: "open",
          groupAllowFrom: ["user-1"],
        },
      },
    };
    const runtimeCore = createRuntimeCore(mentionConfig, undefined, {
      inboundDebounceMs: 60_000,
      createInboundDebouncer,
      isControlCommandMessage: (text) => hasControlCommand(text, mentionConfig),
      shouldComputeCommandAuthorized: (text) => shouldComputeCommandAuthorized(text, mentionConfig),
      shouldHandleTextCommands: () => true,
      textHasControlCommand: () => false,
    });
    mockState.runtimeCore = runtimeCore;

    const monitor = monitorMattermostProvider({
      config: mentionConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "chan-1",
        channel_name: "town-square",
        channel_display_name: "Town Square",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-pending",
          channel_id: "chan-1",
          user_id: "user-1",
          message: "pending text",
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: {
        channel_id: "chan-1",
        user_id: "user-1",
      },
    });
    expect(mockState.dispatchInboundMessage).not.toHaveBeenCalled();

    for (const word of ["abort", "stop"]) {
      await emitMattermostChannelPost(socket, { id: `post-plain-${word}`, message: word });
      expect(mockState.dispatchInboundMessage).not.toHaveBeenCalled();
    }

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "chan-1",
        channel_name: "town-square",
        channel_display_name: "Town Square",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-abort",
          channel_id: "chan-1",
          user_id: "user-1",
          message: "/stop",
          create_at: 1_714_000_000_300,
        }),
      },
      broadcast: {
        channel_id: "chan-1",
        user_id: "user-1",
      },
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    const ctx = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].ctx;
    expect(ctx?.BodyForAgent).toBe("/stop");
    expect(ctx?.CommandAuthorized).toBe(true);
  });

  it.each([true, false])("pins main DM route only for a native ID (%s)", async (useNativeId) => {
    const ownerUserId = "u".repeat(26);
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const directConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "allowlist",
          groupPolicy: "open",
          allowFrom: [useNativeId ? ownerUserId : "@alice"],
          dangerouslyAllowNameMatching: !useNativeId,
        },
      },
    };
    const runtimeCore = createRuntimeCore(directConfig);
    mockState.runtimeCore = runtimeCore;
    mockState.resolveChannelInfo.mockResolvedValue({
      id: "dm-1",
      name: "",
      display_name: "",
      team_id: "team-1",
      type: "D",
    });
    const monitor = monitorMattermostProvider({
      config: directConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "dm-1",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-dm-1",
          channel_id: "dm-1",
          user_id: ownerUserId,
          message: "direct hello",
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: {
        channel_id: "dm-1",
        user_id: ownerUserId,
      },
    });
    socket.emitClose(1000);
    await monitor;

    expect(runtimeCore.channel.session.recordInboundSession).toHaveBeenCalledTimes(1);
    const [recordCall] = runtimeCore.channel.session.recordInboundSession.mock.calls.at(0) ?? [];
    expect(recordCall?.storePath).toBe("/tmp/openclaw-test-sessions.json");
    expect(recordCall?.sessionKey).toBe("mattermost:default:channel:chan-1");
    const updateLastRoute = recordCall?.updateLastRoute;
    expect(updateLastRoute?.sessionKey).toBe("mattermost:default:channel:chan-1");
    expect(updateLastRoute?.channel).toBe("mattermost");
    expect(updateLastRoute?.to).toBe(`user:${ownerUserId}`);
    expect(updateLastRoute?.accountId).toBe("default");
    expect(updateLastRoute?.mainDmOwnerPin).toEqual(
      useNativeId
        ? {
            ownerRecipient: ownerUserId,
            senderRecipient: ownerUserId,
            onSkip: expect.any(Function),
          }
        : undefined,
    );
    expect(recordCall?.createIfMissing).toBeUndefined();
    expect(recordCall?.groupResolution).toBeUndefined();
    expect(recordCall?.onRecordError).toBeInstanceOf(Function);
  });

  it("keeps per-channel direct-message route updates on the isolated session", async () => {
    const ownerUserId = "u".repeat(26);
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    const directConfig: OpenClawConfig = {
      session: { dmScope: "per-channel-peer" },
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "allowlist",
          groupPolicy: "open",
          allowFrom: [ownerUserId],
        },
      },
    };
    const runtimeCore = createRuntimeCore(directConfig, {
      lastRoutePolicy: "session",
      mainSessionKey: "agent:main:main",
      sessionKey: `agent:main:mattermost:direct:${ownerUserId}`,
    });
    mockState.runtimeCore = runtimeCore;
    mockState.resolveChannelInfo.mockResolvedValue({
      id: "dm-1",
      name: "",
      display_name: "",
      team_id: "team-1",
      type: "D",
    });
    const { monitorMattermostProvider: monitorMattermostProviderLocal } =
      await import("./monitor.js");

    const monitor = monitorMattermostProviderLocal({
      config: directConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await socket.emitMessage({
      event: "posted",
      data: {
        channel_id: "dm-1",
        sender_name: "alice",
        post: JSON.stringify({
          id: "post-dm-2",
          channel_id: "dm-1",
          user_id: ownerUserId,
          message: "isolated direct hello",
          create_at: 1_714_000_000_000,
        }),
      },
      broadcast: {
        channel_id: "dm-1",
        user_id: ownerUserId,
      },
    });
    socket.emitClose(1000);
    await monitor;

    expect(runtimeCore.channel.session.recordInboundSession).toHaveBeenCalledTimes(1);
    const [recordCall] = runtimeCore.channel.session.recordInboundSession.mock.calls.at(0) ?? [];
    expect(recordCall?.sessionKey).toBe(`agent:main:mattermost:direct:${ownerUserId}`);
    const updateLastRoute = recordCall?.updateLastRoute;
    expect(updateLastRoute?.sessionKey).toBe(`agent:main:mattermost:direct:${ownerUserId}`);
    expect(updateLastRoute?.sessionKey).not.toBe("agent:main:main");
    expect(updateLastRoute?.channel).toBe("mattermost");
    expect(updateLastRoute?.to).toBe(`user:${ownerUserId}`);
    expect(updateLastRoute?.accountId).toBe("default");
    expect(updateLastRoute?.mainDmOwnerPin).toBeUndefined();
  });

  it("keeps core block streaming enabled when preview streaming is off", async () => {
    const offConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "open",
          streaming: { mode: "off", block: { enabled: true } },
        },
      },
    };
    mockState.runtimeCore = createRuntimeCore(offConfig);
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;

    const monitor = monitorMattermostProvider({
      config: offConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await emitMattermostChannelPost(socket, {
      id: "post-streaming-off",
      message: "stream this in blocks",
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    expect(mockState.createMattermostDraftStream).not.toHaveBeenCalled();
    const replyOptions = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].replyOptions;
    expect(replyOptions?.disableBlockStreaming).toBe(false);
    expect(replyOptions?.preserveProgressCallbackStartOrder).toBeUndefined();
  });

  it.each([
    { mode: "partial", status: true }, { mode: "block", status: true },
    { mode: "partial", status: false }, { mode: "block", status: false },
  ] as const)(
    "accumulates ACP chunks and replaces snapshots in $mode mode (status: $status)", async ({ mode, status }) => {
    const cfg: OpenClawConfig = { ...testConfig, channels: { mattermost: {
      ...testConfig.channels?.mattermost, streaming: { mode },
    } } };
    const posts = new Map<string, MattermostPost>();
    const calls: string[] = [];
    let completed = false;
    const chunkResults: unknown[] = [];
    let streamedAnswer: string | null | undefined;
    let finalResult: unknown;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path.startsWith("/channels/")) return { order: [], posts: {} };
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (path.split("?")[0] === "/posts") {
        const post = { ...body, id: `post-${posts.size + 1}`, user_id: "bot-user" };
        posts.set(post.id, post);
        return post;
      }
      const id = path.split("/")[2];
      if (init?.method === "DELETE") { posts.delete(id); return; }
      const post = posts.get(id);
      if (!post) throw new Error("Unknown test post");
      if (init?.method === "PUT") Object.assign(post, body);
      return { ...post };
    });
    mockState.createMattermostClient.mockReturnValue({
      baseUrl: "https://mattermost.example.com", apiBaseUrl: "https://mattermost.example.com/api/v4",
      token: "test-token", request, fetchImpl: vi.fn(),
    });
    const actualClient = await vi.importActual<typeof import("./client.js")>("./client.js");
    mockState.createMattermostPost.mockImplementation(actualClient.createMattermostPost);
    mockState.fetchMattermostPost.mockImplementation(actualClient.fetchMattermostPost);
    mockState.updateMattermostPostMessageWithReadback.mockImplementation(actualClient.updateMattermostPostMessageWithReadback);
    const actualDraft = await vi.importActual<typeof import("./draft-stream.js")>("./draft-stream.js");
    mockState.createMattermostDraftStream.mockImplementationOnce(actualDraft.createMattermostDraftStream);
    mockState.sendMessageMattermost.mockImplementation(async (_to, text) => {
      const post = await request("/posts", { method: "POST", body: JSON.stringify({
        channel_id: "chan-1", message: text,
      }) });
      return {
        messageId: post!.id, channelId: "chan-1", content: text,
        receipt: createMessageReceiptFromOutboundResults({
          results: [{ channel: "mattermost", channelId: "chan-1", messageId: post!.id }],
          kind: "text",
        }),
      };
    });
    mockState.runtimeCore = createRuntimeCore(cfg);
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      const delivery = mockState.deliveryPlanObserver.mock.calls.at(-1)?.[0];
      for (const text of ["First. ", "Second. ", "First. "]) {
        const result = await delivery.deliver({ text, textMode: "delta" }, { kind: "block" });
        chunkResults.push(result);
      }
      streamedAnswer = posts.get("post-1")?.message;
      await params.replyOptions?.onPartialReply?.({ text: "Corrected shorter answer." });
      finalResult = await delivery.deliver(status
        ? { text: "Session ids resolved.", isStatusNotice: true }
        : { text: "The authoritative final." }, { kind: "final" });
      completed = true;
      return { counts: { block: 3, final: 1 } };
    });
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const monitor = monitorMattermostProvider({
      config: cfg, runtime: testRuntime(), abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    try {
      await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
      socket.emitOpen();
      await emitMattermostChannelPost(socket, { id: "acp-chunks", message: "answer in chunks" });
      await vi.waitFor(() => expect(completed).toBe(true));
      expect(chunkResults).toHaveLength(3);
      for (const result of chunkResults) {
        expect(result).toMatchObject({ visibleReplySent: true, messageIds: ["post-1"] });
      }
      expect(streamedAnswer).toBe("First. Second. First.");
      expect([...posts.values()].map((post) => post.message)).toEqual(status
        ? ["Corrected shorter answer.", "Session ids resolved."]
        : ["The authoritative final."]);
      expect(finalResult).toMatchObject({ messageIds: [status ? "post-2" : "post-1"] });
      expect(calls.filter((call) => call === "POST /posts")).toHaveLength(status ? 2 : 1);
      expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
    } finally {
      abortController.abort();
      socket.emitClose(1000);
      await monitor;
    }
  });

  it("preserves provider previews for observer-only hooks", async () => {
    mockState.getGlobalHookRunner.mockReturnValue({
      hasHooks: vi.fn((hookName: string) => hookName === "message_sent"),
    });
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await emitMattermostChannelPost(socket, {
      id: "post-observer-hook-preview",
      message: "show a preview",
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.createMattermostDraftStream).toHaveBeenCalledTimes(1);
    const replyOptions = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].replyOptions;
    expect(replyOptions?.disableBlockStreaming).toBe(true);
    expect(replyOptions?.preserveProgressCallbackStartOrder).toBe(true);
  });

  it.each([
    { label: "reply_payload_sending", hooks: ["reply_payload_sending"] },
    { label: "message_sending", hooks: ["message_sending"] },
    {
      label: "both modifying hooks",
      hooks: ["reply_payload_sending", "message_sending"],
    },
  ])("suppresses provider previews when $label is registered", async ({ hooks }) => {
    const registeredHooks = new Set(hooks);
    mockState.getGlobalHookRunner.mockReturnValue({
      hasHooks: vi.fn((hookName: string) => registeredHooks.has(hookName)),
    });
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;

    const monitor = monitorMattermostProvider({
      config: testConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await emitMattermostChannelPost(socket, {
      id: `post-${hooks.join("-")}-preview`,
      message: "do not expose this preview",
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.createMattermostDraftStream).not.toHaveBeenCalled();
    const replyOptions = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].replyOptions;
    expect(replyOptions?.disableBlockStreaming).toBeUndefined();
    expect(replyOptions?.preserveProgressCallbackStartOrder).toBeUndefined();
    // Durable task cards still need structured plan callbacks even when provider
    // text previews are disabled by outbound-mutating hooks.
    expect(replyOptions?.allowProgressCallbacksWhenSourceDeliverySuppressed).toBe(true);
    expect(replyOptions?.onObservedReplyDelivery).toBeUndefined();
  });

  it("preserves text-tool-text boundaries while grouping interleaved tool updates", async () => {
    const blockConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "open",
          streaming: {
            mode: "block",
            preview: { toolProgress: true },
            progress: { commandText: "raw" },
          },
        },
      },
    };
    const chunkMarkdownTextWithMode = vi.fn((text: string) => [text]);
    const runtimeCore = createRuntimeCore(blockConfig, undefined, {
      chunkMarkdownTextWithMode,
      chunkMode: "newline",
      textChunkLimit: 1234,
    });
    mockState.runtimeCore = runtimeCore;
    const draftUpdate = vi.fn();
    const forceNewMessage = vi.fn(async () => {});
    let releaseToolBoundary: (() => void) | undefined;
    let releaseAssistantBoundary: (() => void) | undefined;
    let releaseFinalBoundary: (() => void) | undefined;
    let assistantBoundarySettled = false;
    const toolBoundaryPending = new Promise<void>((resolve) => {
      releaseToolBoundary = resolve;
    });
    const assistantBoundaryPending = new Promise<void>((resolve) => {
      releaseAssistantBoundary = resolve;
    });
    const finalBoundaryPending = new Promise<void>((resolve) => {
      releaseFinalBoundary = resolve;
    });
    forceNewMessage.mockImplementation(async () => {
      const callNumber = forceNewMessage.mock.calls.length;
      if (callNumber === 1) {
        await toolBoundaryPending;
        return;
      }
      if (callNumber === 2) {
        await assistantBoundaryPending;
        assistantBoundarySettled = true;
        return;
      }
      if (callNumber === 5) {
        await finalBoundaryPending;
      }
    });
    mockState.createMattermostDraftStream.mockReturnValue({
      update: draftUpdate,
      updateAssistantText: draftUpdate,
      forceNewMessage,
      flush: vi.fn(async () => {}),
      postId: vi.fn(() => undefined),
      clear: vi.fn(async () => {}),
      discardPending: vi.fn(async () => {}),
      seal: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      settleBoundaries: vi.fn(async () => {}),
      promoteFinalParts: vi.fn(async () => {}),
      resolveFinalText: (text: string) => ({ kind: "full" as const, text, publishedParts: [] }),
    });

    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    let sameToolUpdateBoundaryCount = -1;
    let hiddenReasoningBoundaryCount = -1;
    let consecutiveToolBoundaryCount = -1;
    let reasoningStartBoundaryCount = -1;
    let secondReasoningBoundaryCount = -1;
    let reasoningTextBoundaryCount = -1;
    let toolBeforeFinalBoundaryCount = -1;
    let finalOnlyBoundaryCount = -1;
    let interleavedToolDraft = "";
    let reasoningDraft = "";
    let finalToolDraft = "";
    let secondPartialArrivedBeforeBoundarySettled = false;
    let finalDeliveryWaitedForBoundary = false;
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      await params.replyOptions?.onAssistantMessageStart?.();
      params.replyOptions?.onPartialReply?.({ text: "A much longer first block" });
      const firstToolStart = params.replyOptions?.onItemEvent?.(
        projectAgentToolActivity({
          toolCallId: "bash-1",
          name: "bash",
          phase: "start",
          args: { command: "ls" },
        }),
      );
      void params.replyOptions?.onToolStart?.({
        toolCallId: "bash-1",
        name: "bash",
        phase: "start",
        detailMode: "raw",
        args: { command: "ls" },
      });
      const secondToolStart = params.replyOptions?.onItemEvent?.(
        projectAgentToolActivity({
          toolCallId: "bash-2",
          name: "bash",
          phase: "start",
          args: { command: "pwd" },
        }),
      );
      void params.replyOptions?.onToolStart?.({
        toolCallId: "bash-2",
        name: "bash",
        phase: "start",
        detailMode: "raw",
        args: { command: "pwd" },
      });
      const firstToolUpdate = params.replyOptions?.onItemEvent?.(
        projectAgentToolActivity({
          toolCallId: "bash-1",
          name: "bash",
          phase: "update",
          args: { command: "ls -alh" },
        }),
      );
      void params.replyOptions?.onToolStart?.({
        toolCallId: "bash-1",
        name: "bash",
        phase: "update",
        detailMode: "raw",
        args: { command: "ls -alh" },
      });
      sameToolUpdateBoundaryCount = forceNewMessage.mock.calls.length;
      params.replyOptions?.onAssistantMessageStart?.();
      await params.replyOptions?.onReasoningEnd?.();
      hiddenReasoningBoundaryCount = forceNewMessage.mock.calls.length;
      const consecutiveToolStart = params.replyOptions?.onItemEvent?.(
        projectAgentToolActivity({
          toolCallId: "bash-3",
          name: "bash",
          phase: "start",
          args: { command: "whoami" },
        }),
      );
      void params.replyOptions?.onToolStart?.({
        toolCallId: "bash-3",
        name: "bash",
        phase: "start",
        detailMode: "raw",
        args: { command: "whoami" },
      });
      consecutiveToolBoundaryCount = forceNewMessage.mock.calls.length;
      interleavedToolDraft = String(draftUpdate.mock.calls.at(-1)?.[0] ?? "");

      params.replyOptions?.onAssistantMessageStart?.();
      const assistantBoundary = params.replyOptions?.onPartialReply?.({ text: "Done." });
      secondPartialArrivedBeforeBoundarySettled =
        !assistantBoundarySettled && draftUpdate.mock.calls.at(-1)?.[0] === "Done.";
      releaseToolBoundary?.();
      releaseAssistantBoundary?.();
      await Promise.all([
        firstToolStart,
        secondToolStart,
        firstToolUpdate,
        consecutiveToolStart,
        assistantBoundary,
      ]);
      params.replyOptions?.onAssistantMessageStart?.();
      await params.replyOptions?.onReasoningStream?.({ text: "Private chain of thought" });
      reasoningStartBoundaryCount = forceNewMessage.mock.calls.length;
      reasoningDraft = String(draftUpdate.mock.calls.at(-1)?.[0] ?? "");
      await params.replyOptions?.onReasoningEnd?.();
      params.replyOptions?.onAssistantMessageStart?.();
      await params.replyOptions?.onReasoningStream?.({ text: "Second reasoning item" });
      secondReasoningBoundaryCount = forceNewMessage.mock.calls.length;
      params.replyOptions?.onAssistantMessageStart?.();
      await params.replyOptions?.onPartialReply?.({ text: "Answer after reasoning" });
      reasoningTextBoundaryCount = forceNewMessage.mock.calls.length;
      params.replyOptions?.onAssistantMessageStart?.();
      await params.replyOptions?.onItemEvent?.(
        projectAgentToolActivity({
          toolCallId: "bash-final",
          name: "bash",
          phase: "start",
          args: { command: "date" },
        }),
      );
      await params.replyOptions?.onToolStart?.({
        toolCallId: "bash-final",
        name: "bash",
        phase: "start",
        detailMode: "raw",
        args: { command: "date" },
      });
      toolBeforeFinalBoundaryCount = forceNewMessage.mock.calls.length;
      finalToolDraft = String(draftUpdate.mock.calls.at(-1)?.[0] ?? "");
      const dispatcherOptions =
        mockState.createReplyDispatcherWithTyping.mock.results.at(-1)?.value?.options;
      const finalDelivery = dispatcherOptions?.deliver(
        { text: "Final without a partial" },
        { kind: "final" },
      );
      finalOnlyBoundaryCount = forceNewMessage.mock.calls.length;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      finalDeliveryWaitedForBoundary = mockState.sendMessageMattermost.mock.calls.length === 0;
      releaseFinalBoundary?.();
      await finalDelivery;
      abortController.abort();
    });

    const monitor = monitorMattermostProvider({
      config: blockConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await emitMattermostChannelPost(socket, {
      id: "post-tool-progress",
      message: "run a tool",
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    const draftStreamOptions = mockState.createMattermostDraftStream.mock.calls.at(0)?.[0] as
      | { chunkText?: (text: string) => string[] }
      | undefined;
    chunkMarkdownTextWithMode.mockClear();
    expect(draftStreamOptions?.chunkText?.("first\n\nsecond")).toEqual(["first\n\nsecond"]);
    expect(chunkMarkdownTextWithMode).toHaveBeenCalledWith("first\n\nsecond", 1234, "newline");
    const replyOptions = mockState.dispatchInboundMessage.mock.calls.at(0)?.[0].replyOptions;
    expect(replyOptions?.disableBlockStreaming).toBe(true);
    expect(replyOptions?.preserveProgressCallbackStartOrder).toBe(true);
    expect(sameToolUpdateBoundaryCount).toBe(1);
    expect(hiddenReasoningBoundaryCount).toBe(1);
    expect(consecutiveToolBoundaryCount).toBe(1);
    expect(reasoningStartBoundaryCount).toBe(3);
    expect(secondReasoningBoundaryCount).toBe(3);
    expect(reasoningTextBoundaryCount).toBe(3);
    expect(toolBeforeFinalBoundaryCount).toBe(4);
    expect(interleavedToolDraft).toContain("pwd");
    expect(interleavedToolDraft).toContain("ls -alh");
    expect(interleavedToolDraft).toContain("whoami");
    expect(reasoningDraft).toBe("Thinking…");
    expect(finalToolDraft).toContain("date");
    expect(finalOnlyBoundaryCount).toBe(5);
    expect(forceNewMessage).toHaveBeenCalledTimes(5);
    expect(finalDeliveryWaitedForBoundary).toBe(true);
    expect(mockState.sendMessageMattermost).toHaveBeenCalledWith(
      "channel:chan-1",
      "Final without a partial",
      expect.objectContaining({ accountId: "default" }),
    );
    expect(secondPartialArrivedBeforeBoundarySettled).toBe(true);
    expect(draftUpdate).toHaveBeenNthCalledWith(1, "A much longer first block");
    expect(draftUpdate).toHaveBeenCalledWith("Done.");
    expect(draftUpdate).toHaveBeenCalledWith("Answer after reasoning");
  });

  it("finalizes only the current block when the terminal reply is cumulative", async () => {
    const blockConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "open",
          streaming: { mode: "block" },
          responsePrefix: "[bot]",
        },
      },
    };
    const runtimeCore = createRuntimeCore(blockConfig);
    mockState.runtimeCore = runtimeCore;
    mockState.updateMattermostPostMessageWithReadback.mockRejectedValueOnce(
      new Error("edit failed"),
    );
    const forceNewMessage = vi.fn(async () => {});
    const updateAssistantText = vi.fn();
    const resolveFinalText = vi.fn((text: string) =>
      text === "[bot] First block\n\nSecond block"
        ? { kind: "remaining" as const, text: "Second block", publishedParts: [] }
        : { kind: "full" as const, text, publishedParts: [] },
    );
    mockState.createMattermostDraftStream.mockReturnValue({
      update: vi.fn(),
      updateAssistantText,
      forceNewMessage,
      flush: vi.fn(async () => {}),
      postId: vi.fn(() => "preview-current"),
      clear: vi.fn(async () => {}),
      discardPending: vi.fn(async () => {}),
      seal: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      settleBoundaries: vi.fn(async () => {}),
      promoteFinalParts: vi.fn(async () => {}),
      resolveFinalText,
    });

    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      await params.replyOptions?.onAssistantMessageStart?.();
      await params.replyOptions?.onPartialReply?.({ text: "First block" });
      await params.replyOptions?.onAssistantMessageStart?.();
      await params.replyOptions?.onPartialReply?.({ text: "Second block" });
      const dispatcherOptions =
        mockState.createReplyDispatcherWithTyping.mock.results.at(-1)?.value?.options;
      await dispatcherOptions?.deliver(
        { text: "[bot] First block\n\nSecond block" },
        { kind: "final" },
      );
      abortController.abort();
    });

    const monitor = monitorMattermostProvider({
      config: blockConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();

    await emitMattermostChannelPost(socket, {
      id: "post-cumulative-final",
      message: "stream two blocks",
    });
    socket.emitClose(1000);
    await monitor;

    expect(forceNewMessage).toHaveBeenCalledTimes(1);
    expect(updateAssistantText).toHaveBeenNthCalledWith(1, "[bot] First block");
    expect(updateAssistantText).toHaveBeenNthCalledWith(2, "Second block");
    expect(resolveFinalText).toHaveBeenCalledWith("[bot] First block\n\nSecond block");
    expect(mockState.updateMattermostPostMessageWithReadback).toHaveBeenCalledWith(
      {},
      "preview-current",
      "Second block",
      "final",
    );
    expect(mockState.sendMessageMattermost).toHaveBeenCalledWith(
      "channel:chan-1",
      "Second block",
      expect.objectContaining({ accountId: "default" }),
    );
  });

  it("records participation when the confirmed preview already contains the final", async () => {
    const blockConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "open",
          streaming: { mode: "block" },
        },
      },
    };
    const runtimeCore = createRuntimeCore(blockConfig);
    mockState.runtimeCore = runtimeCore;
    mockState.createMattermostDraftStream.mockReturnValue({
      update: vi.fn(),
      updateAssistantText: vi.fn(),
      forceNewMessage: vi.fn(async () => {}),
      flush: vi.fn(async () => {}),
      postId: vi.fn(() => undefined),
      clear: vi.fn(async () => {}),
      discardPending: vi.fn(async () => {}),
      seal: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      settleBoundaries: vi.fn(async () => {}),
      promoteFinalParts: vi.fn(async () => {}),
      resolveFinalText: vi.fn(() => ({
        kind: "already-delivered" as const,
        publishedParts: [{ messageId: "preview-sealed", content: "Only block" }],
      })),
    });

    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      await params.replyOptions?.onAssistantMessageStart?.();
      await params.replyOptions?.onPartialReply?.({ text: "Only block" });
      await params.replyOptions?.onAssistantMessageStart?.();
      const dispatcherOptions =
        mockState.createReplyDispatcherWithTyping.mock.results.at(-1)?.value?.options;
      await dispatcherOptions?.deliver({ text: "Only block" }, { kind: "final" });
      abortController.abort();
    });

    const monitor = monitorMattermostProvider({
      config: blockConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();
    await emitMattermostChannelPost(socket, {
      id: "post-confirmed-preview-final",
      message: "stream one block",
      rootId: "thread-root-confirmed-preview",
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.sendMessageMattermost).not.toHaveBeenCalled();
    expect(mockState.recordMattermostThreadParticipation).toHaveBeenCalledWith(
      "default",
      "chan-1",
      "thread-root-confirmed-preview",
      { agentId: "main" },
    );
  });

  it("records participation when confirmed-preview cleanup fails", async () => {
    const blockConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "open",
          streaming: { mode: "block" },
        },
      },
    };
    mockState.runtimeCore = createRuntimeCore(blockConfig);
    mockState.createMattermostDraftStream.mockReturnValue({
      update: vi.fn(),
      updateAssistantText: vi.fn(),
      forceNewMessage: vi.fn(async () => {}),
      flush: vi.fn(async () => {}),
      postId: vi.fn(() => undefined),
      clear: vi.fn(async () => {}),
      discardPending: vi.fn(async () => {
        throw new Error("preview cleanup failed");
      }),
      seal: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      settleBoundaries: vi.fn(async () => {}),
      promoteFinalParts: vi.fn(async () => {}),
      resolveFinalText: vi.fn(() => ({
        kind: "already-delivered" as const,
        publishedParts: [{ messageId: "preview-sealed", content: "Only block" }],
      })),
    });

    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      try {
        await params.replyOptions?.onAssistantMessageStart?.();
        await params.replyOptions?.onPartialReply?.({ text: "Only block" });
        await params.replyOptions?.onAssistantMessageStart?.();
        const dispatcherOptions =
          mockState.createReplyDispatcherWithTyping.mock.results.at(-1)?.value?.options;
        await expect(
          dispatcherOptions?.deliver({ text: "Only block" }, { kind: "final" }),
        ).rejects.toThrow("preview cleanup failed");
      } finally {
        abortController.abort();
      }
    });

    const monitor = monitorMattermostProvider({
      config: blockConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();
    await emitMattermostChannelPost(socket, {
      id: "post-confirmed-preview-cleanup-failure",
      message: "stream one block",
      rootId: "thread-root-confirmed-preview-cleanup-failure",
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.recordMattermostThreadParticipation).toHaveBeenCalledWith(
      "default",
      "chan-1",
      "thread-root-confirmed-preview-cleanup-failure",
      { agentId: "main" },
    );
  });

  it("records participation when a later send step fails after a visible thread post", async () => {
    const progressConfig: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          baseUrl: "https://mattermost.example.com",
          botToken: "bot-token",
          chatmode: "onmessage",
          dmPolicy: "open",
          groupPolicy: "open",
          streaming: { mode: "progress" },
        },
      },
    };
    mockState.runtimeCore = createRuntimeCore(progressConfig);
    const receipt = createMessageReceiptFromOutboundResults({
      results: [{ channel: "mattermost", messageId: "partial-post-1", channelId: "chan-1" }],
      kind: "text",
      replyToId: "thread-root-partial",
    });
    mockState.sendMessageMattermost.mockRejectedValueOnce(
      createChannelPartialDeliveryError(new Error("bookkeeping failed"), {
        messageIds: ["partial-post-1"],
        receipt,
        visibleReplySent: true,
        content: "Visible partial reply",
      }),
    );
    mockState.createMattermostDraftStream.mockReturnValue({
      update: vi.fn(),
      updateAssistantText: vi.fn(),
      forceNewMessage: vi.fn(async () => {}),
      flush: vi.fn(async () => {}),
      postId: vi.fn(() => undefined),
      clear: vi.fn(async () => {}),
      discardPending: vi.fn(async () => {}),
      seal: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      settleBoundaries: vi.fn(async () => {}),
      promoteFinalParts: vi.fn(async () => {}),
      resolveFinalText: (text: string) => ({ kind: "full" as const, text, publishedParts: [] }),
    });
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    mockState.abortController = abortController;
    mockState.dispatchInboundMessage.mockImplementation(
      async (dispatchParams: {
        replyOptions?: {
          onReasoningStream?: (payload: ReplyPayload) => void | Promise<void>;
        };
      }) => {
        try {
          const dispatcherOptions =
            mockState.createReplyDispatcherWithTyping.mock.results.at(-1)?.value?.options;
          await expect(
            dispatcherOptions?.deliver({ text: "Visible partial reply" }, { kind: "final" }),
          ).rejects.toThrow("bookkeeping failed");
          await dispatchParams.replyOptions?.onReasoningStream?.({ text: "late reasoning" });
        } finally {
          abortController.abort();
        }
      },
    );

    const monitor = monitorMattermostProvider({
      config: progressConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });

    await vi.waitFor(() => {
      expect(socket.openListenerCount).toBeGreaterThan(0);
    });
    socket.emitOpen();
    await emitMattermostChannelPost(socket, {
      id: "post-partial-thread",
      message: "reply in this thread",
      rootId: "thread-root-partial",
    });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.recordMattermostThreadParticipation).toHaveBeenCalledWith(
      "default",
      "chan-1",
      "thread-root-partial",
      { agentId: "main" },
    );
    expect(mockState.progressDrafts.at(-1)?.getSnapshot().lines).toEqual([]);
  });
});
/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */

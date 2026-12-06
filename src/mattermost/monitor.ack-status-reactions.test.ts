// Mattermost tests cover automatic ack wiring end to end through the real inbound dispatch path.
import { createTestInboundDebounceFlush } from "openclaw/plugin-sdk/channel-test-helpers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MattermostPost } from "./client.js";
import type { MattermostEventPayload } from "./monitor-websocket.js";
import { monitorMattermostProvider } from "./monitor.js";
import type { OpenClawConfig, ReplyPayload, RuntimeEnv } from "./runtime-api.js";

class FakeWebSocket {
  public readonly sent: string[] = [];
  private readonly openListeners: Array<() => void> = [];
  private readonly messageListeners: Array<(data: Buffer) => void | Promise<void>> = [];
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
    if (event === "close") {
      this.closeListeners.push(listener as (code: number, reason: Buffer) => void);
      return;
    }
    if (event === "error") {
      this.errorListeners.push(listener as (err: unknown) => void);
    }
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
}

const mockState = vi.hoisted(() => ({
  createMattermostIngressMonitor: vi.fn(),
  createMattermostClient: vi.fn(),
  createMattermostDraftStream: vi.fn(),
  dispatchInboundMessage: vi.fn(),
  createReplyDispatcherWithTyping: vi.fn(),
  fetchMattermostMe: vi.fn(),
  getGlobalHookRunner: vi.fn(),
  ingressOnAbandoned: vi.fn(async () => {}),
  ingressOnAdopted: vi.fn(async () => {}),
  ingressOnAdoptionFinalizing: vi.fn(),
  ingressOnDeferred: vi.fn(),
  ingressOnFailed: vi.fn(async () => {}),
  ingressReceive: vi.fn(),
  recordMattermostThreadParticipation: vi.fn(),
  registerMattermostMonitorSlashCommands: vi.fn(),
  registerPluginHttpRoute: vi.fn(),
  resolveChannelInfo: vi.fn(),
  resolveMattermostMedia: vi.fn(),
  resolveUserInfo: vi.fn(),
  runtimeCore: undefined as unknown,
  sendMessageMattermost: vi.fn(),
  request: vi.fn(async (_path: string, _init?: RequestInit) => ({})),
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
    fetchMattermostMe: mockState.fetchMattermostMe,
    normalizeMattermostBaseUrl: (value: string | undefined) => value?.trim() ?? "",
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
    sendTypingIndicator: vi.fn(async () => {}),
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
    ) => {
      mockState.createMattermostIngressMonitor(options);
      return {
        receive: async (rawEvent: string) => {
          mockState.ingressReceive(rawEvent);
          const payload = JSON.parse(rawEvent) as MattermostEventPayload;
          const post =
            typeof payload.data?.post === "string"
              ? (JSON.parse(payload.data.post) as MattermostPost)
              : (payload.data?.post as MattermostPost | undefined);
          if (payload.event !== "posted" || !post) {
            return;
          }
          await options.dispatch(post, payload, {
            abortSignal: new AbortController().signal,
            onAdopted: mockState.ingressOnAdopted,
            onDeferred: mockState.ingressOnDeferred,
            onAdoptionFinalizing: mockState.ingressOnAdoptionFinalizing,
            onFailed: mockState.ingressOnFailed,
            onAbandoned: mockState.ingressOnAbandoned,
          });
        },
        stop: async () => {},
        waitForIdle: async () => {},
      };
    },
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
    createChannelMessageReplyPipeline: vi.fn(() => ({
      onModelSelected: vi.fn(),
      typingCallbacks: { onReplyStart: vi.fn(async () => {}) },
      resolveResponsePrefix: () => undefined,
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

vi.mock("../runtime.js", () => ({
  getMattermostRuntime: () => mockState.runtimeCore,
  getOptionalMattermostRuntime: () => mockState.runtimeCore,
}));

function createRuntimeCore(cfg: OpenClawConfig) {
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
  const recordInboundSession = vi.fn(async (_turn?: unknown) => {});
  const dispatchPlanForTest = vi.fn(
    async (turn: {
      cfg: OpenClawConfig;
      channel: string;
      route: { agentId: string; sessionKey: string };
      ctxPayload: { SessionKey?: string };
      afterRecord?: () => void | Promise<void>;
      dispatcherOptions?: Record<string, unknown>;
      delivery: {
        observeMessageSent?: true;
        deliver: (
          payload: ReplyPayload,
          info: { kind: "tool" | "block" | "final" },
        ) => Promise<unknown>;
        onError?: unknown;
      };
      replyOptions?: Record<string, unknown>;
      record?: { onRecordError?: (err: unknown) => void };
    }) => {
      await recordInboundSession(turn);
      await turn.afterRecord?.();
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
        onSettled: undefined,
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
    capabilities: [] as string[],
    config: { current: () => cfg },
    events: {
      onAgentEvent: () => () => {},
      onSessionTranscriptUpdate: () => () => {},
    },
    logging: {
      shouldLogVerbose: () => false,
      getChildLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    },
    media: { mediaKindFromMime: () => "document" },
    system: { enqueueSystemEvent: vi.fn() },
    channel: {
      activity: { record: vi.fn() },
      commands: {
        isControlCommandMessage: () => false,
        shouldComputeCommandAuthorized: () => false,
        shouldHandleTextCommands: () => false,
      },
      debounce: {
        resolveInboundDebounceMs: () => 0,
        createInboundDebouncer: <T>(params: {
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
        }),
      },
      groups: { resolveRequireMention: () => false },
      media: { readRemoteMediaBuffer: vi.fn(), saveMediaBuffer: vi.fn() },
      mentions: {
        buildMentionRegexes: () => [],
        matchesMentionPatterns: () => false,
      },
      pairing: { buildPairingReply: () => "pairing required" },
      reply: { settleReplyDispatcher: vi.fn(async ({ onSettled }) => onSettled?.()) },
      routing: {
        resolveAgentRoute: () => ({
          accountId: "default",
          agentId: "main",
          lastRoutePolicy: "main" as const,
          mainSessionKey: "mattermost:default:channel:chan-1",
          sessionKey: "mattermost:default:channel:chan-1",
        }),
      },
      session: {
        resolveStorePath: () => "/tmp/openclaw-test-sessions.json",
        recordInboundSession,
        updateLastRoute: vi.fn(async () => {}),
      },
      inbound: { run },
      text: {
        chunkMarkdownTextWithMode: (text: string) => [text],
        convertMarkdownTables: (text: string) => text,
        hasControlCommand: () => false,
        resolveChunkMode: () => "length" as const,
        resolveMarkdownTableMode: () => "off" as const,
        resolveTextChunkLimit: () => 4000,
      },
    },
  };
}

const testRuntime = (): RuntimeEnv =>
  ({
    log: vi.fn(),
    error: vi.fn(),
    exit: ((code: number): never => {
      throw new Error(`exit ${code}`);
    }) as RuntimeEnv["exit"],
  }) satisfies RuntimeEnv;

async function emitMattermostChannelPost(
  socket: FakeWebSocket,
  params: { id: string; message: string; senderId?: string },
) {
  const senderId = params.senderId ?? "user-1";
  await socket.emitMessage({
    event: "posted",
    data: {
      channel_id: "chan-1",
      channel_name: "town-square",
      channel_display_name: "Town Square",
      sender_name: "alice",
      post: JSON.stringify({
        id: params.id,
        channel_id: "chan-1",
        user_id: senderId,
        message: params.message,
        create_at: 1_714_000_000_000,
      }),
    },
    broadcast: { channel_id: "chan-1", user_id: senderId },
  });
}

const baseConfig: OpenClawConfig = {
  channels: {
    mattermost: {
      enabled: true,
      baseUrl: "https://mattermost.example.com",
      botToken: "bot-token",
      chatmode: "onmessage",
      dmPolicy: "open",
      groupPolicy: "open",
      historyLimit: 0,
    },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockState.getGlobalHookRunner.mockReturnValue(null);
  mockState.request.mockReset();
  mockState.request.mockImplementation(async () => ({}));
  mockState.createMattermostClient.mockReturnValue({ request: mockState.request });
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
});

describe("mattermost ack reactions", () => {
  it("passes the runtime thread key to shared delivery while retaining parent-session metadata", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const config = { ...baseConfig, channels: { mattermost: {
      ...baseConfig.channels?.mattermost, replyToMode: "all",
    } } } as OpenClawConfig;
    const core = createRuntimeCore(config);
    mockState.runtimeCore = core;
    mockState.dispatchInboundMessage.mockResolvedValue({ queuedFinal: false, counts: {} });
    const monitor = monitorMattermostProvider({
      config, runtime: testRuntime(), abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    try {
      await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
      socket.emitOpen();
      await emitMattermostChannelPost(socket, { id: "thread-hook-root", message: "hello" });
    } finally {
      abortController.abort();
      socket.emitClose(1000);
      await monitor;
    }
    const [turn] = vi.mocked(core.channel.session.recordInboundSession).mock.calls[0] as unknown as [{
      route: { sessionKey: string }; ctxPayload: { SessionKey: string; ParentSessionKey: string };
    }];
    expect(turn.ctxPayload.SessionKey).toBe("mattermost:default:channel:chan-1:thread:thread-hook-root");
    expect(turn.ctxPayload.ParentSessionKey).toBe("mattermost:default:channel:chan-1");
    expect(turn.route.sessionKey).toBe(turn.ctxPayload.SessionKey);
    expect(mockState.dispatchInboundMessage.mock.calls[0][0].ctx.SessionKey).toBe(turn.route.sessionKey);
  }, 30_000);

  it("routes posted events through durable ingress and settles the accepted claim", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const runtimeCore = createRuntimeCore(baseConfig);
    mockState.runtimeCore = runtimeCore;
    mockState.dispatchInboundMessage.mockResolvedValue({ queuedFinal: false, counts: {} });

    const monitor = monitorMattermostProvider({
      config: baseConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    await emitMattermostChannelPost(socket, { id: "post-durable-ingress", message: "hello" });
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    expect(mockState.createMattermostIngressMonitor).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "default" }),
    );
    expect(mockState.ingressReceive).toHaveBeenCalledTimes(1);
    expect(mockState.dispatchInboundMessage).toHaveBeenCalledTimes(1);
    expect(mockState.ingressOnAdopted).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("reacts with the ack emoji while durable session recording is still pending", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const recordOrder: string[] = [];
    let releaseRecord: (() => void) | undefined;
    const recordGate = new Promise<void>((resolve) => {
      releaseRecord = resolve;
    });
    const config: OpenClawConfig = {
      ...baseConfig,
      messages: { ackReactionScope: "all" },
    };
    const runtimeCore = createRuntimeCore(config);
    runtimeCore.channel.session.recordInboundSession.mockImplementation(async () => {
      recordOrder.push("record:start");
      await recordGate;
      recordOrder.push("record:end");
    });
    mockState.runtimeCore = runtimeCore;
    mockState.request.mockImplementation(async () => {
      recordOrder.push("react");
      return {};
    });
    mockState.dispatchInboundMessage.mockImplementation(async () => {
      abortController.abort();
      return { queuedFinal: false, counts: {} };
    });

    const monitor = monitorMattermostProvider({
      config,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    const emitPromise = emitMattermostChannelPost(socket, { id: "post-ack", message: "hello" });
    try {
      await vi.waitFor(() => expect(mockState.request).toHaveBeenCalledTimes(1));
      expect(recordOrder).toEqual(["react", "record:start"]);
    } finally {
      releaseRecord?.();
      await emitPromise;
      socket.emitClose(1000);
      await monitor;
    }

    expect(recordOrder).toEqual(["react", "record:start", "record:end"]);
    expect(mockState.request).toHaveBeenCalledExactlyOnceWith("/reactions", {
      method: "POST",
      body: JSON.stringify({ user_id: "bot-user", post_id: "post-ack", emoji_name: "eyes" }),
      discardResponse: true,
    });
  });

  it("reports a pre-admission recording failure without abandoning its ingress claim", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const config: OpenClawConfig = {
      ...baseConfig,
      messages: { ackReactionScope: "all" },
    };
    const runtimeCore = createRuntimeCore(config);
    runtimeCore.channel.session.recordInboundSession.mockRejectedValue(new Error("record failed"));
    mockState.runtimeCore = runtimeCore;

    const monitor = monitorMattermostProvider({
      config,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    await emitMattermostChannelPost(socket, { id: "post-record-failed", message: "hello" });
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    expect(mockState.request).toHaveBeenCalledExactlyOnceWith("/reactions", {
      method: "POST",
      body: JSON.stringify({
        user_id: "bot-user",
        post_id: "post-record-failed",
        emoji_name: "eyes",
      }),
      discardResponse: true,
    });
    expect(mockState.ingressOnFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "record failed",
      }),
    );
    expect(mockState.ingressOnAbandoned).not.toHaveBeenCalled();
  });

  it("does not react at all under the default group-mentions scope without a mention", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const runtimeCore = createRuntimeCore(baseConfig);
    mockState.runtimeCore = runtimeCore;
    mockState.dispatchInboundMessage.mockImplementation(async () => {
      abortController.abort();
      return { queuedFinal: false, counts: {} };
    });

    const monitor = monitorMattermostProvider({
      config: baseConfig,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    await emitMattermostChannelPost(socket, { id: "post-no-mention", message: "hello team" });
    socket.emitClose(1000);
    await monitor;

    expect(mockState.request).not.toHaveBeenCalled();
  });
});

describe("mattermost lifecycle status reactions", () => {
  function requestedReactionsByPost(request: typeof mockState.request) {
    const byPost = new Map<string, string[]>();
    for (const [path, init] of request.mock.calls as [string, RequestInit | undefined][]) {
      if (init?.method === "DELETE") {
        // Path shape: /users/{userId}/posts/{postId}/reactions/{emoji}.
        const segments = path.split("/");
        const postId = segments.at(-3) ?? "";
        const emoji = decodeURIComponent(segments.at(-1) ?? "");
        byPost.set(postId, [...(byPost.get(postId) ?? []), `-${emoji}`]);
        continue;
      }
      const body = JSON.parse((init?.body as string | undefined) ?? "{}") as {
        post_id: string;
        emoji_name: string;
      };
      byPost.set(body.post_id, [...(byPost.get(body.post_id) ?? []), `+${body.emoji_name}`]);
    }
    return byPost;
  }

  async function startReactionMonitor(sourceLifecycleSupported = true) {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const config: OpenClawConfig = {
      ...baseConfig,
      messages: {
        ackReactionScope: "all",
        statusReactions: { enabled: true },
        queue: { mode: "steer" },
      },
    };
    const core = createRuntimeCore(config);
    if (sourceLifecycleSupported) core.capabilities.push("queued-source-lifecycle-v1");
    mockState.runtimeCore = core;
    const monitor = monitorMattermostProvider({
      config,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();
    return {
      socket,
      stop: async () => {
        abortController.abort();
        socket.emitClose(1000);
        await monitor;
      },
    };
  }

  type SourceReplyOptions = {
    onPreparedAgentRunStart: (start: { runId: string; transcriptStart: null }) => void;
    onToolStart: (payload: { name: string; phase: "start"; toolCallId: string }) => Promise<unknown>;
    onReasoningStream: (payload: { text: string }) => Promise<unknown>;
    onCompactionStart: () => void;
    onCompactionEnd: () => void;
  };

  type QueuedSourceCorrelation = {
    begin: () => (() => void) | void;
    onAdmitted: () => void | Promise<void>;
    onToolStart: (payload: { name?: string; toolCallId?: string }) => void | Promise<void>;
    onSettled: (result: { dispatchError: boolean; anyReplyDelivered: boolean }) => Promise<void>;
  };

  it.each(["reply", "silent", "error"] as const)(
    "settles source-owned queued %s independently of refreshed runner callbacks",
    async (outcome) => {
      let releaseOwner: (() => void) | undefined;
      let ownerStarted = false;
      const ownerGate = new Promise<void>((resolve) => { releaseOwner = resolve; });
      let source: (SourceReplyOptions & {
        queuedDeliveryCorrelations: QueuedSourceCorrelation[];
        onQueuedFollowupAdmitted: () => void;
        onQueuedFollowupSettled: () => Promise<void>;
        onObservedReplyDelivery: () => Promise<void>;
      }) | undefined;
      mockState.dispatchInboundMessage
        .mockImplementationOnce(async () => {
          ownerStarted = true;
          await ownerGate;
          return { queuedFinal: false, counts: { final: 1 } };
        })
        .mockImplementationOnce(async (params) => {
          source = params.replyOptions;
          return { queuedFinal: false, counts: {} };
        });
      const monitor = await startReactionMonitor();
      const owner = emitMattermostChannelPost(monitor.socket, {
        id: "queued-prior-owner", message: "prior work",
      });
      try {
        await vi.waitFor(() => expect(ownerStarted).toBe(true));
        await emitMattermostChannelPost(monitor.socket, {
          id: "queued-source", message: "continue after admission",
        });
        const correlation = source!.queuedDeliveryCorrelations[0];
        const end = correlation.begin();
        releaseOwner?.();
        await owner;
        await source!.onToolStart({ name: "exec", phase: "start", toolCallId: "not-admitted" });
        expect(requestedReactionsByPost(mockState.request).get("queued-source")).toEqual(["+eyes"]);
        expect(correlation.onAdmitted).toBeTypeOf("function");
        await correlation.onAdmitted();
        await vi.waitFor(() =>
          expect(requestedReactionsByPost(mockState.request).get("queued-source")).toContain("+brain"),
        );
        await correlation.onToolStart({ name: "exec", toolCallId: "source-tool" });
        await vi.waitFor(() =>
          expect(requestedReactionsByPost(mockState.request).get("queued-source")).toContain("+computer"),
        );
        // Hosts may also emit the legacy runner callbacks. They must not reset
        // source activity or settle it using a different runner's empty facts.
        source!.onQueuedFollowupAdmitted();
        await source!.onQueuedFollowupSettled();
        expect(requestedReactionsByPost(mockState.request).get("queued-source")).toEqual([
          "+eyes", "+brain", "+computer",
        ]);
        // A refreshed renderer's observation cannot replace authoritative
        // source settlement facts (notably deliberate silence or failure).
        await source!.onObservedReplyDelivery();
        const facts = { dispatchError: outcome === "error", anyReplyDelivered: outcome === "reply" };
        await correlation.onSettled(facts);
        await correlation.onSettled(facts);
        await correlation.onAdmitted();
        await correlation.onToolStart({ name: "web_search", toolCallId: "stale-tool" });
        end?.();
      } finally {
        releaseOwner?.();
        await owner;
        await monitor.stop();
      }
      expect(requestedReactionsByPost(mockState.request).get("queued-source")).toEqual(
        outcome === "silent"
          ? ["+eyes", "+brain", "+computer", "-eyes", "-brain", "-computer"]
          : ["+eyes", "+brain", "+computer",
              outcome === "error" ? "+x" : "+white_check_mark",
              "-eyes", "-brain", "-computer"],
      );
    },
  );

  it("keeps collected source correlations separate from the prior owner and waiting siblings", async () => {
    const sources: Array<{
      queuedDeliveryCorrelations: QueuedSourceCorrelation[];
      onQueuedFollowupAdmitted: () => void;
      onQueuedFollowupSettled: () => Promise<void>;
    }> = [];
    let ownerOptions: SourceReplyOptions | undefined;
    let releaseOwner: (() => void) | undefined;
    const ownerGate = new Promise<void>((resolve) => { releaseOwner = resolve; });
    mockState.dispatchInboundMessage
      .mockImplementationOnce(async (params) => {
        ownerOptions = params.replyOptions;
        await ownerGate;
        return { queuedFinal: false, counts: { final: 1 } };
      })
      .mockImplementation(async (params) => {
        sources.push(params.replyOptions);
        return { queuedFinal: false, counts: {} };
      });
    const monitor = await startReactionMonitor();
    const owner = emitMattermostChannelPost(monitor.socket, { id: "collect-owner", message: "prior work" });
    try {
      await vi.waitFor(() => expect(ownerOptions).toBeDefined());
      for (const id of ["collect-a", "collect-b", "waiting-sibling"]) {
        await emitMattermostChannelPost(monitor.socket, { id, message: id });
      }
      const [a, b, waiting] = sources.map((source) => source.queuedDeliveryCorrelations[0]);
      for (const correlation of [a, b, waiting]) correlation.begin();
      releaseOwner?.();
      await owner;
      expect(requestedReactionsByPost(mockState.request).get("collect-owner")).toContain("+white_check_mark");
      for (const id of ["collect-a", "collect-b", "waiting-sibling"]) {
        expect(requestedReactionsByPost(mockState.request).get(id)).toEqual(["+eyes"]);
      }
      // The refreshed runner can belong to the waiting sibling before its
      // first source-owned notification. Host capability must fence that path.
      sources[2].onQueuedFollowupAdmitted();
      await sources[2].onQueuedFollowupSettled();
      expect(requestedReactionsByPost(mockState.request).get("waiting-sibling")).toEqual(["+eyes"]);
      expect(a.onAdmitted).toBeTypeOf("function");
      await a.onAdmitted();
      await b.onAdmitted();
      await a.onToolStart({ name: "exec", toolCallId: "collected-tool" });
      await b.onToolStart({ name: "exec", toolCallId: "collected-tool" });
      // A tool callback without admission is not evidence that the waiting source ran.
      await waiting.onToolStart({ name: "exec", toolCallId: "unadmitted-tool" });
      await vi.waitFor(() => {
        for (const id of ["collect-a", "collect-b"]) {
          expect(requestedReactionsByPost(mockState.request).get(id)).toContain("+computer");
        }
      });
      for (const correlation of [a, b]) {
        await correlation.onSettled({ dispatchError: false, anyReplyDelivered: true });
      }
      expect(requestedReactionsByPost(mockState.request).get("waiting-sibling")).toEqual(["+eyes"]);
      expect(requestedReactionsByPost(mockState.request).get("collect-owner")).not.toContain("+computer");
      for (const id of ["collect-a", "collect-b"]) {
        expect(requestedReactionsByPost(mockState.request).get(id)).toEqual([
          "+eyes", "+computer", "+white_check_mark", "-eyes", "-computer",
        ]);
      }
      await waiting.onAdmitted();
      await waiting.onToolStart({ name: "web_search", toolCallId: "actually-admitted-tool" });
      await vi.waitFor(() =>
        expect(requestedReactionsByPost(mockState.request).get("waiting-sibling")).toContain("+globe_with_meridians"),
      );
      await waiting.onSettled({ dispatchError: false, anyReplyDelivered: false });
    } finally {
      releaseOwner?.();
      await owner;
      await monitor.stop();
    }
  });

  it("readmits a source after a pre-execution retry without consuming its terminal lifecycle", async () => {
    let source: { queuedDeliveryCorrelations: QueuedSourceCorrelation[];
      onToolStart: SourceReplyOptions["onToolStart"];
      onQueuedFollowupAdmitted: () => void; onQueuedFollowupSettled: () => Promise<void> } | undefined;
    let releaseOwner: (() => void) | undefined;
    let ownerStarted = false;
    const ownerGate = new Promise<void>((resolve) => { releaseOwner = resolve; });
    mockState.dispatchInboundMessage
      .mockImplementationOnce(async () => {
        ownerStarted = true;
        await ownerGate;
        return { queuedFinal: false, counts: { final: 1 } };
      })
      .mockImplementationOnce(async (params) => {
        source = params.replyOptions;
        return { queuedFinal: false, counts: {} };
      });
    const monitor = await startReactionMonitor();
    const owner = emitMattermostChannelPost(monitor.socket, { id: "retry-owner", message: "prior work" });
    try {
      await vi.waitFor(() => expect(ownerStarted).toBe(true));
      await emitMattermostChannelPost(monitor.socket, { id: "retry-source", message: "retry admission" });
      const correlation = source!.queuedDeliveryCorrelations[0];
      const endDeferred = correlation.begin();
      endDeferred?.();
      source!.onQueuedFollowupAdmitted();
      await source!.onQueuedFollowupSettled();
      expect(requestedReactionsByPost(mockState.request).get("retry-source")).toEqual(["+eyes"]);

      const endRetry = correlation.begin();
      await correlation.onAdmitted();
      await vi.waitFor(() =>
        expect(requestedReactionsByPost(mockState.request).get("retry-source")).toContain("+brain"),
      );
      endRetry?.();
      // Admission happened, but execution did not. Renderer cleanup is not
      // source terminal evidence, and the next attempt may be admitted again.
      await source!.onQueuedFollowupSettled();
      const endSuccess = correlation.begin();
      await correlation.onAdmitted();
      await vi.waitFor(() =>
        expect(requestedReactionsByPost(mockState.request).get("retry-source")).toEqual([
          "+eyes", "+brain", "-brain", "+brain",
        ]),
      );
      await correlation.onToolStart({ name: "exec", toolCallId: "retry-tool" });
      await vi.waitFor(() =>
        expect(requestedReactionsByPost(mockState.request).get("retry-source")).toContain("+computer"),
      );
      await source!.onToolStart({ name: "exec", phase: "start", toolCallId: "retry-tool" });
      await correlation.onAdmitted();
      releaseOwner?.();
      await owner;
      expect(requestedReactionsByPost(mockState.request).get("retry-source")).not.toContain("+white_check_mark");
      await correlation.onSettled({ dispatchError: false, anyReplyDelivered: true });
      endSuccess?.();
      correlation.begin();
      await correlation.onAdmitted();
      await correlation.onSettled({ dispatchError: false, anyReplyDelivered: true });
      expect(requestedReactionsByPost(mockState.request).get("retry-source")).toEqual([
        "+eyes", "+brain", "-brain", "+brain", "+computer",
        "+white_check_mark", "-eyes", "-brain", "-computer",
      ]);
    } finally {
      releaseOwner?.();
      await owner;
      await monitor.stop();
    }
  });

  it.each([false, true])("shows source-bound run activity with queued capability %s", async (capable) => {
    let replyOptions: SourceReplyOptions | undefined;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockState.dispatchInboundMessage.mockImplementationOnce(async (params) => {
      replyOptions = params.replyOptions;
      await gate;
      return { queuedFinal: false, counts: { final: 1 } };
    });
    const monitor = await startReactionMonitor(capable);
    const inbound = emitMattermostChannelPost(monitor.socket, {
      id: "source-run-only",
      message: "start work without visible progress",
    });
    try {
      await vi.waitFor(() => expect(replyOptions).toBeDefined());
      expect(requestedReactionsByPost(mockState.request).get("source-run-only")).toEqual(["+eyes"]);
      if (capable) {
        vi.useFakeTimers();
        try {
          const dispatcherOptions = mockState.createReplyDispatcherWithTyping.mock.calls.at(-1)?.[0];
          await dispatcherOptions.onReplyStart();
          await replyOptions!.onToolStart({ name: "exec", phase: "start", toolCallId: "foreign-renderer" });
          await replyOptions!.onReasoningStream({ text: "another source's reasoning" });
          replyOptions!.onCompactionEnd();
          replyOptions!.onCompactionStart();
          await vi.advanceTimersByTimeAsync(1000);
          expect(requestedReactionsByPost(mockState.request).get("source-run-only")).toEqual(["+eyes"]);
        } finally {
          vi.useRealTimers();
        }
      }
      replyOptions!.onPreparedAgentRunStart({ runId: "run-source-only", transcriptStart: null });
      await vi.waitFor(() =>
        expect(requestedReactionsByPost(mockState.request).get("source-run-only")).toEqual([
          "+eyes", "+brain",
        ]),
      );
    } finally {
      release?.();
      await inbound;
      await monitor.stop();
    }
    expect(requestedReactionsByPost(mockState.request).get("source-run-only")).toEqual([
      "+eyes", "+brain", "+white_check_mark", "-eyes", "-brain",
    ]);
  });

  it.each(["reply", "silent", "error"] as const)(
    "isolates an independently executing joined source through its own %s settlement",
    async (outcome) => {
      let ownerOptions: SourceReplyOptions | undefined;
      let ownOptions: SourceReplyOptions | undefined;
      let releaseOwner: (() => void) | undefined;
      let releaseOwn: (() => void) | undefined;
      const ownerGate = new Promise<void>((resolve) => { releaseOwner = resolve; });
      const ownGate = new Promise<void>((resolve) => { releaseOwn = resolve; });
      mockState.dispatchInboundMessage
        .mockImplementationOnce(async (params) => {
          ownerOptions = params.replyOptions;
          await ownerGate;
          return { queuedFinal: false, counts: { final: 1 } };
        })
        .mockImplementationOnce(async (params) => {
          ownOptions = params.replyOptions;
          await ownGate;
          if (outcome === "error") throw new Error("source dispatch failed");
          return { queuedFinal: false, counts: outcome === "reply" ? { final: 1 } : {} };
        });
      const monitor = await startReactionMonitor();
      const owner = emitMattermostChannelPost(monitor.socket, {
        id: "prior-active-source", message: "prior work",
      });
      let own: Promise<void> | undefined;
      try {
        await vi.waitFor(() => expect(ownerOptions).toBeDefined());
        ownerOptions!.onPreparedAgentRunStart({ runId: "run-prior", transcriptStart: null });
        own = emitMattermostChannelPost(monitor.socket, {
          id: "independent-source", message: "a separate run despite predicted steer",
        });
        await vi.waitFor(() => expect(ownOptions).toBeDefined());
        ownOptions!.onPreparedAgentRunStart({ runId: "run-independent", transcriptStart: null });
        await vi.waitFor(() =>
          expect(requestedReactionsByPost(mockState.request).get("independent-source")).toContain("+brain"),
        );
        await ownerOptions!.onToolStart({ name: "web_search", phase: "start", toolCallId: "old-tool" });
        await vi.waitFor(() =>
          expect(requestedReactionsByPost(mockState.request).get("prior-active-source")).toContain("+globe_with_meridians"),
        );
        expect(requestedReactionsByPost(mockState.request).get("independent-source")).not.toContain("+globe_with_meridians");
        await ownOptions!.onToolStart({ name: "exec", phase: "start", toolCallId: "own-tool" });
        await vi.waitFor(() =>
          expect(requestedReactionsByPost(mockState.request).get("independent-source")).toContain("+computer"),
        );
        releaseOwner?.();
        await owner;
        expect(requestedReactionsByPost(mockState.request).get("independent-source")).toEqual([
          "+eyes", "+brain", "+computer",
        ]);
      } finally {
        releaseOwner?.();
        releaseOwn?.();
        await owner;
        await own;
        await monitor.stop();
      }
      expect(requestedReactionsByPost(mockState.request).get("independent-source")).toEqual(
        outcome === "silent"
          ? ["+eyes", "+brain", "+computer", "-eyes", "-brain", "-computer"]
          : ["+eyes", "+brain", "+computer",
              outcome === "error" ? "+x" : "+white_check_mark",
              "-eyes", "-brain", "-computer"],
      );
      expect(requestedReactionsByPost(mockState.request).get("prior-active-source")).not.toContain("+computer");
    },
  );

  it("correlates a same-session steered post's reactions with the still-active owner turn", async () => {
    // Real overlap, not two sequential turns: the owner's dispatch is held open with a
    // deferred gate, and the steered post is emitted (and fully processed) while that gate
    // is still closed, proving the second message actually arrives mid-flight.
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const config: OpenClawConfig = {
      ...baseConfig,
      messages: {
        ackReactionScope: "all",
        statusReactions: { enabled: true },
        queue: { mode: "steer" },
      },
    };
    const runtimeCore = createRuntimeCore(config);
    mockState.runtimeCore = runtimeCore;

    let releaseOwnerDispatch: (() => void) | undefined;
    const ownerGate = new Promise<void>((resolve) => {
      releaseOwnerDispatch = resolve;
    });
    let ownerDispatchStarted = false;

    mockState.dispatchInboundMessage.mockImplementationOnce(async () => {
      ownerDispatchStarted = true;
      const ownerOptions = mockState.createReplyDispatcherWithTyping.mock.calls.at(-1)?.[0] as {
        onReplyStart?: () => Promise<void> | void;
      };
      await ownerOptions?.onReplyStart?.();
      await ownerGate;
      return { queuedFinal: false, counts: { final: 1 } };
    });

    const monitor = monitorMattermostProvider({
      config,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();

    const ownerEmit = emitMattermostChannelPost(socket, { id: "post-owner", message: "start" });
    await vi.waitFor(() => expect(ownerDispatchStarted).toBe(true));
    // The owner reached its own "thinking" transition while still holding the gate open,
    // proving its turn is genuinely mid-flight when the steered post arrives below.
    await vi.waitFor(() =>
      expect(requestedReactionsByPost(mockState.request).get("post-owner")).toEqual([
        "+eyes",
        "+brain",
      ]),
    );

    mockState.dispatchInboundMessage.mockImplementationOnce(async () => {
      // A genuinely steered dispatch injects into the owner's run and returns almost
      // immediately with no visible reply or error of its own.
      return { queuedFinal: false, counts: {} };
    });
    await emitMattermostChannelPost(socket, { id: "post-steered", message: "also do X" });

    // The steered post joined the owner's still-open lifecycle rather than settling on its
    // own: it only shows its own initial ack reaction (joining does not replay history it
    // missed), and stays there until the owner's eventual finish() settles both together.
    expect(requestedReactionsByPost(mockState.request).get("post-steered")).toEqual(["+eyes"]);

    releaseOwnerDispatch?.();
    await ownerEmit;
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    const finalByPost = requestedReactionsByPost(mockState.request);
    // The owner's own trail includes the "thinking" step it lived through; the steered
    // post's own reaction never carried that emoji, but both converge on the same terminal
    // "done" settlement fired once, together, by the owner's finish(). The done emoji stays
    // on both posts as the turn's recorded outcome.
    expect(finalByPost.get("post-owner")).toEqual([
      "+eyes",
      "+brain",
      "+white_check_mark",
      "-eyes",
      "-brain",
    ]);
    expect(finalByPost.get("post-steered")).toEqual(["+eyes", "+white_check_mark", "-eyes"]);
  });

  it("rebinds a zero-count dispatch when core later admits it as a queued follow-up", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const config: OpenClawConfig = {
      ...baseConfig,
      messages: {
        ackReactionScope: "all",
        statusReactions: { enabled: true },
        queue: { mode: "steer" },
      },
    };
    mockState.runtimeCore = createRuntimeCore(config);

    let releaseOwner: (() => void) | undefined;
    const ownerGate = new Promise<void>((resolve) => {
      releaseOwner = resolve;
    });
    let ownerStarted = false;
    let followupReplyOptions: Record<string, unknown> | undefined;
    mockState.dispatchInboundMessage
      .mockImplementationOnce(async () => {
        ownerStarted = true;
        await ownerGate;
        return { queuedFinal: false, counts: { final: 1 } };
      })
      .mockImplementationOnce(async (params) => {
        followupReplyOptions = params.replyOptions as Record<string, unknown>;
        return { queuedFinal: false, counts: {} };
      });

    const monitor = monitorMattermostProvider({
      config,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();

    const ownerEmit = emitMattermostChannelPost(socket, {
      id: "post-queued-owner",
      message: "start",
    });
    await vi.waitFor(() => expect(ownerStarted).toBe(true));
    await emitMattermostChannelPost(socket, {
      id: "post-queued-followup",
      message: "continue afterward",
    });

    const correlations = followupReplyOptions?.queuedDeliveryCorrelations as
      | Array<{ begin: () => (() => void) | void }>
      | undefined;
    const endCorrelation = correlations?.[0]?.begin();
    expect(endCorrelation).toBeTypeOf("function");

    // The prior owner can now cross its final boundary without terminalizing the
    // controller that explicit queue-drain evidence just transferred away.
    releaseOwner?.();
    await ownerEmit;
    expect(requestedReactionsByPost(mockState.request).get("post-queued-followup")).not.toContain(
      "+white_check_mark",
    );

    const onQueuedFollowupAdmitted = followupReplyOptions?.onQueuedFollowupAdmitted as
      | (() => Promise<void> | void)
      | undefined;
    const onToolStart = followupReplyOptions?.onToolStart as
      | ((payload: Record<string, unknown>) => Promise<boolean> | boolean)
      | undefined;
    const onCompactionStart = followupReplyOptions?.onCompactionStart as
      | (() => Promise<boolean> | boolean)
      | undefined;
    const onObservedReplyDelivery = followupReplyOptions?.onObservedReplyDelivery as
      | (() => Promise<void> | void)
      | undefined;
    const onQueuedFollowupSettled = followupReplyOptions?.onQueuedFollowupSettled as
      | (() => Promise<void> | void)
      | undefined;

    await onQueuedFollowupAdmitted?.();
    await vi.waitFor(() =>
      expect(requestedReactionsByPost(mockState.request).get("post-queued-followup")).toContain(
        "+brain",
      ),
    );
    await onToolStart?.({ name: "bash", phase: "start", toolCallId: "tool-1" });
    await vi.waitFor(() =>
      expect(requestedReactionsByPost(mockState.request).get("post-queued-followup")).toContain(
        "+computer",
      ),
    );
    await onCompactionStart?.();
    await vi.waitFor(() =>
      expect(requestedReactionsByPost(mockState.request).get("post-queued-followup")).toContain(
        "+compression",
      ),
    );
    await onObservedReplyDelivery?.();
    await onQueuedFollowupSettled?.();
    endCorrelation?.();

    expect(requestedReactionsByPost(mockState.request).get("post-queued-followup")).toContain(
      "+white_check_mark",
    );

    abortController.abort();
    socket.emitClose(1000);
    await monitor;
  });

  it("keeps concurrent root threads in the same channel on independent reaction lifecycles", async () => {
    const socket = new FakeWebSocket();
    const abortController = new AbortController();
    const config: OpenClawConfig = {
      ...baseConfig,
      channels: {
        mattermost: {
          ...baseConfig.channels?.mattermost,
          replyToMode: "all",
        },
      },
      messages: {
        ackReactionScope: "all",
        statusReactions: { enabled: true },
        queue: { mode: "steer" },
      },
    };
    mockState.runtimeCore = createRuntimeCore(config);

    let releaseFirst: (() => void) | undefined;
    let releaseSecond: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let firstStarted = false;
    let secondStarted = false;
    mockState.dispatchInboundMessage
      .mockImplementationOnce(async () => {
        firstStarted = true;
        await firstGate;
        return { queuedFinal: false, counts: { final: 1 } };
      })
      .mockImplementationOnce(async () => {
        secondStarted = true;
        await secondGate;
        return { queuedFinal: false, counts: { final: 1 } };
      });

    const monitor = monitorMattermostProvider({
      config,
      runtime: testRuntime(),
      abortSignal: abortController.signal,
      webSocketFactory: () => socket,
    });
    await vi.waitFor(() => expect(socket.openListenerCount).toBeGreaterThan(0));
    socket.emitOpen();

    const firstEmit = emitMattermostChannelPost(socket, {
      id: "thread-root-a",
      message: "first thread",
    });
    await vi.waitFor(() => expect(firstStarted).toBe(true));
    const secondEmit = emitMattermostChannelPost(socket, {
      id: "thread-root-b",
      message: "second thread",
    });
    await vi.waitFor(() => expect(secondStarted).toBe(true));

    releaseFirst?.();
    await firstEmit;

    const afterFirstFinished = requestedReactionsByPost(mockState.request);
    expect(afterFirstFinished.get("thread-root-a")).toContain("+white_check_mark");
    expect(afterFirstFinished.get("thread-root-b")).not.toContain("+white_check_mark");

    releaseSecond?.();
    await secondEmit;
    abortController.abort();
    socket.emitClose(1000);
    await monitor;

    const finalByPost = requestedReactionsByPost(mockState.request);
    expect(finalByPost.get("thread-root-a")).toContain("+white_check_mark");
    expect(finalByPost.get("thread-root-b")).toContain("+white_check_mark");
  });
});

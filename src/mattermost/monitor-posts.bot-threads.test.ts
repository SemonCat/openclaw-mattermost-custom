// Mattermost tests cover bot-owned thread mention policy without monorepo test helpers.
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { resolveStableChannelMessageIngress } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { isControlCommandMessage } from "openclaw/plugin-sdk/command-detection";
import { resolveChannelGroupRequireMention } from "openclaw/plugin-sdk/channel-policy";
import { createChannelHistoryWindow } from "openclaw/plugin-sdk/reply-history";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MattermostAccountConfig } from "../types.js";
import { resolveMattermostAccount } from "./accounts.js";
import type { MattermostPost } from "./client.js";
import { createMattermostGroupHistory } from "./group-history.js";
import { createMattermostPostHandler } from "./monitor-posts.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import type { OpenClawConfig } from "./runtime-api.js";

const dispatch = vi.hoisted(() => vi.fn());
const hasParticipation = vi.hoisted(() => vi.fn());
const resolveEnvelope = vi.hoisted(() => vi.fn());

vi.mock("./monitor-turn.js", () => ({ dispatchMattermostInboundTurn: dispatch }));
vi.mock("./thread-participation.js", () => ({
  hasMattermostThreadParticipation: hasParticipation,
}));
vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>()),
  resolveInboundSessionEnvelopeContextAsync: resolveEnvelope,
}));
vi.mock("openclaw/plugin-sdk/session-store-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/session-store-runtime")>()),
  getSessionEntryAsync: async () => undefined,
}));

describe("Mattermost bot-owned thread mention policy", () => {
  beforeEach(() => {
    dispatch.mockReset();
    hasParticipation.mockReset().mockResolvedValue(false);
    resolveEnvelope.mockReset().mockResolvedValue({ envelopeOptions: {} });
  });

  function setup(config: Partial<MattermostAccountConfig> = {}, botUsername = "bot", channelType = "O") {
    const cfg: OpenClawConfig = {
      channels: {
        mattermost: {
          enabled: true,
          requireMention: true,
          groupPolicy: "open",
          historyLimit: 0,
          ...config,
        },
      },
    };
    const account = resolveMattermostAccount({ cfg, accountId: "default" });
    const resolveIngress = vi.fn(resolveStableChannelMessageIngress);
    const buildContext = vi.fn(buildChannelInboundEventContext);
    const core = {
      config: { current: () => cfg },
      channel: {
        activity: { record: vi.fn() },
        inbound: { ingress: { resolveStable: resolveIngress }, buildContext },
        commands: {
          shouldHandleTextCommands: () => config.chatmode === "onchar",
          isControlCommandMessage,
        },
        groups: { resolveRequireMention: resolveChannelGroupRequireMention },
        mentions: {
          buildMentionRegexes: () => [],
          matchesMentionPatterns: () => false,
        },
        routing: {
          resolveAgentRoute: () => ({
            agentId: "main",
            channel: "mattermost",
            accountId: "default",
            sessionKey: "agent:main:mattermost:channel:room",
            mainSessionKey: "agent:main:main",
            lastRoutePolicy: "session",
            matchedBy: "default",
          }),
        },
      },
    };
    const root: MattermostPost = {
      id: "root",
      channel_id: "room",
      user_id: "bot",
      message: "Discussion started by the bot",
      create_at: 1,
    };
    const request = vi.fn(async (endpoint: string) => {
      if (endpoint !== "/posts/root") {
        throw new Error(`Unexpected Mattermost request: ${endpoint}`);
      }
      return root;
    });
    const monitor = {
      cfg,
      account,
      core,
      client: { request },
      botUserId: "bot",
      botUsername,
      groupPolicy: account.config.groupPolicy ?? "open",
      pairing: { readAllowFromStore: async () => [] },
      resources: {
        resolveChannelInfo: async () => ({ id: "room", type: channelType }),
        resolveUserInfo: async (id: string) => ({ id, username: id }),
        resolveMattermostMedia: async () => [],
      },
      runtime: { log: vi.fn(), error: vi.fn() },
      logVerboseMessage: vi.fn(),
      logDebugMessage: vi.fn(),
    } as unknown as MattermostMonitorContext;
    const history = createMattermostGroupHistory();
    const handler = createMattermostPostHandler(monitor, history);
    return {
      history,
      root,
      request,
      resolveIngress,
      buildContext,
      receive: (post: Partial<MattermostPost> = {}, messageIds?: string[]) =>
        handler(
          {
            id: "follow-up",
            root_id: "root",
            channel_id: "room",
            user_id: "sender",
            message: "Continue the discussion",
            create_at: 2,
            ...post,
          },
          { data: { sender_name: "sender" } },
          undefined,
          messageIds,
        ),
    };
  }

  it("refreshes only the original queued DM and preserves its attachment identity", async () => {
    const fixture = setup({ dmPolicy: "open", allowFrom: ["*"], chatmode: "onchar" }, "bot", "D");
    const post = { id: "dm", user_id: "sender", channel_id: "room", root_id: "", message: "before" };
    await fixture.receive(post);
    const queued = dispatch.mock.calls[0]![1].queuedMessage;
    expect(queued.original).toBe("before");
    const signal = new AbortController().signal;
    const edited = { ...post, message: "@bot corrected" };
    fixture.request.mockResolvedValueOnce(edited);
    expect(await queued.read(signal)).toBe("corrected");
    expect(fixture.request).toHaveBeenLastCalledWith("/posts/dm", { signal });
    for (const change of [
      { id: "other" }, { user_id: "other" }, { channel_id: "other" }, { root_id: "other" },
      { file_ids: ["new"] }, { delete_at: 42 }, { type: "system_join_channel" },
    ]) {
      fixture.request.mockResolvedValueOnce({ ...edited, ...change });
      expect(await queued.read(signal)).toBeUndefined();
    }
    await fixture.receive(post, ["first", "dm"]);
    expect(dispatch.mock.calls[1]![1].queuedMessage).toBeUndefined();
    await fixture.receive({ ...post, id: "command", message: "/reset" });
    expect(dispatch.mock.calls[2]![1].queuedMessage).toBeUndefined();
  });

  it("tracks edits to retained group history until the queued reply settles", async () => {
    const fixture = setup({ historyLimit: 4, replyToMode: "off" });
    const post = { id: "note", root_id: "", user_id: "sender", channel_id: "room", message: "before" };
    await fixture.receive(post);
    fixture.history.edit({ ...post, edit_at: 2, message: "corrected" });
    await fixture.receive({ id: "request", root_id: "", message: "@bot summarize" });
    const turn = dispatch.mock.calls[0]![1];
    const rows = turn.ctxPayload.InboundHistory;
    expect(rows[0].body).toBe("corrected");
    const controller = new AbortController();
    const read = turn.pendingGroupHistory.retainQueuedRows(() => rows, controller.signal);
    turn.channelHistories.clear();
    fixture.history.edit({ ...post, edit_at: 4, message: "newest" });
    fixture.history.edit({ ...post, edit_at: 3 });
    fixture.history.edit({ ...post, edit_at: 5, user_id: "other" });
    fixture.history.edit({ ...post, edit_at: 5, root_id: "other" });
    expect(read(rows[0])).toBe("newest");
    controller.abort();
    fixture.history.edit({ ...post, edit_at: 6 });
    expect(read(rows[0])).toBe("newest");
  });

  it.each([
    { message: "! hello team", body: "hello team", prefixes: undefined },
    { message: "?? /reset", body: "/reset", prefixes: ["??"] },
  ])("treats onchar chat as literal input for an authorized sender: $message", async ({ message, body, prefixes }) => {
    const fixture = setup({ chatmode: "onchar", oncharPrefixes: prefixes, groupAllowFrom: ["sender"] });
    await fixture.receive({ message });
    expect(dispatch.mock.calls[0]?.[1].ctxPayload).toMatchObject({
      RawBody: message, BodyForAgent: body, CommandAuthorized: false,
      CommandInterpretationSuppressed: true, CommandTurn: { kind: "normal" },
    });
  });

  it.each([
    { message: "@bot /bash help", command: "/bash help", prefixes: ["!"] },
    { message: "/reset", command: "/reset", prefixes: ["/"] },
  ])("keeps explicit commands available in onchar mode: $message", async ({ message, command, prefixes }) => {
    const fixture = setup({ chatmode: "onchar", oncharPrefixes: prefixes, groupAllowFrom: ["sender"] });
    await fixture.receive({ message });
    const context = dispatch.mock.calls[0]?.[1].ctxPayload;
    expect(context).toMatchObject({ CommandAuthorized: true, CommandBody: command });
    expect(context.CommandInterpretationSuppressed).not.toBe(true);
  });

  it("passes the exact host ingress result and thread-bound context to dispatch", async () => {
    const fixture = setup({ requireMentionInBotThreads: false });
    await fixture.receive();
    expect(fixture.resolveIngress).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "mattermost",
      accountId: "default",
      subject: expect.objectContaining({ stableId: "sender" }),
      contextBinding: {
        agentId: "main",
        sessionKey: "agent:main:mattermost:channel:room:thread:root",
        messageId: "follow-up",
        nativeChannelId: "room",
        inboundEventKind: "user_request",
      },
    }));
    expect(fixture.buildContext).toHaveBeenCalledOnce();
    expect(fixture.buildContext.mock.calls[0]?.[0].channelIngress).toBe(
      await fixture.resolveIngress.mock.results[0]?.value,
    );
    expect(dispatch.mock.calls[0]?.[1].ctxPayload).toBe(fixture.buildContext.mock.results[0]?.value);
  });

  it("waits for the asynchronous session envelope before dispatch", async () => {
    const fixture = setup({ requireMentionInBotThreads: false });
    const started = Promise.withResolvers<void>();
    const envelope = Promise.withResolvers<{ envelopeOptions: {} }>();
    resolveEnvelope.mockImplementation(() => {
      started.resolve();
      return envelope.promise;
    });
    const receiving = fixture.receive();
    try {
      await started.promise;
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      envelope.resolve({ envelopeOptions: {} });
      await receiving;
    }
    expect(resolveEnvelope).toHaveBeenCalledWith(expect.objectContaining({
      agentId: "main", sessionKey: "agent:main:mattermost:channel:room:thread:root",
    }));
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("admits a human link preview while enforcing system-post and sender exclusions", async () => {
    await setup({ requireMentionInBotThreads: false }).receive({
      type: "slack_attachment",
      message: "Review https://example.com/change",
    });
    expect(dispatch).toHaveBeenCalledOnce();

    await setup({ requireMentionInBotThreads: false }).receive({ type: "system_join_channel" });
    await setup({
      requireMentionInBotThreads: false,
      groupPolicy: "allowlist",
      groupAllowFrom: ["another-sender"],
    }).receive({ type: "slack_attachment" });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each([
    { scope: "account", config: { requireMentionInBotThreads: false } },
    {
      scope: "wildcard group",
      config: {
        requireMentionInBotThreads: true,
        groups: { "*": { requireMentionInBotThreads: false } },
      },
    },
    {
      scope: "exact group",
      config: {
        requireMentionInBotThreads: true,
        groups: {
          "*": { requireMentionInBotThreads: true },
          room: { requireMentionInBotThreads: false },
        },
      },
    },
  ])("admits an unmentioned bot-thread reply configured at $scope scope", async ({ config }) => {
    const fixture = setup(config);

    await fixture.receive();

    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]?.[1].ctxPayload).toMatchObject({
      BodyForAgent: "Continue the discussion",
      MessageThreadId: "root",
    });
  });

  it("requires a mention even after prior participation when explicitly configured", async () => {
    const fixture = setup({ requireMention: false, requireMentionInBotThreads: true });
    hasParticipation.mockResolvedValue(true);

    await fixture.receive();
    expect(dispatch).not.toHaveBeenCalled();

    await fixture.receive({ id: "mentioned-follow-up", message: "@bot continue" });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each([false, true])("preserves omitted-policy participation behavior (%s)", async (engaged) => {
    const fixture = setup();
    hasParticipation.mockResolvedValue(engaged);

    await fixture.receive();

    expect(dispatch).toHaveBeenCalledTimes(engaged ? 1 : 0);
    expect(fixture.request).not.toHaveBeenCalled();
  });

  it.each([
    { name: "another author's root", patch: { user_id: "someone-else" } },
    { name: "another post id", patch: { id: "different-root" } },
    { name: "another channel", patch: { channel_id: "different-room" } },
    { name: "a deleted root", patch: { delete_at: 10 } },
    { name: "an unreadable root", patch: null },
  ])("retains mention gating for $name", async ({ patch }) => {
    const fixture = setup({ requireMentionInBotThreads: false });
    if (patch) {
      fixture.request.mockResolvedValue({ ...fixture.root, ...patch });
    } else {
      fixture.request.mockRejectedValue(new Error("Mattermost API 403 Forbidden"));
    }

    await fixture.receive();

    expect(dispatch).not.toHaveBeenCalled();
    expect(fixture.request).toHaveBeenCalledOnce();
  });

  it("keeps a strict bot thread closed when no mention detector is available", async () => {
    const fixture = setup({ requireMention: false, requireMentionInBotThreads: true }, "");

    await fixture.receive();

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("recovers room history for a new root turn through the real post handler", async () => {
    const fixture = setup({
      requireMention: false, historyLimit: 3, replyToMode: "all",
      referenceMedia: { enabled: false }, permalinkHydration: { enabled: false },
    });
    fixture.request.mockImplementation(async (endpoint: string) => {
      expect(endpoint).toBe("/channels/room/posts?per_page=4&before=new-root");
      return {
        order: ["earlier-root"],
        posts: {
          "earlier-root": {
            id: "earlier-root", channel_id: "room", user_id: "sender",
            create_at: 1, message: "Discussion before the restart",
          },
        },
      } as never;
    });
    await fixture.receive({ id: "new-root", root_id: "", create_at: 2, message: "@bot continue" });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]![1].ctxPayload).toMatchObject({
      MessageThreadId: "new-root",
      InboundHistory: [
        expect.objectContaining({ body: "Discussion before the restart", messageId: "earlier-root" }),
      ],
    });
    expect(fixture.request).toHaveBeenCalledOnce();
  });

  it("clears only selected posts when newer room messages arrive before a reply finishes", async () => {
    const fixture = setup({ historyLimit: 4, replyToMode: "off" });
    const receive = (id: string, create_at: number, message: string) =>
      fixture.receive({ id, root_id: "", create_at, message });
    await receive("earlier", 1, "earlier note");
    await receive("ahead", 3, "ahead of the request");
    await receive("request", 2, "@bot summarize");
    expect(dispatch).toHaveBeenCalledOnce();
    const turn = dispatch.mock.calls[0]![1];
    expect(turn.ctxPayload.InboundHistory).toEqual([
      expect.objectContaining({ messageId: "earlier" }),
    ]);
    await receive("later", 4, "during the reply");
    createChannelHistoryWindow({ historyMap: turn.channelHistories }).clear({
      historyKey: turn.historyKey,
      limit: turn.historyLimit,
      capturedEntries: turn.capturedHistory,
    });
    await receive("next", 5, "@bot summarize again");
    expect(dispatch.mock.calls[1]![1].ctxPayload.InboundHistory).toEqual([
      expect.objectContaining({ messageId: "ahead" }),
      expect.objectContaining({ messageId: "later" }),
    ]);
  });
});

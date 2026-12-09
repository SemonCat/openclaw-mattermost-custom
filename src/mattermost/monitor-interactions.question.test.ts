import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { resolveStableChannelMessageIngress } from "openclaw/plugin-sdk/channel-ingress-runtime";

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  createHandler: vi.fn(),
  createProcessor: vi.fn(),
  registerRoute: vi.fn(() => () => {}),
  resolveOption: vi.fn(),
  resolveAnswers: vi.fn(),
  questionRpc: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/question-gateway-runtime", () => ({
  questionGatewayRuntime: { resolveOption: mocks.resolveOption, resolveAnswers: mocks.resolveAnswers },
}));
vi.mock("./question-rpc.js", () => ({
  createMattermostQuestionRpc: () => mocks.questionRpc,
}));
vi.mock("./monitor-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./monitor-auth.js")>()),
  authorizeMattermostCommandInvocation: mocks.authorize,
}));
vi.mock("./interactions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./interactions.js")>()),
  createMattermostInteractionHandler: mocks.createHandler,
  createMattermostInteractionProcessor: mocks.createProcessor,
}));
vi.mock("./interaction-ingress.js", () => ({
  createMattermostInteractionIngressMonitor: () => ({
    admit: vi.fn(),
    stop: vi.fn(async () => {}),
  }),
}));
vi.mock("./runtime-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime-api.js")>()),
  registerPluginHttpRoute: mocks.registerRoute,
}));

import { registerMattermostInteractions } from "./monitor-interactions.js";
import { buildButtonProps, createMattermostInteractionProcessor, type MattermostValidatedInteraction } from "./interactions.js";
import { setMattermostRuntime } from "../runtime.js";
import { buildMattermostButtonInteractionMessageSid } from "./monitor-context.js";
import { buildMattermostQuestionFormButton, MATTERMOST_QUESTION_FORM_CALLBACK } from "./question-dialog.js";
import { observeMattermostServerVersion } from "./text-limits.js";

const QUESTION_ID = "ask_0123456789abcdef0123456789abcdef";
const cfg = {};
const resolveChannelInfo = vi.fn(async () => ({ id: "chan-1", type: "O" }));

type CapturedOptions = {
  handleInteraction?: (interaction: never) => Promise<{
    update?: { message: string; props?: Record<string, unknown> };
    ephemeral_text?: string;
  } | null>;
  authorizeButtonClick?: (interaction: never) => Promise<{
    ok: boolean;
    response?: { update?: unknown; ephemeral_text?: string };
  }>;
};

function captureOptions(
  handleModelPickerInteraction = vi.fn(async () => null),
  monitorOverrides: Record<string, unknown> = {},
): CapturedOptions {
  registerMattermostInteractions({
    monitor: {
      account: { accountId: "main", config: {} },
      cfg,
      client: {},
      core: {
        config: { current: () => cfg },
        channel: { commands: { shouldHandleTextCommands: () => true } },
      },
      pairing: { readAllowFromStore: async () => [] },
      resources: { resolveChannelInfo },
      runtime: { error: vi.fn(), log: vi.fn() },
      botUserId: "bot",
      ...monitorOverrides,
    },
    interactionPath: "/mattermost/interactions/main",
    interactionCallbackUrl: "https://gateway.example/mattermost/interactions/main",
    allowedSourceIps: ["127.0.0.1"],
    handleModelPickerInteraction,
  } as never);
  const options = mocks.createHandler.mock.calls[0]?.[0] as CapturedOptions | undefined;
  if (!options) {
    throw new Error("registration did not create interaction options");
  }
  return options;
}

function questionInteraction(context: Record<string, unknown>) {
  return {
    payload: {
      channel_id: "chan-1",
      post_id: "post-1",
      user_id: "user-1",
      user_name: "ada",
    },
    userName: "ada",
    actionId: "question-1",
    actionName: "production",
    originalMessage: "Which environment?",
    context,
    post: { id: "post-1", message: "Which environment?" },
  } as never;
}

const questionContext = {
  oc_question: true,
  question_id: QUESTION_ID,
  option_index: 1,
};

describe("Mattermost question interactions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createHandler.mockImplementation(() => async () => {});
    mocks.createProcessor.mockImplementation(() => vi.fn());
    mocks.resolveOption.mockResolvedValue({ status: "answered" });
    mocks.resolveAnswers.mockResolvedValue({ status: "answered" });
    mocks.authorize.mockResolvedValue({ ok: true, roomLabel: "#town-square" });
  });

  it("submits the offered option and retires the prompt", async () => {
    const handler = captureOptions().handleInteraction;
    expect(handler).toBeTypeOf("function");

    const response = await handler!(questionInteraction(questionContext));

    expect(mocks.resolveOption).toHaveBeenCalledWith(
      expect.objectContaining({
        questionId: QUESTION_ID,
        optionIndex: 1,
        version: 2,
        caller: { channelId: "mattermost", accountId: "main", senderId: "user-1" },
      }),
    );
    expect(response).toEqual({
      update: {
        message: "Which environment?",
        props: { attachments: [{ text: "✓ **production** selected by @ada" }] },
      },
      ephemeral_text: "Answer submitted.",
    });
  });

  it("keeps the question control available when the host denies answer ownership", async () => {
    mocks.resolveOption.mockResolvedValueOnce({ status: "denied" });
    const handler = captureOptions().handleInteraction!;

    expect(await handler(questionInteraction(questionContext))).toEqual({
      ephemeral_text: "OpenClaw ignored this action for #town-square.",
    });
    expect(mocks.resolveOption).toHaveBeenCalledOnce();
  });

  it("routes native forms through immediate and submission handlers without a second turn", async () => {
    const actual = await vi.importActual<typeof import("./interactions.js")>("./interactions.js");
    actual.setInteractionSecret("main", "token");
    const formCfg = { channels: { mattermost: {
      enabled: true, baseUrl: "https://monitor-forms.test", botToken: "token", replyToMode: "off",
    } } };
    observeMattermostServerVersion(formCfg.channels.mattermost.baseUrl, "12.0.0");
    const post = {
      id: "post-1", channel_id: "chan-1", user_id: "bot", message: "Features",
      props: buildButtonProps({
        accountId: "main", channelId: "chan-1", callbackUrl: "https://gateway/cb",
        buttons: [[buildMattermostQuestionFormButton(QUESTION_ID)]],
      }),
    };
    const question = {
      id: QUESTION_ID, sessionKey: "agent:main:mattermost:channel:chan-1",
      expiresAtMs: Date.now() + 60_000, status: "pending",
      questions: [{ questionId: "features", header: "Features", question: "Which?",
        options: [{ label: "A" }, { label: "B" }], multiSelect: true, isOther: true }],
    };
    mocks.questionRpc.mockImplementation(async (method) => {
      if (method === "question.get") return { question };
      throw new Error("Unexpected RPC method");
    });
    let opened: any;
    const request = vi.fn(async (path, init) => {
      if (path === "/posts/post-1") return post;
      if (path === "/users/user-1") return { id: "user-1", username: "ada" };
      if (path === "/actions/dialogs/open") { opened = JSON.parse(init.body); return {}; }
      throw new Error("Unexpected request");
    });
    const dispatch = vi.fn();
    captureOptions(undefined, {
      cfg: formCfg, client: { baseUrl: formCfg.channels.mattermost.baseUrl, request },
      core: { config: { current: () => formCfg }, channel: {
        commands: { shouldHandleTextCommands: () => true },
        routing: { resolveAgentRoute: () => ({ sessionKey: question.sessionKey, agentId: "main", accountId: "main" }) },
        inbound: { dispatch },
      } },
    });
    const options = mocks.createHandler.mock.calls[0][0];
    expect(await options.handleImmediateInteraction({
      payload: { user_id: "user-1", channel_id: "chan-1", post_id: "post-1", trigger_id: "trigger" },
      context: { oc_question_form: 1, question_id: QUESTION_ID }, post,
    })).toEqual({});
    expect(await options.handleDialogSubmission({
      type: "dialog_submission", callback_id: MATTERMOST_QUESTION_FORM_CALLBACK,
      state: opened.dialog.state, user_id: "user-1", channel_id: "chan-1",
      submission: { q0: ["v0", "v1"] },
    })).toEqual({ statusCode: 200, body: {} });
    expect(mocks.resolveAnswers).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      cfg: formCfg, questionId: QUESTION_ID, answers: { features: ["A", "B"] }, version: 2,
      caller: { channelId: "mattermost", accountId: "main", senderId: "user-1" },
      authorize: expect.any(Function),
    }));
    expect(mocks.questionRpc.mock.calls.every(([method]) => method !== "question.resolve")).toBe(true);
    expect(mocks.resolveOption).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("rechecks current authorization inside the Gateway resolution", async () => {
    const handler = captureOptions().handleInteraction!;
    await handler(questionInteraction(questionContext));

    const authorize = mocks.resolveOption.mock.calls[0]?.[0]?.authorize;
    expect(authorize).toBeTypeOf("function");
    await authorize();
    expect(mocks.authorize).toHaveBeenCalledTimes(2);
  });

  it("processes a question select once and never dispatches an extra turn on retired-control replay or a terminal question", async () => {
    captureOptions();
    const registered = mocks.createProcessor.mock.calls[0][0] as Parameters<typeof createMattermostInteractionProcessor>[0];
    const actual = await vi.importActual<typeof import("./interactions.js")>("./interactions.js");
    actual.setInteractionSecret("main", "test-question-select-secret");
    const enqueue = vi.fn();
    const dispatch = vi.fn();
    setMattermostRuntime({ system: { enqueueSystemEvent: enqueue } } as never);
    const props = buildButtonProps({
      accountId: "main", channelId: "chan-1", callbackUrl: "https://gateway.example/cb",
      buttons: [{
        id: "question-1", text: "Choose environment", type: "select", options: [
          { text: "production", value: "production", context: { ...questionContext, option_index: 0 } },
          { text: "staging", value: "staging", context: { ...questionContext, option_index: 1 } },
        ]
      }],
    })!;
    const action = (props.attachments as Array<{ actions: Array<{ integration: { context: Record<string, unknown> } }> }>)[0].actions[0];
    let post = { id: "post-1", channel_id: "chan-1", user_id: "bot", message: "Which environment?", props };
    const request = vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint === "/posts/post-1/patch" && init?.method === "PUT") {
        post = { ...post, ...JSON.parse(init.body as string) };
      }
      return post;
    });
    const interaction = {
      payload: { channel_id: "chan-1", post_id: "post-1", user_id: "user-1", user_name: "ada" },
      actionId: String(action.integration.context.action_id), actionName: "production", userName: "ada", originalMessage: post.message,
      context: { oc_select: true, selected_option: "production", select_nonce: action.integration.context.select_nonce },
      post,
    } as MattermostValidatedInteraction;
    const process = actual.createMattermostInteractionProcessor({
      ...registered, client: { request } as never, dispatchButtonClick: dispatch,
    });
    await process(interaction);
    expect(mocks.resolveOption).toHaveBeenCalledOnce();
    expect(mocks.resolveOption).toHaveBeenCalledWith(expect.objectContaining({ questionId: QUESTION_ID, optionIndex: 0 }));
    expect(post.props).toEqual({ attachments: [{ text: "✓ **production** selected by @ada" }] });
    await process(interaction); // durable retry after the first answer retired the control
    expect(mocks.resolveOption).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();

    // Another still-visible menu may refer to an already-terminal Gateway question.
    post = { ...post, props };
    mocks.resolveOption.mockResolvedValue({ status: "already-terminal" });
    await process(interaction);
    expect(request).toHaveBeenLastCalledWith("/posts/ephemeral", expect.objectContaining({ body: expect.stringContaining("already answered") }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("keeps the prompt when policy denies or the question is terminal", async () => {
    mocks.authorize.mockResolvedValueOnce({ ok: false, roomLabel: "#town-square" });
    const denied = await captureOptions().handleInteraction!(questionInteraction(questionContext));
    expect(denied).toEqual({ ephemeral_text: "OpenClaw ignored this action for #town-square." });
    expect(mocks.resolveOption).not.toHaveBeenCalled();

    mocks.authorize.mockResolvedValue({ ok: true, roomLabel: "#town-square" });
    mocks.resolveOption.mockResolvedValue({ status: "already-terminal" });
    const terminal = await captureOptions().handleInteraction!(questionInteraction(questionContext));
    expect(terminal).toEqual({ ephemeral_text: "This question was already answered." });
  });

  it("does not mutate the post when transport authorization refuses a click", async () => {
    mocks.authorize.mockResolvedValue({ ok: false, roomLabel: "#town-square" });
    const authorize = captureOptions().authorizeButtonClick!;

    const response = await authorize({
      payload: { channel_id: "chan-1", user_id: "mallory", user_name: "mallory" },
      post: { id: "post-1", message: "Which environment?", props: { attachments: [] } },
    } as never);

    expect(response).toEqual({
      ok: false,
      response: { ephemeral_text: "OpenClaw ignored this action for #town-square." },
    });
  });

  it("delegates unrelated clicks to the model picker", async () => {
    const picker = vi.fn(async () => ({ ephemeral_text: "picker" }));
    const response = await captureOptions(picker).handleInteraction!(
      questionInteraction({ callback_data: "models" }),
    );

    expect(mocks.resolveOption).not.toHaveBeenCalled();
    expect(picker).toHaveBeenCalledOnce();
    expect(response).toEqual({ ephemeral_text: "picker" });
  });

  it("consumes an expired durable Stop callback without starting a new agent turn", async () => {
    captureOptions();
    const registered = mocks.createProcessor.mock.calls[0][0] as Parameters<typeof createMattermostInteractionProcessor>[0];
    const actual = await vi.importActual<typeof import("./interactions.js")>("./interactions.js");
    const enqueue = vi.fn();
    const dispatch = vi.fn();
    const request = vi.fn(async () => ({}));
    setMattermostRuntime({ system: { enqueueSystemEvent: enqueue } } as never);
    const process = actual.createMattermostInteractionProcessor({
      ...registered, client: { request } as never, dispatchButtonClick: dispatch,
    });
    await process(questionInteraction({ openclaw_preview_stop: "expired-runtime-token" }));
    expect(request).toHaveBeenCalledWith("/posts/ephemeral", expect.objectContaining({
      body: expect.stringContaining("This Stop button has expired."),
    }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(mocks.resolveOption).not.toHaveBeenCalled();
  });

  it.each(["menu", "callback"])("dispatches slash-shaped %s values as prose with the configured prompt and empty skill filter", async kind => {
    const channelCfg = { channels: { mattermost: { groups: { "chan-1": { systemPrompt: "Configured instructions", skills: [] } } } } };
    const dispatch = vi.fn(async (_params: { ctxPayload: Record<string, unknown>; replyOptions: { skillFilter?: string[] } }) => { });
    captureOptions(undefined, {
      cfg: channelCfg,
      core: {
        config: { current: () => channelCfg }, channel: {
          commands: { shouldHandleTextCommands: () => true },
          routing: { resolveAgentRoute: () => ({ agentId: "main", accountId: "main", sessionKey: "agent:main:mattermost:chan-1" }) },
          text: { resolveTextChunkLimit: () => 4000, resolveMarkdownTableMode: () => "off" },
          inbound: { dispatch },
        }
      },
    });
    const registered = mocks.createProcessor.mock.calls[0][0] as Parameters<typeof createMattermostInteractionProcessor>[0];
    await registered.dispatchButtonClick!({
      channelId: "chan-1", userId: "user-1", userName: "ada", actionId: "select0",
      actionName: "Review",
      ...(kind === "menu" ? { selectedValue: "/skill code-review" } : { callbackValue: "/skill code-review" }),
      postId: "post-1",
      post: { id: "post-1", root_id: "root-1" },
    });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0][0]).toMatchObject({
      ctxPayload: { GroupSystemPrompt: "Configured instructions", CommandAuthorized: false, MessageThreadId: "root-1" },
      replyOptions: { skillFilter: [] },
    });
    expect(dispatch.mock.calls[0][0].ctxPayload.CommandBody).toMatch(kind === "menu" ? /^\[Menu selection:/ : /^\[Button callback:/);
    expect(dispatch.mock.calls[0][0].ctxPayload.CommandBody).toContain('"/skill code-review"');
    expect(mocks.resolveOption).not.toHaveBeenCalled();
  });

  it.each([true, false])("preserves durable button command access (%s) with no command text", async (authorized) => {
    const actual = await vi.importActual<typeof import("./interactions.js")>("./interactions.js");
    const auth = await vi.importActual<typeof import("./monitor-auth.js")>("./monitor-auth.js");
    mocks.authorize.mockImplementationOnce(auth.authorizeMattermostCommandInvocation);
    actual.setInteractionSecret("main", "test-durable-button-secret");
    const channelCfg = {
      channels: { mattermost: {
        groupPolicy: "open",
        groupAllowFrom: [authorized ? "user-1" : "user-2"],
        replyToMode: "all",
      } },
    };
    const props = buildButtonProps({
      accountId: "main", channelId: "chan-1", callbackUrl: "https://gateway.example/cb",
      buttons: [{ id: "review", text: "Review", context: { oc_callback: 1, callback_data: "/skill code-review" } }],
    })!;
    const action = (props.attachments as Array<{
      actions: Array<{ id: string; integration: { context: Record<string, unknown> } }>;
    }>)[0].actions[0];
    const post = { id: "post-1", channel_id: "chan-1", user_id: "bot", root_id: "root-1", props };
    const { _token: _token, ...context } = action.integration.context;
    const resolveStable = vi.fn(resolveStableChannelMessageIngress);
    const buildContext = vi.fn(buildChannelInboundEventContext);
    const dispatch = vi.fn(async () => {});
    const enqueueSystemEvent = vi.fn();
    const request = vi.fn(async () => post);
    setMattermostRuntime({ system: { enqueueSystemEvent } } as never);
    captureOptions(undefined, {
      cfg: channelCfg,
      account: { accountId: "main", config: { groupPolicy: "open", replyToMode: "all" } },
      client: { request },
      core: {
        config: { current: () => channelCfg },
        channel: {
          commands: { shouldHandleTextCommands: () => true },
          routing: { resolveAgentRoute: () => ({
            agentId: "main", accountId: "main", sessionKey: "agent:main:mattermost:chan-1",
          }) },
          text: { resolveTextChunkLimit: () => 4000, resolveMarkdownTableMode: () => "off" },
          inbound: { dispatch, buildContext, ingress: { resolveStable } },
        },
      },
    });
    const interaction = {
      payload: { channel_id: "chan-1", post_id: "post-1", user_id: "user-1" },
      userName: "ada",
      actionId: action.id,
      actionName: "Review",
      originalMessage: "Proceed?",
      context,
      post,
    } satisfies MattermostValidatedInteraction;
    await actual.createMattermostInteractionProcessor(mocks.createProcessor.mock.calls[0][0])(interaction);

    const messageId = buildMattermostButtonInteractionMessageSid({ postId: "post-1", actionId: action.id });
    expect(request).toHaveBeenCalledExactlyOnceWith("/posts/post-1");
    expect(mocks.authorize).toHaveBeenCalledOnce();
    expect(resolveStable).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      subject: expect.objectContaining({ stableId: "user-1" }),
      conversation: expect.objectContaining({ id: "chan-1", threadId: "root-1" }),
      contextBinding: {
        agentId: "main",
        sessionKey: "agent:main:mattermost:chan-1:thread:root-1",
        messageId,
        nativeChannelId: "chan-1",
        inboundEventKind: "user_request",
      },
    }));
    const channelIngress = await resolveStable.mock.results[0]?.value;
    expect(channelIngress?.commandAccess.authorized).toBe(authorized);
    expect(buildContext).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      messageId,
      channelIngress,
    }));
    expect(enqueueSystemEvent).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({
      sessionKey: "agent:main:mattermost:chan-1:thread:root-1",
    }));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ctxPayload: expect.objectContaining({
        MessageSid: messageId,
        MessageThreadId: "root-1",
        CommandAuthorized: authorized,
        CommandBody: "",
        BodyForCommands: "",
        commandText: "",
        CommandTurn: expect.objectContaining({ source: "message", body: "" }),
        BodyForAgent: '[Button callback: user @ada selected "Review"; callback data "/skill code-review"]',
      }),
    }));
  });

  it("rejects an agent callback after the account is disabled", async () => {
    const disabled = { channels: { mattermost: { enabled: false } } };
    const options = captureOptions(undefined, {
      cfg: disabled,
      core: { config: { current: () => disabled } },
    });
    expect(await options.authorizeButtonClick!({
      payload: { channel_id: "chan-1", user_id: "user-1", context: { oc_callback: 1 } },
    } as never)).toMatchObject({ ok: false });
  });
});

it.each(["bot", "foreign", undefined])(
  "preserves generic interaction routing without retired origin metadata for author %s",
  async (author) => {
    vi.clearAllMocks();
    mocks.createHandler.mockImplementation(() => async () => {});
    mocks.createProcessor.mockImplementation(() => vi.fn());
    const dispatch = vi.fn(async () => {});
    const postId = "a".repeat(26);
    const rootId = "b".repeat(26);
    captureOptions(undefined, {
      account: { accountId: "main", baseUrl: "https://chat.example/mm", config: {} },
      logVerboseMessage: vi.fn(),
      logDebugMessage: vi.fn(),
      core: {
        config: { current: () => cfg },
        channel: {
          commands: { shouldHandleTextCommands: () => true },
          routing: {
            resolveAgentRoute: () => ({
              sessionKey: "agent:main:mattermost:channel:chan-1",
              accountId: "main",
              agentId: "main",
            }),
          },
          text: { resolveTextChunkLimit: () => 4000, resolveMarkdownTableMode: () => "off" },
          inbound: { dispatch },
        },
      },
    });
    const options = mocks.createHandler.mock.calls[0]![0];
    await options.dispatchButtonClick({
      channelId: "chan-1",
      userId: "user-1",
      userName: "ada",
      actionId: "custom",
      actionName: "Continue",
      postId,
      post: { id: postId, channel_id: "chan-1", user_id: author, root_id: rootId },
    });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        ctxPayload: expect.objectContaining({
          MessageSid: `interaction:${postId}:custom`,
          NativeChannelId: "chan-1",
          MessageThreadId: rootId,
        }),
      }),
    );
    expect(dispatch.mock.calls[0][0].ctxPayload).not.toHaveProperty("ConversationLink");
  },
);

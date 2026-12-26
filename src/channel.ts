// Mattermost plugin module implements channel behavior.
import {
  jsonResult,
  readPositiveIntegerParam,
  readStringParam,
  withNormalizedTimestamp,
} from "openclaw/plugin-sdk/channel-actions";
import type {
  ChannelMessageActionAdapter,
  ChannelMessageActionName,
  ChannelMessageToolDiscovery,
  ChannelThreadingContext,
  ChannelThreadingToolContext,
  ChannelToolSend,
} from "openclaw/plugin-sdk/channel-contract";
import { createChatChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { identityEntryAuthenticationClassifier } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { createChannelMessageAdapterFromOutbound } from "openclaw/plugin-sdk/channel-outbound";
import { createLoggedPairingApprovalNotifier } from "openclaw/plugin-sdk/channel-pairing";
import { createRestrictSendersChannelSecurity } from "openclaw/plugin-sdk/channel-policy";
import {
  attachChannelToResult,
  createAttachedChannelResultAdapter,
  type ChannelOutboundAdapter,
} from "openclaw/plugin-sdk/channel-send-result";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createChannelDirectoryAdapter } from "openclaw/plugin-sdk/directory-runtime";
import { buildPassiveProbedChannelStatusSummary } from "openclaw/plugin-sdk/extension-shared";
import {
  type MessagePresentation,
  resolveMessagePresentationButtonAction,
} from "openclaw/plugin-sdk/interactive-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import { chunkMarkdownTextWithMode } from "openclaw/plugin-sdk/reply-chunking";
import { resolvePayloadMediaUrls, sendTextMediaPayload } from "openclaw/plugin-sdk/reply-payload";
import { isPrivateNetworkOptInEnabled } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { sanitizeAssistantVisibleText } from "openclaw/plugin-sdk/text-chunking";
import { mattermostApprovalCapability } from "./approval-native.js";
import { createAccountStatusSink, DEFAULT_ACCOUNT_ID, type ChannelPlugin } from "./channel-api.js";
import {
  describeMattermostAccount,
  mattermostConfigAdapter,
  mattermostMeta as meta,
  normalizeMattermostAllowEntry as normalizeAllowEntry,
  resolveMattermostGatewayAuthBypassPaths,
} from "./channel-config-shared.js";
import { MattermostChannelConfigSchema } from "./config-surface.js";
import { mattermostDoctor } from "./doctor.js";
import { resolveMattermostGroupRequireMention } from "./group-mentions.js";
import {
  inspectMattermostAccount,
  isMattermostConfigured,
  listMattermostAccountIds,
  resolveDefaultMattermostAccountId,
  resolveMattermostAccount,
  resolveMattermostReplyToMode,
  type ResolvedMattermostAccount,
} from "./mattermost/accounts.js";
import { normalizeMattermostEmojiName } from "./mattermost/emoji.js";
import { mattermostIngressIdentity } from "./mattermost/ingress-identity.js";
import { stripMattermostLocalFileLinks } from "./mattermost/local-file-links.js";
import { MATTERMOST_LEGACY_TEXT_LIMIT, resolveMattermostTextLimit } from "./mattermost/text-limits.js";
import type { MattermostSendResult } from "./mattermost/send.js";
import {
  looksLikeMattermostTargetId,
  normalizeMattermostMessagingTarget,
  requiresMattermostMediaUpload,
  resolveMattermostPresentation,
} from "./normalize.js";
import { collectRuntimeConfigAssignments, secretTargetRegistryEntries } from "./secret-contract.js";
import { resolveMattermostOutboundSessionRoute } from "./session-route.js";
import { mattermostSetupContract } from "./setup-core.js";
import { mattermostSetupWizard } from "./setup-surface.js";
import type { MattermostConfig } from "./types.js";

const loadMattermostChannelRuntime = createLazyRuntimeModule(() => import("./channel.runtime.js"));

const MATTERMOST_PRESENTATION_CAPABILITIES = {
  supported: true,
  buttons: true,
  selects: true,
  context: true,
  divider: false,
  limits: {
    text: {
      markdownDialect: "markdown",
    },
  },
} satisfies ChannelOutboundAdapter["presentationCapabilities"];

function hasMattermostPresentationNavigation(presentation: MessagePresentation): boolean {
  return presentation.blocks.some(
    (block) =>
      block.type === "buttons" &&
      block.buttons.some((button) => {
        const action = resolveMessagePresentationButtonAction(button);
        return action?.type === "url" || (action?.type === "web-app" && Boolean(action.url));
      }),
  );
}

function readMattermostPayloadData(payload: {
  channelData?: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  const data = payload.channelData?.mattermost;
  return data && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : undefined;
}

function readMattermostPresentationButtons(payload: {
  channelData?: Record<string, unknown>;
}): Array<unknown> | undefined {
  const buttons = readMattermostPayloadData(payload)?.presentationButtons;
  return Array.isArray(buttons) ? buttons : undefined;
}

type MattermostDirectoryListParams = Parameters<
  NonNullable<NonNullable<ChannelPlugin["directory"]>["listGroups"]>
>[0];

const mattermostSecurityAdapter = createRestrictSendersChannelSecurity<ResolvedMattermostAccount>({
  channelKey: "mattermost",
  resolveDmPolicy: (account) => account.config.dmPolicy,
  resolveDmAllowFrom: (account) => account.config.allowFrom,
  resolveGroupPolicy: (account) => account.config.groupPolicy,
  surface: "Mattermost channels",
  openScope: "any member",
  groupPolicyPath: "channels.mattermost.groupPolicy",
  groupAllowFromPath: "channels.mattermost.groupAllowFrom",
  policyPathSuffix: "dmPolicy",
  classifyEntryAuthentication: identityEntryAuthenticationClassifier(mattermostIngressIdentity),
  normalizeDmEntry: (raw) => normalizeAllowEntry(raw),
});

function describeMattermostMessageTool({
  cfg,
  accountId,
}: Parameters<
  NonNullable<ChannelMessageActionAdapter["describeMessageTool"]>
>[0]): ChannelMessageToolDiscovery {
  const enabledAccounts = (
    accountId
      ? [inspectMattermostAccount({ cfg, accountId })]
      : listMattermostAccountIds(cfg).map((listedAccountId) =>
          inspectMattermostAccount({ cfg, accountId: listedAccountId }),
        )
  )
    .filter((account) => account.enabled)
    .filter((account) => Boolean(account.botToken?.trim() && account.baseUrl?.trim()));

  const actions: ChannelMessageActionName[] = [];

  if (enabledAccounts.length > 0) {
    actions.push("send", "channel-create");
  }

  const actionsConfig = cfg.channels?.mattermost?.actions as MattermostActionToggles | undefined;
  const baseMessages = actionsConfig?.messages;
  const baseReactions = actionsConfig?.reactions;
  const hasReactionCapableAccount = enabledAccounts.some((account) => {
    const accountActions = account.config.actions as MattermostActionToggles | undefined;
    return accountActions?.reactions ?? baseReactions ?? true;
  });
  if (hasReactionCapableAccount) {
    actions.push("react");
    actions.push("reactions");
  }
  const hasMessageCapableAccount = enabledAccounts.some(
    (account) => account.config.actions?.messages ?? baseMessages ?? false,
  );
  if (hasMessageCapableAccount) {
    actions.push("read");
  }
  if (
    enabledAccounts.some(
      (account) => account.config.actions?.downloadFiles ?? actionsConfig?.downloadFiles ?? true,
    )
  ) {
    actions.push("download-file");
  }
  if (enabledAccounts.some((account) => account.config.actions?.search ?? actionsConfig?.search ?? true)) {
    actions.push("search");
  }
  const hasActionCapableAccount = (key: "edit" | "delete" | "pins") =>
    enabledAccounts.some((account) => {
      const accountActions = account.config.actions as MattermostActionToggles | undefined;
      return accountActions?.[key] ?? actionsConfig?.[key] ?? true;
    });
  if (hasActionCapableAccount("edit")) {
    actions.push("edit");
  }
  if (hasActionCapableAccount("delete")) {
    actions.push("delete");
  }
  if (hasActionCapableAccount("pins")) {
    actions.push("pin", "unpin", "list-pins");
  }

  return {
    actions,
    capabilities: enabledAccounts.length > 0 ? ["presentation"] : [],
    ...(actions.includes("send")
      ? {
          schema: [
            {
              properties: {
                quotePostId: {
                  type: "string",
                  description:
                    "Mattermost post ID to quote in the current channel and thread. " +
                    "Keep threadId as the thread root, not the quoted reply ID.",
                },
              },
              actions: ["send"],
              visibility: "current-channel",
            },
            ...(actions.includes("download-file")
              ? [
                  {
                    properties: {
                      fileId: {
                        type: "string",
                        description:
                          "Mattermost file ID from the attachment metadata of the post to download.",
                      },
                      postId: {
                        type: "string",
                        description:
                          "Mattermost post ID that currently owns the file. Required together with fileId.",
                      },
                      messageId: {
                        type: "string",
                        description: "Alias for postId for download-file.",
                      },
                    },
                    actions: ["download-file"],
                    visibility: "current-channel",
                  },
                ]
              : []),
          ] as never,
        }
      : {}),
  };
}

type MattermostActionToggles = NonNullable<MattermostConfig["actions"]>;

function resolveMattermostActionAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): {
  resolvedAccountId: string;
  account: ResolvedMattermostAccount;
  channelActions?: MattermostActionToggles;
} {
  const resolvedAccountId = params.accountId ?? resolveDefaultMattermostAccountId(params.cfg);
  const account = resolveMattermostAccount({ cfg: params.cfg, accountId: resolvedAccountId });
  if (!account.enabled) {
    throw new Error(`Mattermost account "${resolvedAccountId}" is disabled`);
  }
  return {
    resolvedAccountId,
    account,
    channelActions: (params.cfg.channels?.mattermost as MattermostConfig | undefined)?.actions,
  };
}

function isMattermostActionEnabled(params: {
  account: ResolvedMattermostAccount;
  channelActions?: MattermostActionToggles;
  key: keyof MattermostActionToggles;
  defaultValue: boolean;
}): boolean {
  return (
    params.account.config.actions?.[params.key] ??
    params.channelActions?.[params.key] ??
    params.defaultValue
  );
}

function hasConfiguredMattermostDirectoryAccount({
  cfg,
  accountId,
}: Pick<MattermostDirectoryListParams, "cfg" | "accountId">): boolean {
  const accounts = accountId
    ? [inspectMattermostAccount({ cfg, accountId })]
    : listMattermostAccountIds(cfg).map((listedAccountId) =>
        inspectMattermostAccount({ cfg, accountId: listedAccountId }),
      );
  return accounts.some((account) =>
    Boolean(account.enabled && account.botToken?.trim() && account.baseUrl?.trim()),
  );
}

function extractMattermostToolSend(args: Record<string, unknown>): ChannelToolSend | null {
  if (normalizeOptionalString(args.action) !== "send") {
    return null;
  }
  const to = normalizeOptionalString(args.to) ?? normalizeOptionalString(args.target);
  if (!to) {
    return null;
  }
  const threadId =
    normalizeOptionalString(args.threadId) ??
    normalizeOptionalString(args.replyToId) ??
    normalizeOptionalString(args.replyTo);
  const threadSuppressed = args.topLevel === true || args.threadId === null;
  return {
    to,
    accountId: normalizeOptionalString(args.accountId),
    ...(threadId ? { threadId } : {}),
    ...(!threadId && !threadSuppressed ? { threadImplicit: true } : {}),
    ...(threadSuppressed ? { threadSuppressed: true } : {}),
  };
}

function extractMattermostToolSendResult(
  result: unknown,
  send: ChannelToolSend,
): ChannelToolSend | null {
  if (!result || typeof result !== "object") {
    return null;
  }
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object") {
    return null;
  }
  const toolSend = (details as { toolSend?: unknown }).toolSend;
  if (!toolSend || typeof toolSend !== "object") {
    return null;
  }
  const record = toolSend as Record<string, unknown>;
  const to = normalizeOptionalString(record.to);
  if (!to) {
    return null;
  }
  const threadId = normalizeOptionalString(record.threadId);
  const originalTarget = normalizeOptionalString(send.to);
  const preserveOriginalTarget =
    originalTarget?.startsWith("user:") === true || originalTarget?.startsWith("@") === true;
  return {
    to: preserveOriginalTarget ? originalTarget : to,
    ...(threadId ? { threadId } : {}),
  };
}

function resolveMattermostAutoThreadId(params: {
  to: string;
  replyToId?: string | null;
  toolContext?: {
    currentChannelId?: string;
    currentThreadTs?: string;
    currentMessageId?: string | number;
    replyToMode?: "off" | "first" | "all" | "batched";
    hasRepliedRef?: { value: boolean };
  };
}): string | undefined {
  const replyToId = normalizeOptionalString(params.replyToId);
  const context = params.toolContext;
  const currentThreadId = normalizeOptionalString(context?.currentThreadTs);
  const currentMessageId =
    typeof context?.currentMessageId === "number"
      ? String(context.currentMessageId)
      : normalizeOptionalString(context?.currentMessageId);
  const currentTarget = normalizeMattermostThreadTarget(context?.currentChannelId);
  if (currentThreadId && currentTarget === normalizeMattermostThreadTarget(params.to)) {
    if (replyToId === currentMessageId) {
      return currentThreadId;
    }
    if (!replyToId) {
      const replyToMode = context?.replyToMode;
      const canInheritThread =
        replyToMode === "all" ||
        (replyToMode === "first" && context?.hasRepliedRef?.value !== true);
      return canInheritThread ? currentThreadId : undefined;
    }
  }
  return replyToId;
}

const MATTERMOST_NATIVE_ID_PATTERN = /^[a-z0-9]{26}$/i;

function normalizeMattermostThreadTarget(raw: string | undefined): string | undefined {
  const normalized = raw ? normalizeMattermostMessagingTarget(raw) : undefined;
  if (normalized) {
    return normalized;
  }
  const trimmed = normalizeOptionalString(raw);
  return trimmed && MATTERMOST_NATIVE_ID_PATTERN.test(trimmed) ? `channel:${trimmed}` : undefined;
}

function matchesMattermostToolContextTarget(params: {
  target: string;
  toolContext: ChannelThreadingToolContext;
}): boolean {
  const target = normalizeMattermostThreadTarget(params.target);
  if (!target) {
    return false;
  }
  return [params.toolContext.currentChannelId, params.toolContext.currentMessagingTarget].some(
    (currentTarget) => normalizeMattermostThreadTarget(currentTarget) === target,
  );
}

function normalizeMattermostThreadId(value: string | number | undefined): string | undefined {
  return typeof value === "number" ? String(value) : normalizeOptionalString(value);
}

function buildMattermostThreadingToolContext(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  context: ChannelThreadingContext;
  hasRepliedRef?: { value: boolean };
}): ChannelThreadingToolContext {
  const account = resolveMattermostAccount({
    cfg: params.cfg,
    accountId: params.accountId ?? resolveDefaultMattermostAccountId(params.cfg),
  });
  const chatType =
    params.context.ChatType === "direct" ||
    params.context.ChatType === "group" ||
    params.context.ChatType === "channel"
      ? params.context.ChatType
      : "channel";
  const configuredReplyToMode = resolveMattermostReplyToMode(account, chatType);
  const currentThreadTs =
    normalizeMattermostThreadId(params.context.MessageThreadId) ??
    normalizeMattermostThreadId(params.context.TransportThreadId) ??
    normalizeOptionalString(params.context.ReplyToId);
  const currentMessageId = normalizeMattermostThreadId(params.context.CurrentMessageId);
  const hasExistingThread =
    Boolean(currentThreadTs) && (!currentMessageId || currentThreadTs !== currentMessageId);
  const currentChannelId = params.context.To
    ? normalizeMattermostMessagingTarget(params.context.To)
    : undefined;
  return {
    currentChannelId,
    currentThreadTs,
    // An explicit undefined suppresses the host's fallback to synthetic turn IDs.
    currentMessageId:
      currentMessageId && MATTERMOST_NATIVE_ID_PATTERN.test(currentMessageId)
        ? currentMessageId
        : undefined,
    replyToMode: hasExistingThread ? "all" : configuredReplyToMode,
    hasRepliedRef: params.hasRepliedRef,
    sameChannelThreadRequired: Boolean(currentThreadTs),
  };
}

async function listMattermostDirectoryGroups(params: MattermostDirectoryListParams) {
  if (!hasConfiguredMattermostDirectoryAccount(params)) {
    return [];
  }
  return (await loadMattermostChannelRuntime()).listMattermostDirectoryGroups(params);
}

async function listMattermostDirectoryPeers(params: MattermostDirectoryListParams) {
  if (!hasConfiguredMattermostDirectoryAccount(params)) {
    return [];
  }
  return (await loadMattermostChannelRuntime()).listMattermostDirectoryPeers(params);
}

const mattermostMessageActions: ChannelMessageActionAdapter = {
  providerOwnedReadGates: ["read", "download-file"],
  readAuthorityActions: ["read"],
  requiresTrustedRequesterSender: ({ action }) => action === "download-file" || action === "channel-create",
  describeMessageTool: describeMattermostMessageTool,
  extractToolSend: ({ args }) => extractMattermostToolSend(args),
  extractToolSendResult: ({ result, send }) => extractMattermostToolSendResult(result, send),
  prepareSendPayload: async ({ ctx, to, payload, replyToId, threadId }) => {
    if (ctx.action !== "send") {
      return null;
    }
    const mediaUrls = resolveMattermostSendAttachmentMedia(ctx.params);
    const attachmentText =
      typeof ctx.params.attachmentText === "string" ? ctx.params.attachmentText : undefined;
    const existingMattermostData = readMattermostPayloadData(payload);
    const quote =
      ctx.params.quotePostId === undefined
        ? undefined
        : await (await import("./mattermost/quote.js")).prepareMattermostPostQuote({
            ctx,
            to,
            postId: ctx.params.quotePostId,
            replyToId,
            threadId,
          });
    return {
      ...payload,
      ...(quote ? { text: [quote, payload.text].filter(Boolean).join("\n\n") } : {}),
      ...(mediaUrls.length ? { mediaUrl: mediaUrls[0], mediaUrls } : {}),
      ...(attachmentText !== undefined || payload.presentation
        ? {
            channelData: {
              ...payload.channelData,
              mattermost: {
                ...existingMattermostData,
                ...(attachmentText !== undefined ? { attachmentText } : {}),
                ...(payload.presentation ? { typedCallbackOwner: "agent" } : {}),
              },
            },
          }
        : {}),
    };
  },
  supportsAction: ({ action }) => {
    return [
      "react",
      "reactions",
      "read",
      "search",
      "download-file",
      "channel-create",
      "edit",
      "delete",
      "pin",
      "unpin",
      "list-pins",
    ].includes(action);
  },
  handleAction: async ({
    action,
    params,
    cfg,
    accountId,
    conversationReadOrigin,
    requesterAccountId,
    toolContext,
    requesterSenderId,
    assertDirectAdapterHandoff,
  }) => {
    if (action === "channel-create") {
      if (params.teamId != null && (typeof params.teamId !== "string" || !params.teamId.trim())) {
        throw new Error("Mattermost channel-create requires a valid teamId when one is supplied.");
      }
      if (params.channelType != null) {
        throw new Error("Mattermost channel-create creates private channels. Omit channelType.");
      }
      const { createMattermostChannelForRequester } = await import("./mattermost/channel-create.js");
      return jsonResult(await createMattermostChannelForRequester({
        cfg,
        accountId: accountId ?? resolveDefaultMattermostAccountId(cfg),
        requesterAccountId,
        requesterSenderId,
        toolContext,
        name: readStringParam(params, "name", { required: true }),
        teamId: readStringParam(params, "teamId"),
        assertCurrent: assertDirectAdapterHandoff,
      }));
    }
    if (action === "download-file") {
      const resolvedAccountId = accountId ?? resolveDefaultMattermostAccountId(cfg);
      const account = resolveMattermostAccount({ cfg, accountId: resolvedAccountId });
      const mattermostConfig = cfg.channels?.mattermost as MattermostConfig | undefined;
      const filesEnabled =
        account.config.actions?.downloadFiles ??
        mattermostConfig?.actions?.downloadFiles ??
        true;
      if (!filesEnabled) {
        throw new Error("Mattermost attachment downloads are disabled in config");
      }
      const postId =
        readStringParam(params, "postId") ??
        readStringParam(params, "messageId") ??
        readStringParam(params, "message_id");
      if (!postId) {
        throw new Error("Mattermost download-file requires postId and fileId.");
      }
      const fileId = readStringParam(params, "fileId", { required: true });
      const authorizedTarget = normalizeOptionalString(
        readStringParam(params, "to") ?? readStringParam(params, "channelId"),
      );
      return await (
        await loadMattermostChannelRuntime()
      ).downloadMattermostPostAttachment({
        cfg,
        accountId: resolvedAccountId,
        requesterAccountId,
        requesterSenderId,
        conversationReadOrigin,
        toolContext,
        postId,
        fileId,
        authorizedTarget,
        assertCurrent: assertDirectAdapterHandoff,
      });
    }

    if (action === "reactions") {
      const { resolvedAccountId, account, channelActions } = resolveMattermostActionAccount({
        cfg,
        accountId,
      });
      if (
        !isMattermostActionEnabled({
          account,
          channelActions,
          key: "reactions",
          defaultValue: true,
        })
      ) {
        throw new Error("Mattermost reactions actions are disabled in config");
      }
      const postId = readStringParam(params, "messageId") ?? readStringParam(params, "postId");
      if (!postId) {
        throw new Error("Mattermost reactions requires messageId (post id).");
      }
      const reactions = await (
        await loadMattermostChannelRuntime()
      ).listMattermostMessageReactionsAction({
        cfg,
        postId,
        accountId: resolvedAccountId,
        authorizedTarget: normalizeOptionalString(params.to),
        conversationReadOrigin,
      });
      return jsonResult({ ok: true, postId, reactions });
    }

    if (action === "edit" || action === "delete" || action === "pin" || action === "unpin") {
      const { resolvedAccountId, account, channelActions } = resolveMattermostActionAccount({
        cfg,
        accountId,
      });
      const toggle: keyof MattermostActionToggles =
        action === "pin" || action === "unpin" ? "pins" : action;
      if (!isMattermostActionEnabled({ account, channelActions, key: toggle, defaultValue: true })) {
        throw new Error(`Mattermost ${toggle} actions are disabled in config`);
      }
      const postId = readStringParam(params, "messageId") ?? readStringParam(params, "postId");
      if (!postId) {
        throw new Error(`Mattermost ${action} requires messageId (post id).`);
      }
      const common = {
        cfg,
        postId,
        accountId: resolvedAccountId,
        authorizedTarget: normalizeOptionalString(params.to),
        conversationReadOrigin,
      };
      const runtime = await loadMattermostChannelRuntime();
      if (action === "edit") {
        const message = readStringParam(params, "message") ?? readStringParam(params, "content");
        if (!message) {
          throw new Error("Mattermost edit requires message or content.");
        }
        const post = await runtime.editMattermostMessageAction({
          ...common, message,
          ...(params.presentation !== undefined ? { presentation: params.presentation } : {}),
        });
        return jsonResult({ ok: true, post });
      }
      if (action === "delete") {
        await runtime.deleteMattermostMessageAction(common);
        return jsonResult({ ok: true, postId });
      }
      const pinned = action === "pin";
      await runtime.setMattermostMessagePinnedAction({ ...common, pinned });
      return jsonResult({ ok: true, postId, pinned });
    }

    if (action === "list-pins") {
      const { resolvedAccountId, account, channelActions } = resolveMattermostActionAccount({
        cfg,
        accountId,
      });
      if (!isMattermostActionEnabled({ account, channelActions, key: "pins", defaultValue: true })) {
        throw new Error("Mattermost pins actions are disabled in config");
      }
      const authorizedTarget = normalizeOptionalString(params.to);
      const channelId =
        readStringParam(params, "channelId") ??
        (authorizedTarget?.startsWith("channel:")
          ? authorizedTarget.slice("channel:".length)
          : undefined);
      if (!channelId) {
        throw new Error("Mattermost list-pins requires channelId or a channel target.");
      }
      const posts = await (
        await loadMattermostChannelRuntime()
      ).listMattermostPinnedMessagesAction({
        cfg,
        channelId,
        accountId: resolvedAccountId,
        authorizedTarget,
        conversationReadOrigin,
      });
      return jsonResult({ ok: true, channelId, posts });
    }

    if (action === "search") {
      const { resolvedAccountId, account, channelActions } = resolveMattermostActionAccount({ cfg, accountId });
      if (!isMattermostActionEnabled({ account, channelActions, key: "search", defaultValue: true })) {
        throw new Error("Mattermost message search is disabled in config");
      }
      const rawTarget = readStringParam(params, "to") ?? readStringParam(params, "channelId") ??
        readStringParam(params, "target") ?? normalizeOptionalString(toolContext?.currentChannelId);
      if (!rawTarget) throw new Error("Mattermost search requires one channel target.");
      const normalized = normalizeMattermostMessagingTarget(rawTarget);
      const channelId = normalized?.startsWith("channel:") ? normalized.slice(8) : !rawTarget.includes(":") ? rawTarget : "";
      if (!channelId) throw new Error("Mattermost search requires one channel target.");
      const result = await (await loadMattermostChannelRuntime()).searchMattermostMessages({
        cfg, accountId: resolvedAccountId, channelId,
        query: readStringParam(params, "query", { required: true }),
        senderId: readStringParam(params, "senderId"),
        limit: readPositiveIntegerParam(params, "limit", { message: "limit must be a positive integer." }),
        context: { conversationReadOrigin, requesterAccountId, toolContext },
      });
      return jsonResult({ ok: true, channelId, ...result });
    }

    if (action === "read") {
      const resolvedAccountId = accountId ?? resolveDefaultMattermostAccountId(cfg);
      const mattermostConfig = cfg.channels?.mattermost as MattermostConfig | undefined;
      const account = resolveMattermostAccount({ cfg, accountId: resolvedAccountId });
      if (!account.enabled) {
        throw new Error(`Mattermost account "${resolvedAccountId}" is disabled`);
      }
      const messagesEnabled =
        account.config.actions?.messages ?? mattermostConfig?.actions?.messages ?? false;
      if (!messagesEnabled) {
        throw new Error("Mattermost message reads are disabled in config");
      }

      const rawTarget =
        readStringParam(params, "to") ??
        readStringParam(params, "channelId") ??
        readStringParam(params, "target");
      if (!rawTarget) {
        throw new Error("Mattermost read requires target, to, or channelId.");
      }
      const normalizedTarget = normalizeMattermostMessagingTarget(rawTarget);
      const channelId = normalizedTarget?.startsWith("channel:")
        ? normalizedTarget.slice("channel:".length).trim()
        : !rawTarget.includes(":")
          ? rawTarget
          : "";
      if (!channelId) {
        throw new Error("Mattermost read requires a channel target.");
      }

      const before = readStringParam(params, "before");
      const after = readStringParam(params, "after");
      if (before && after) {
        throw new Error("Mattermost read accepts either before or after, not both.");
      }
      const result = await (
        await loadMattermostChannelRuntime()
      ).readMattermostMessages({
        cfg,
        channelId,
        limit: readPositiveIntegerParam(params, "limit", {
          message: "limit must be a positive integer.",
        }),
        before,
        after,
        accountId: resolvedAccountId,
        context: {
          conversationReadOrigin,
          requesterAccountId,
          toolContext,
        },
      });
      return jsonResult({
        ok: true,
        channelId,
        messages: result.messages.map((message) =>
          withNormalizedTimestamp(message as Record<string, unknown>, message.create_at),
        ),
        hasMore: result.hasMore,
      });
    }

    if (action === "react") {
      const resolvedAccountId = accountId ?? resolveDefaultMattermostAccountId(cfg);
      const mattermostConfig = cfg.channels?.mattermost as MattermostConfig | undefined;
      const account = resolveMattermostAccount({ cfg, accountId: resolvedAccountId });
      if (!account.enabled) {
        throw new Error(`Mattermost account "${resolvedAccountId}" is disabled`);
      }
      const reactionsEnabled =
        account.config.actions?.reactions ?? mattermostConfig?.actions?.reactions ?? true;
      if (!reactionsEnabled) {
        throw new Error("Mattermost reactions are disabled in config");
      }

      const { postId, emojiName, remove } = parseMattermostReactActionParams(params);
      // The runner preserves the caller's spelling in `target` and puts the
      // directory-resolved provider destination in `to` before dispatch.
      const authorizedTarget = normalizeOptionalString(params.to);
      if (remove) {
        const result = await (
          await loadMattermostChannelRuntime()
        ).removeMattermostReaction({
          cfg,
          postId,
          emojiName,
          accountId: resolvedAccountId,
          authorizedTarget,
          conversationReadOrigin,
        });
        if (!result.ok) {
          throw new Error(result.error);
        }
        return {
          content: [
            { type: "text" as const, text: `Removed reaction :${emojiName}: from ${postId}` },
          ],
          details: {},
        };
      }

      const result = await (
        await loadMattermostChannelRuntime()
      ).addMattermostReaction({
        cfg,
        postId,
        emojiName,
        accountId: resolvedAccountId,
        authorizedTarget,
        conversationReadOrigin,
      });
      if (!result.ok) {
        throw new Error(result.error);
      }

      return {
        content: [{ type: "text" as const, text: `Reacted with :${emojiName}: on ${postId}` }],
        details: {},
      };
    }

    throw new Error(`Unsupported Mattermost action: ${action}`);
  },
};

function parseMattermostReactActionParams(params: Record<string, unknown>): {
  postId: string;
  emojiName: string;
  remove: boolean;
} {
  const postId =
    normalizeOptionalString(params.messageId) ?? normalizeOptionalString(params.postId);
  if (!postId) {
    throw new Error("Mattermost react requires messageId (post id)");
  }

  const emojiName = normalizeMattermostEmojiName(normalizeOptionalString(params.emoji));
  if (!emojiName) {
    throw new Error("Mattermost react requires emoji");
  }

  return {
    postId,
    emojiName,
    remove: params.remove === true,
  };
}

function collectNonBlankStrings(values: Array<string | undefined>): string[] {
  const collected: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      collected.push(trimmed);
    }
  }
  return collected;
}

function toSnakeCaseKey(key: string): string {
  return key
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

function readMattermostParam(params: Record<string, unknown>, key: string): unknown {
  if (Object.hasOwn(params, key)) {
    return params[key];
  }
  const snakeKey = toSnakeCaseKey(key);
  return snakeKey === key || !Object.hasOwn(params, snakeKey) ? undefined : params[snakeKey];
}

function readMattermostStringParam(
  params: Record<string, unknown>,
  key: string,
): string | undefined {
  const raw = readMattermostParam(params, key);
  return typeof raw === "string" ? normalizeOptionalString(raw) : undefined;
}

function readMattermostStringArrayParam(params: Record<string, unknown>, key: string): string[] {
  const raw = readMattermostParam(params, key);
  if (Array.isArray(raw)) {
    return raw
      .filter((entry): entry is string => typeof entry === "string")
      .flatMap((entry) => {
        const normalized = normalizeOptionalString(entry);
        return normalized ? [normalized] : [];
      });
  }
  if (typeof raw === "string") {
    const normalized = normalizeOptionalString(raw);
    return normalized ? [normalized] : [];
  }
  return [];
}

function collectMattermostAttachmentMedia(params: Record<string, unknown>): {
  mediaUrls: string[];
  hasUnsupportedAttachmentPayload: boolean;
} {
  const mediaUrlCandidates: Array<string | undefined> = [
    readMattermostStringParam(params, "media"),
    readMattermostStringParam(params, "mediaUrl"),
    readMattermostStringParam(params, "path"),
    readMattermostStringParam(params, "filePath"),
    readMattermostStringParam(params, "fileUrl"),
  ];
  mediaUrlCandidates.push(...readMattermostStringArrayParam(params, "mediaUrls"));

  let hasUnsupportedAttachmentPayload = Boolean(
    readMattermostStringParam(params, "buffer") ?? readMattermostStringParam(params, "base64"),
  );
  if (Array.isArray(params.attachments)) {
    for (const attachment of params.attachments) {
      if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
        continue;
      }
      const record = attachment as Record<string, unknown>;
      mediaUrlCandidates.push(
        readMattermostStringParam(record, "media"),
        readMattermostStringParam(record, "mediaUrl"),
        readMattermostStringParam(record, "path"),
        readMattermostStringParam(record, "filePath"),
        readMattermostStringParam(record, "fileUrl"),
        readMattermostStringParam(record, "url"),
      );
      hasUnsupportedAttachmentPayload ||= Boolean(
        readMattermostStringParam(record, "buffer") ?? readMattermostStringParam(record, "base64"),
      );
    }
  }

  return {
    mediaUrls: collectNonBlankStrings(mediaUrlCandidates),
    hasUnsupportedAttachmentPayload,
  };
}

function resolveMattermostSendAttachmentMedia(params: Record<string, unknown>): string[] {
  const attachmentMedia = collectMattermostAttachmentMedia(params);
  if (attachmentMedia.hasUnsupportedAttachmentPayload) {
    throw new Error(
      "Mattermost send attachments require media, mediaUrl, path, filePath, fileUrl, mediaUrls, or attachments[] with one of those fields; buffer/base64 payloads are not supported.",
    );
  }
  return attachmentMedia.mediaUrls;
}

type MattermostOutboundContext<Method extends "sendText" | "sendMedia" | "sendPayload"> =
  Parameters<NonNullable<ChannelOutboundAdapter[Method]>>[0] & {
    reportDeliveryRoute?: true;
  };

function toMattermostOutboundResult(result: MattermostSendResult) {
  const { channelId, ...delivery } = result;
  return {
    ...delivery,
    target: result.receipt?.parts[0]?.raw?.target ?? { kind: "channel" as const, id: channelId },
  };
}

function withMattermostDeliveryRoute<Context extends MattermostOutboundContext<"sendText">, Result>(
  send: ((ctx: Context) => Promise<Result>) | undefined,
) {
  return send && ((ctx: Context) => send({ ...ctx, reportDeliveryRoute: true }));
}

function createMattermostDeliveryProgressReporter(
  onDeliveryResult: MattermostOutboundContext<"sendText">["onDeliveryResult"],
) {
  return onDeliveryResult
    ? async (result: MattermostSendResult) => {
        await onDeliveryResult(
          attachChannelToResult("mattermost", toMattermostOutboundResult(result)),
        );
      }
    : undefined;
}

const mattermostOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  sendPayloadGroupsMedia: true,
  chunker: (text, limit) => chunkMarkdownTextWithMode(text, limit, "length"),
  chunkerMode: "markdown",
  textChunkLimit: MATTERMOST_LEGACY_TEXT_LIMIT,
  resolveEffectiveTextChunkLimit: ({ cfg, accountId }) =>
    resolveMattermostTextLimit(inspectMattermostAccount({ cfg, accountId })),
  sanitizeText: ({ text }) => stripMattermostLocalFileLinks(sanitizeAssistantVisibleText(text)),
  deliveryCapabilities: {
    durableFinal: {
      text: true,
      media: true,
      payload: true,
      silent: true,
      replyTo: true,
      thread: true,
      messageSendingHooks: true,
    },
  },
  presentationCapabilities: MATTERMOST_PRESENTATION_CAPABILITIES,
  renderPresentation: ({ payload, presentation }) => {
    const { text, buttons } = resolveMattermostPresentation({
      text: payload.text,
      presentation,
      channelData: payload.channelData,
    });
    if (!buttons.length && !hasMattermostPresentationNavigation(presentation)) {
      return null;
    }
    return {
      ...payload,
      text,
      ...(buttons.length
        ? {
            channelData: {
              ...payload.channelData,
              mattermost: {
                ...(payload.channelData?.mattermost as Record<string, unknown> | undefined),
                presentationButtons: buttons,
              },
            },
          }
        : {}),
    };
  },
  sendPayload: async (ctx: MattermostOutboundContext<"sendPayload">) => {
    const buttons = readMattermostPresentationButtons(ctx.payload);
    const questionId = questionGatewayRuntime.readAskUserQuestionId(ctx.payload);
    const mattermostData = readMattermostPayloadData(ctx.payload);
    const rawAttachmentText = mattermostData?.attachmentText;
    const forkRecap = mattermostData?.forkRecap;
    const attachmentText = typeof rawAttachmentText === "string" ? rawAttachmentText : undefined;
    const mediaUrls = resolvePayloadMediaUrls({
      ...ctx.payload,
      mediaUrl: ctx.payload.mediaUrl ?? ctx.mediaUrl,
    }).map((url) => url.trim()).filter(Boolean);
    if (mediaUrls.length > 1 || buttons?.length || attachmentText !== undefined || questionId || forkRecap !== undefined) {
      const mediaUrl = mediaUrls[0];
      const result = await (
        await loadMattermostChannelRuntime()
      ).sendMessageMattermost(ctx.to, ctx.payload.text ?? ctx.text, {
        cfg: ctx.cfg,
        accountId: ctx.accountId ?? undefined,
        mediaUrl,
        ...(mediaUrls.length > 1 ? { mediaUrls } : {}),
        mediaAccess: ctx.mediaAccess,
        mediaLocalRoots: ctx.mediaLocalRoots ?? ctx.mediaAccess?.localRoots,
        mediaReadFile: ctx.mediaReadFile ?? ctx.mediaAccess?.readFile,
        ...(ctx.mediaAccess?.workspaceDir ? { workspaceDir: ctx.mediaAccess.workspaceDir } : {}),
        requireMediaUpload: requiresMattermostMediaUpload(mediaUrl) ? true : undefined,
        replyToId: ctx.replyToId ?? (ctx.threadId != null ? String(ctx.threadId) : undefined),
        buttons: buttons?.length ? buttons : undefined,
        ...(questionId ? { questionId } : {}),
        attachmentText,
        forkRecap,
        silent: ctx.silent,
        signal: ctx.signal,
        deliveryQueueId: ctx.deliveryQueueId,
        deliveryPartIndex: ctx.deliveryPartIndex,
        deliveryPartCount: ctx.deliveryPartCount,
        ...(ctx.reportDeliveryRoute ? { reportDeliveryRoute: true } : {}),
        assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
        onPlatformSendDispatch: ctx.onPlatformSendDispatch,
        onDeliveryResult: createMattermostDeliveryProgressReporter(ctx.onDeliveryResult),
      });
      return attachChannelToResult("mattermost", toMattermostOutboundResult(result));
    }
    return await sendTextMediaPayload({ channel: "mattermost", ctx, adapter: mattermostOutbound });
  },
  resolveTarget: ({ to }) => {
    const trimmed = to?.trim();
    if (!trimmed) {
      return {
        ok: false,
        error: new Error(
          "Delivering to Mattermost requires --to <channelId|@username|user:ID|channel:ID>",
        ),
      };
    }
    return { ok: true, to: trimmed };
  },
  ...createAttachedChannelResultAdapter({
    channel: "mattermost",
    sendText: async ({
      cfg,
      to,
      text,
      accountId,
      replyToId,
      threadId,
      silent,
      signal,
      deliveryQueueId,
      deliveryPartIndex,
      deliveryPartCount,
      reportDeliveryRoute,
      assertDirectAdapterHandoff,
      onPlatformSendDispatch,
      onDeliveryResult,
    }: MattermostOutboundContext<"sendText">) =>
      toMattermostOutboundResult(
        await (
          await loadMattermostChannelRuntime()
        ).sendMessageMattermost(to, text, {
          cfg,
          accountId: accountId ?? undefined,
          silent,
          signal,
          replyToId: replyToId ?? (threadId != null ? String(threadId) : undefined),
          ...(deliveryQueueId
            ? { deliveryQueueId, deliveryPartIndex, deliveryPartCount }
            : {}),
          ...(assertDirectAdapterHandoff ? { assertDirectAdapterHandoff } : {}),
          ...(onPlatformSendDispatch ? { onPlatformSendDispatch } : {}),
          ...(reportDeliveryRoute ? { reportDeliveryRoute: true } : {}),
          onDeliveryResult: createMattermostDeliveryProgressReporter(onDeliveryResult),
        }),
      ),
    sendMedia: async ({
      cfg,
      to,
      text,
      mediaUrl,
      mediaAccess,
      mediaLocalRoots,
      mediaReadFile,
      accountId,
      replyToId,
      threadId,
      silent,
      signal,
      deliveryQueueId,
      deliveryPartIndex,
      deliveryPartCount,
      reportDeliveryRoute,
      assertDirectAdapterHandoff,
      onPlatformSendDispatch,
      onDeliveryResult,
    }: MattermostOutboundContext<"sendMedia">) =>
      toMattermostOutboundResult(
        await (
          await loadMattermostChannelRuntime()
        ).sendMessageMattermost(to, text, {
          cfg,
          accountId: accountId ?? undefined,
          silent,
          signal,
          deliveryQueueId,
          deliveryPartIndex,
          deliveryPartCount,
          ...(reportDeliveryRoute ? { reportDeliveryRoute: true } : {}),
          mediaUrl,
          mediaAccess,
          mediaLocalRoots: mediaLocalRoots ?? mediaAccess?.localRoots,
          mediaReadFile: mediaReadFile ?? mediaAccess?.readFile,
          ...(mediaAccess?.workspaceDir ? { workspaceDir: mediaAccess.workspaceDir } : {}),
          requireMediaUpload: requiresMattermostMediaUpload(mediaUrl) ? true : undefined,
          replyToId: replyToId ?? (threadId != null ? String(threadId) : undefined),
          assertDirectAdapterHandoff,
          onPlatformSendDispatch,
          onDeliveryResult: createMattermostDeliveryProgressReporter(onDeliveryResult),
        }),
      ),
  }),
};

const mattermostMessageAdapterBase = createChannelMessageAdapterFromOutbound({
  id: "mattermost",
  // Core confirms typed sends against the selected route, including user: destinations.
  outbound: {
    ...mattermostOutbound,
    sendText: withMattermostDeliveryRoute(mattermostOutbound.sendText),
    sendMedia: withMattermostDeliveryRoute(mattermostOutbound.sendMedia),
    sendPayload: withMattermostDeliveryRoute(mattermostOutbound.sendPayload),
  },
  live: {
    capabilities: {
      draftPreview: true,
      previewFinalization: true,
      progressUpdates: true,
    },
    finalizer: {
      capabilities: {
        finalEdit: true,
        normalFallback: true,
        discardPending: true,
      },
    },
  },
});

const mattermostMessageAdapter = {
  ...mattermostMessageAdapterBase,
  durableFinal: {
    capabilities: {
      ...mattermostMessageAdapterBase.durableFinal?.capabilities,
      reconcileUnknownSend: true,
    },
    reconcileUnknownSendKinds: { text: true },
    reconcileUnknownSend: async (ctx) =>
      await (await loadMattermostChannelRuntime()).reconcileMattermostUnknownSend(ctx),
  },
} satisfies typeof mattermostMessageAdapterBase;

export const mattermostPlugin: ChannelPlugin<ResolvedMattermostAccount> = createChatChannelPlugin({
  base: {
    id: "mattermost",
    meta: {
      ...meta,
    },
    setupContract: mattermostSetupContract,
    setupWizard: mattermostSetupWizard,
    capabilities: {
      chatTypes: ["direct", "channel", "group", "thread"],
      reactions: true,
      threads: true,
      media: true,
      nativeCommands: true,
    },
    agentPrompt: {
      questionInputMode: "buttons",
      customInlineButtonHint: true,
      inboundFormattingHints: () => ({
        text_markup: "markdown",
        rules: [
          "Link to PRs, commits, and published documents with HTTPS URLs that recipients can open.",
          "When explicitly delivering a local file, attach it with `MEDIA:` in a reply or the message tool's `media` field in the same conversation and thread.",
          "Refer to local paths in code spans. Avoid Markdown links with a local path or file: URL.",
        ],
      }),
      messageToolHints: ({ cfg, accountId }) => {
        const account = inspectMattermostAccount({ cfg, accountId });
        const limit = resolveMattermostTextLimit(account);
        return [
          `Mattermost text replies support up to ${limit} UTF-16 code units per post on this account. Write a cohesive reply normally; delivery handles splitting when needed.`,
          '- Inline buttons: `send` or `edit` with `presentation={"blocks":[{"type":"buttons","buttons":[{"label":"Yes","action":{"type":"callback","value":"yes"},"style":"primary"}]}]}`. Callback values reach the agent as data, including slash-prefixed values; typed command actions remain text.',
          "Use the message tool's presentation blocks for buttons and single-select menus (1-25 distinct options). Use ask_user for questions so the original pending question is resolved by the user's choice.",
          "Protected credential requests use the host's secret-entry flow and native password dialog. Never request secrets as ordinary messages or generic form values.",
          "On Mattermost 12+, ask_user offers Other for custom answers and uses a dropdown for long choices. ask_user multiSelect and multiple questions open a dialog via Fill form, preserving Other answers. Use mattermost_form for multiple choices or row/column matrices. Its tool result contains structured answers. Fill form opens on mobile and web with multi-select menus and one menu per matrix row. Forms are for ordinary, non-secret choices.",
        ];
      },
    },
    streaming: {
      blockStreamingCoalesceDefaults: { minChars: 1500, idleMs: 1000 },
    },
    reload: {
      configPrefixes: ["channels.mattermost"],
      noopPrefixes: ["channels.modelByChannel", "messages.inbound"],
      /**
       * accounts.default is promoted; named resolution merges only channel-wide fields
       * plus the selected account. Monitor debounce and durable ingress use accountId.
       */
      accountScopedRestart: true,
    },
    configSchema: MattermostChannelConfigSchema,
    config: {
      ...mattermostConfigAdapter,
      isConfigured: isMattermostConfigured,
      describeAccount: describeMattermostAccount,
    },
    approvalCapability: mattermostApprovalCapability,
    doctor: mattermostDoctor,
    groups: {
      resolveRequireMention: resolveMattermostGroupRequireMention,
    },
    actions: mattermostMessageActions,
    message: mattermostMessageAdapter,
    conversationBindings: {
      supportsCurrentConversationBinding: true,
      prepareFork: async (params) =>
        (await import("./mattermost/conversation-fork.js")).prepareMattermostFork(params),
    },
    secrets: {
      secretTargetRegistryEntries,
      collectRuntimeConfigAssignments,
    },
    directory: createChannelDirectoryAdapter({
      listGroups: listMattermostDirectoryGroups,
      listGroupsLive: listMattermostDirectoryGroups,
      listPeers: listMattermostDirectoryPeers,
      listPeersLive: listMattermostDirectoryPeers,
    }),
    messaging: {
      targetPrefixes: ["mattermost"],
      directTargetStyle: "user-prefixed",
      targetIdComparison: "case-sensitive",
      defaultMarkdownTableMode: "off",
      normalizeTarget: normalizeMattermostMessagingTarget,
      inferTargetChatType: ({ to }) => {
        const target = normalizeMattermostMessagingTarget(to);
        if (!target) {
          return undefined;
        }
        return target.startsWith("user:") || target.startsWith("@") ? "direct" : "channel";
      },
      resolveDeliveryTarget: ({ conversationId, parentConversationId }) => {
        const parent = parentConversationId?.trim();
        const child = conversationId.trim();
        return parent && parent !== child
          ? { to: `channel:${parent}`, threadId: child }
          : { to: normalizeMattermostMessagingTarget(`channel:${child}`) };
      },
      resolveOutboundSessionRoute: (params) => resolveMattermostOutboundSessionRoute(params),
      targetResolver: {
        looksLikeId: looksLikeMattermostTargetId,
        hint: "<channelId|user:ID|channel:ID>",
        resolveTarget: async ({ cfg, accountId, input }) => {
          const resolved = await (
            await loadMattermostChannelRuntime()
          ).resolveMattermostOpaqueTarget({
            input,
            cfg,
            accountId,
          });
          if (!resolved) {
            return null;
          }
          return {
            to: resolved.to,
            kind: resolved.kind,
            source: "directory",
          };
        },
      },
    },
    status: createComputedAccountStatusAdapter<ResolvedMattermostAccount>({
      defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID, {
        connected: false,
        lastConnectedAt: null,
        lastDisconnect: null,
      }),
      buildChannelSummary: ({ snapshot }) =>
        buildPassiveProbedChannelStatusSummary(snapshot, {
          botTokenSource: snapshot.botTokenSource ?? "none",
          connected: snapshot.connected ?? false,
          baseUrl: snapshot.baseUrl ?? null,
        }),
      probeAccount: async ({ account, timeoutMs }) => {
        const token = account.botToken?.trim();
        const baseUrl = account.baseUrl?.trim();
        if (!token || !baseUrl) {
          return { ok: false, error: "bot token or baseUrl missing" };
        }
        return await (
          await loadMattermostChannelRuntime()
        ).probeMattermost(baseUrl, token, timeoutMs, isPrivateNetworkOptInEnabled(account.config));
      },
      resolveAccountSnapshot: ({ account, runtime }) => ({
        accountId: account.accountId,
        name: account.name,
        enabled: account.enabled,
        configured: Boolean(account.botToken && account.baseUrl),
        extra: {
          botTokenSource: account.botTokenSource,
          botTokenStatus: account.botTokenStatus,
          baseUrl: account.baseUrl,
          dmPolicy: account.config.dmPolicy ?? "pairing",
          connected: runtime?.connected ?? false,
          lastConnectedAt: runtime?.lastConnectedAt ?? null,
          lastDisconnect: runtime?.lastDisconnect ?? null,
        },
      }),
    }),
    gateway: {
      // Same function as the public gateway-auth artifact so the pre-plugin
      // fast path and the loaded plugin cannot drift (pinned by contract test).
      resolveGatewayAuthBypassPaths: resolveMattermostGatewayAuthBypassPaths,
      startAccount: async (ctx) => {
        const account = ctx.account;
        const statusSink = createAccountStatusSink({
          accountId: ctx.accountId,
          setStatus: ctx.setStatus,
        });
        statusSink({
          baseUrl: account.baseUrl,
          botTokenSource: account.botTokenSource,
        });
        ctx.log?.info(`[${account.accountId}] starting channel`);
        return (await loadMattermostChannelRuntime()).monitorMattermostProvider({
          botToken: account.botToken ?? undefined,
          baseUrl: account.baseUrl ?? undefined,
          accountId: account.accountId,
          config: ctx.cfg,
          runtime: ctx.runtime,
          abortSignal: ctx.abortSignal,
          channelRuntime: ctx.channelRuntime,
          statusSink,
        });
      },
    },
  },
  pairing: {
    text: {
      idLabel: "mattermostUserId",
      message: "OpenClaw: your access has been approved.",
      normalizeAllowEntry: (entry) => normalizeAllowEntry(entry),
      notify: createLoggedPairingApprovalNotifier(
        ({ id }) => `[mattermost] User ${id} approved for pairing`,
      ),
    },
  },
  threading: {
    buildToolContext: (params) => buildMattermostThreadingToolContext(params),
    scopedAccountReplyToMode: {
      resolveAccount: (cfg, accountId) =>
        resolveMattermostAccount({
          cfg,
          accountId: accountId ?? resolveDefaultMattermostAccountId(cfg),
        }),
      resolveReplyToMode: (account, chatType) =>
        resolveMattermostReplyToMode(
          account,
          chatType === "direct" || chatType === "group" || chatType === "channel"
            ? chatType
            : "channel",
        ),
    },
    resolveAutoThreadId: ({ to, replyToId, toolContext }) =>
      resolveMattermostAutoThreadId({ to, replyToId, toolContext }),
    matchesToolContextTarget: ({ target, toolContext }) =>
      matchesMattermostToolContextTarget({ target, toolContext }),
    resolveReplyTransport: ({
      threadId,
      replyToId,
      replyToIsExplicit,
      replyToCurrent,
      replyDelivery,
    }) => {
      const ambientThreadId = threadId != null ? String(threadId) : undefined;
      // Direct chats stay flat when their effective mode is off. Opted-in DMs
      // preserve the thread root for routed replies and message-tool follow-ups.
      const isFlatDirect =
        replyDelivery?.chatType === "direct" && replyDelivery.replyToMode === "off";
      const resolvedThreadId = isFlatDirect
        ? undefined
        : replyDelivery
          ? replyToCurrent
            ? (ambientThreadId ?? replyToId ?? undefined)
            : replyToIsExplicit
            ? (replyToId ?? ambientThreadId)
            : (ambientThreadId ?? replyToId ?? undefined)
          : (ambientThreadId ?? replyToId);
      return {
        replyToId: isFlatDirect ? null : resolvedThreadId,
        threadId: resolvedThreadId ?? null,
      };
    },
  },
  security: mattermostSecurityAdapter,
  outbound: mattermostOutbound,
});
/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */

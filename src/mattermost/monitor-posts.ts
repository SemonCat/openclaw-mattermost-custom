// Mattermost plugin module normalizes accepted posts into inbound turns.
import {
  formatInboundEnvelope,
  resolveInboundSessionEnvelopeContextAsync,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  normalizeOptionalString,
  normalizeTrimmedStringList,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import { resolveMattermostGroupContext } from "../group-context.js";
import { isMattermostNativeSkillAllowed } from "./native-commands.js";
import { createMattermostGroupHistory } from "./group-history.js";
import { MattermostPostSchema, isMattermostSystemPost, type MattermostPost } from "./client.js";
import { waitForMattermostChannelModelTransition } from "./channel-model-transition.js";
import { resolveMattermostPinnedMainDmOwner } from "./ingress-identity.js";
import { resolveMattermostPostActivation } from "./monitor-activation.js";
import {
  formatMattermostDirectMessageDropLog,
  resolveMattermostMonitorInboundAccess,
  shouldRetainMattermostSenderHistory,
} from "./monitor-auth.js";
import {
  pinMattermostMonitorConfig,
  resolveMattermostPendingHistoryKey,
} from "./monitor-context.js";
import { buildMattermostEventPlan } from "./monitor-event-plan.js";
import {
  formatInboundFromLabel,
  normalizeMention,
  shouldDropEmptyMattermostBody,
} from "./monitor-helpers.js";
import type { MattermostIngressLifecycle } from "./monitor-ingress.js";
import { createMattermostPostedPermalinkBinding, MATTERMOST_PERMALINK_BINDING } from "./permalink-access.js";
import { hydrateMattermostPermalinks } from "./permalink-hydration.js";
import { resolveMattermostReferenceMedia } from "./reference-media.js";
import {
  buildMattermostInboundMediaPayload,
  formatMattermostInboundMediaText,
  formatMattermostPendingMediaText,
} from "./monitor-resources.js";
import { createMattermostThreadBackfill } from "./monitor-thread-backfill.js";
import { createMattermostReactionLifecycleStore } from "./monitor-turn-reactions.js";
import { dispatchMattermostInboundTurn } from "./monitor-turn.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import type { MattermostEventPayload } from "./monitor-websocket.js";
import {
  createChannelHistoryWindow,
  DEFAULT_GROUP_HISTORY_LIMIT,
  logInboundDrop,
  type HistoryEntry,
} from "./runtime-api.js";
import { sendMessageMattermost } from "./send.js";

export function resolveMattermostHistoryLimit(params: {
  accountHistoryLimit?: number;
  globalHistoryLimit?: number;
}): number {
  return resolvePromptHistoryLimit(
    params.accountHistoryLimit ?? params.globalHistoryLimit,
    DEFAULT_GROUP_HISTORY_LIMIT,
  );
}

export function createMattermostPostHandler(
  monitor: MattermostMonitorContext,
  groupHistory = createMattermostGroupHistory(),
) {
  const { account, botUserId, botUsername, core, groupPolicy, pairing, resources } = monitor;
  const { resolveMattermostMedia, resolveUserInfo } = resources;
  const channelHistories = groupHistory.histories;
  const reactionLifecycleStore = createMattermostReactionLifecycleStore();
  const historyLimit = resolveMattermostHistoryLimit({
    accountHistoryLimit: account.config.historyLimit,
    globalHistoryLimit: monitor.cfg.messages?.groupChat?.historyLimit,
  });
  const recoverThread = createMattermostThreadBackfill({ monitor, channelHistories, historyLimit });

  return async (
    post: MattermostPost,
    payload: MattermostEventPayload,
    turnAdoptionLifecycle?: MattermostIngressLifecycle,
    messageIds?: string[],
  ) => {
    const channelId = post.channel_id ?? payload.data?.channel_id ?? payload.broadcast?.channel_id;
    if (!channelId) {
      monitor.logVerboseMessage("mattermost: drop post (missing channel id)");
      return;
    }
    if (!post.id) {
      monitor.logVerboseMessage("mattermost: drop post (missing message id)");
      return;
    }
    const allMessageIds = messageIds?.length ? messageIds : [post.id];
    const senderId = post.user_id ?? payload.broadcast?.user_id;
    if (!senderId) {
      monitor.logVerboseMessage("mattermost: drop post (missing sender id)");
      return;
    }
    if (senderId === botUserId) {
      monitor.logVerboseMessage(`mattermost: drop post (self sender=${senderId})`);
      return;
    }
    if (isMattermostSystemPost(post)) {
      monitor.logVerboseMessage(
        `mattermost: drop post (system post type=${post.type ?? "unknown"})`,
      );
      return;
    }

    const threadRootId = normalizeOptionalString(post.root_id);
    if (!threadRootId) {
      await waitForMattermostChannelModelTransition({
        accountId: account.accountId,
        channelId,
      });
    }

    const eventMonitor = pinMattermostMonitorConfig(monitor);
    const { cfg } = eventMonitor;

    const eventPlan = await buildMattermostEventPlan(eventMonitor, {
      channelId,
      senderId,
      postId: post.id,
      threadRootId,
      channelTypeFallback: payload.data?.channel_type,
      teamId: payload.data?.team_id,
      channelName: payload.data?.channel_name,
      channelDisplay: payload.data?.channel_display_name,
      dropLabel: "post",
    });
    if (!eventPlan) {
      return;
    }
    const { channelDisplay, kind, roomLabel, route, thread } = eventPlan;
    const senderName =
      normalizeOptionalString(payload.data?.sender_name) ??
      normalizeOptionalString((await resolveUserInfo(senderId))?.username) ??
      senderId;
    const rawPostText = typeof post.message === "string" ? post.message : "";
    const rawText = normalizeOptionalString(rawPostText) ?? "";
    // A mention addresses the bot; the remainder can still be a text command.
    // Normalize before both command detection and command-context construction.
    const commandBody = normalizeMention(rawText, botUsername).trim();
    const groupContext = resolveMattermostGroupContext({ cfg, accountId: account.accountId, channelId, kind });
    if (!(await isMattermostNativeSkillAllowed({ cfg, commandText: commandBody, skillFilter: groupContext.skillFilter }))) {
      monitor.logVerboseMessage("mattermost: drop unavailable channel skill invocation");
      return;
    }
    const { effectiveReplyToId, sessionKey } = thread;
    const { envelopeOptions, previousTimestamp } = await resolveInboundSessionEnvelopeContextAsync({
      cfg,
      agentId: route.agentId,
      sessionKey,
    });
    const historyKey = resolveMattermostPendingHistoryKey({
      kind,
      sessionKey,
      threadRootId: effectiveReplyToId,
    });
    const fileIds = uniqueStrings(normalizeTrimmedStringList(post.file_ids ?? []));
    const nativeMedia = fileIds.map(() => ({}));
    const pendingBody = formatMattermostPendingMediaText({ body: rawText, media: nativeMedia });
    const recordPendingHistory = () => {
      const body = pendingBody.trim();
      if (!historyKey || !body || !historyLimit) {
        return;
      }
      const entry = {
        sender: senderName,
        body,
        timestamp: post.create_at ?? undefined,
        messageId: post.id,
      };
      if (
        kind !== "direct" &&
        allMessageIds.length === 1 &&
        !fileIds.length &&
        !normalizeOptionalString(post.type)
      ) {
        groupHistory.sources.set(entry, {
          channelId,
          senderId,
          rootId: normalizeOptionalString(post.root_id),
          editedAt: typeof post.edit_at === "number" ? post.edit_at : undefined,
        });
      }
      createChannelHistoryWindow({ historyMap: channelHistories }).record({
        limit: historyLimit,
        historyKey,
        entry,
      });
    };
    const allowTextCommands = core.channel.commands.shouldHandleTextCommands({
      cfg,
      surface: "mattermost",
    });
    const isControlCommand =
      allowTextCommands && core.channel.commands.isControlCommandMessage(commandBody, cfg);
    const inbound = core.channel.inbound;
    const gatewayIngress =
      post.user_id === senderId &&
      post.channel_id === channelId &&
      route.accountId === account.accountId &&
      typeof inbound?.buildContext === "function" &&
      typeof inbound.ingress?.resolveStable === "function"
        ? inbound.ingress
        : undefined;
    const accessDecision = await resolveMattermostMonitorInboundAccess({
      account,
      cfg,
      senderId,
      senderName,
      channelId,
      kind,
      ...(gatewayIngress
        ? {
            threadId: effectiveReplyToId,
            contextBinding: {
              agentId: route.agentId,
              sessionKey,
              messageId: post.id,
              nativeChannelId: channelId,
              inboundEventKind: "user_request",
            },
            resolveStableIngress: (params) => gatewayIngress.resolveStable(params),
          }
        : {}),
      groupPolicy,
      readStoreAllowFrom: pairing.readAllowFromStore,
      allowTextCommands,
      hasControlCommand: isControlCommand,
      eventKind: "message",
      mayPair: true,
    });
    const commandAuthorized = accessDecision.commandAccess.authorized;

    if (accessDecision.ingress.decision !== "allow") {
      if (kind === "direct") {
        if (accessDecision.ingress.reasonCode === "dm_policy_disabled") {
          monitor.logVerboseMessage(`mattermost: drop dm (dmPolicy=disabled sender=${senderId})`);
          return;
        }
        if (accessDecision.ingress.decision === "pairing") {
          const { code, created } = await pairing.upsertPairingRequest({
            id: senderId,
            meta: { name: senderName },
          });
          monitor.logVerboseMessage(
            `mattermost: pairing request sender=${senderId} created=${created}`,
          );
          if (created) {
            try {
              await sendMessageMattermost(
                `channel:${channelId}`,
                core.channel.pairing.buildPairingReply({
                  channel: "mattermost",
                  idLine: `Your Mattermost user id: ${senderId}`,
                  code,
                }),
                { cfg, accountId: account.accountId },
              );
              monitor.statusSink?.({ lastOutboundAt: Date.now() });
            } catch (err) {
              monitor.logVerboseMessage(
                `mattermost: pairing reply failed for ${senderId}: ${String(err)}`,
              );
            }
          }
          return;
        }
        monitor.logVerboseMessage(
          formatMattermostDirectMessageDropLog({
            senderId,
            dmPolicy: account.config.dmPolicy ?? "pairing",
            reasonCode: accessDecision.senderAccess.reasonCode,
          }),
        );
        return;
      }
      if (accessDecision.ingress.reasonCode === "group_policy_disabled") {
        monitor.logVerboseMessage("mattermost: drop group message (groupPolicy=disabled)");
        return;
      }
      if (accessDecision.ingress.reasonCode === "group_policy_empty_allowlist") {
        monitor.logVerboseMessage("mattermost: drop group message (no group allowlist)");
        return;
      }
      if (accessDecision.ingress.reasonCode === "group_policy_not_allowlisted") {
        // Trigger allowlists do not hide history unless context visibility opts in.
        // Denied senders must still return before commands, sessions, or replies.
        if (
          shouldRetainMattermostSenderHistory({
            cfg,
            accountId: account.accountId,
            kind,
            ingress: accessDecision.ingress,
          })
        ) {
          recordPendingHistory();
        }
        monitor.logVerboseMessage(
          `mattermost: drop group sender=${senderId} (not in groupAllowFrom)`,
        );
        return;
      }
      monitor.logVerboseMessage(
        `mattermost: drop group message (groupPolicy=${groupPolicy} reason=${accessDecision.senderAccess.reasonCode})`,
      );
      return;
    }

    if (kind !== "direct" && accessDecision.commandAccess.shouldBlockControlCommand) {
      logInboundDrop({
        log: monitor.logVerboseMessage,
        channel: "mattermost",
        reason: "control command (unauthorized)",
        target: senderId,
      });
      return;
    }

    const { mentionDecision, oncharEnabled, oncharTriggered, oncharResult,
      wasMentioned, canDetectMention, botThreadPolicy, threadAlreadyEngaged } = await resolveMattermostPostActivation(eventMonitor, {
      post, channelId, kind, effectiveReplyToId, agentId: route.agentId, rawText,
      allowTextCommands, isControlCommand, commandAuthorized,
    });
    const { shouldBypassMention } = mentionDecision;

    if (
      mentionDecision.shouldSkip &&
      oncharEnabled &&
      !oncharTriggered &&
      !wasMentioned &&
      !shouldBypassMention
    ) {
      monitor.logVerboseMessage(
        `mattermost: drop group message (onchar not triggered channel=${channelId} sender=${senderId})`,
      );
      recordPendingHistory();
      return;
    }
    if (mentionDecision.shouldSkip) {
      monitor.logVerboseMessage(
        `mattermost: drop group message (missing mention channel=${channelId} sender=${senderId} requireMention=${botThreadPolicy.requireMention} bypass=${shouldBypassMention} canDetectMention=${canDetectMention})`,
      );
      recordPendingHistory();
      return;
    }

    const mediaList = await resolveMattermostMedia(fileIds);
    const bodySource = oncharTriggered ? oncharResult.stripped : rawText;
    const formatBodyText = (body: string) =>
      normalizeMention(
        formatMattermostInboundMediaText({
          body,
          nativeMedia,
          materializedMedia: mediaList,
        }),
        botUsername,
      );
    const bodyText = formatBodyText(bodySource);
    if (
      mediaList.length === 0 &&
      shouldDropEmptyMattermostBody({ bodyText, rawText: rawPostText, botUsername })
    ) {
      monitor.logVerboseMessage(
        `mattermost: drop message (empty body after normalization channel=${channelId} sender=${senderId} wasMentioned=${wasMentioned})`,
      );
      return;
    }
    const permalinkContext = await hydrateMattermostPermalinks({
      cfg,
      account,
      client: monitor.client,
      currentChannelId: channelId,
      requesterId: post.user_id === senderId ? senderId : undefined,
      text: rawText,
      props: post.props,
      implicitPostIds:
        threadRootId && !threadAlreadyEngaged ? [threadRootId] : undefined,
      log: monitor.logVerboseMessage,
    });
    const referenceMedia = await resolveMattermostReferenceMedia({ monitor: eventMonitor, post, kind });
    // Mention-only turns need non-empty agent text; the shared reply runner rejects empty
    // bodies before model invocation. The guard above ensures this fallback is a bot mention.
    const bodyForAgent = bodyText || rawText.trim();
    core.channel.activity.record({
      channel: "mattermost",
      accountId: account.accountId,
      direction: "inbound",
    });

    const fromLabel = formatInboundFromLabel({
      isGroup: kind !== "direct",
      groupLabel: channelDisplay || roomLabel,
      groupId: channelId,
      groupFallback: roomLabel || "Channel",
      directLabel: senderName,
      directId: senderId,
    });
    const textWithId = `${bodyText}\n[mattermost message id: ${post.id} channel: ${channelId}]`;
    const body = formatInboundEnvelope({
      channel: "Mattermost",
      from: fromLabel,
      timestamp: typeof post.create_at === "number" ? post.create_at : undefined,
      body: textWithId,
      chatType: kind,
      sender: { name: senderName, id: senderId },
      previousTimestamp,
      envelope: envelopeOptions,
    });
    const backfill =
      historyKey && (effectiveReplyToId || kind !== "direct")
        ? await recoverThread({
            cfg,
            historyKey,
            threadRootId: kind === "direct" || threadRootId ? effectiveReplyToId : undefined,
            currentPostId: post.id,
            currentPostTimestamp: post.create_at ?? 0,
            excludedMessageIds: allMessageIds,
            abortSignal: turnAdoptionLifecycle?.abortSignal,
            agentId: route.agentId,
            channelId,
            kind,
          })
        : undefined;
    if (backfill && !backfill.current) {
      monitor.logVerboseMessage("mattermost: drop stale history turn after session rotation");
      return;
    }
    const turnHistories = new Map<string, HistoryEntry[]>(
      historyKey
        ? [
            [
              historyKey,
              (backfill?.history ?? channelHistories.get(historyKey) ?? [])
                .filter(
                  (entry) =>
                    !allMessageIds.includes(entry.messageId ?? "") &&
                    (entry.timestamp === undefined ||
                      post.create_at == null ||
                      entry.timestamp <= post.create_at),
                )
                .slice(-historyLimit),
            ],
          ]
        : [],
    );
    const selectedHistory = new Set(historyKey ? turnHistories.get(historyKey) : []);
    const capturedHistory = historyKey
      ? createChannelHistoryWindow({ historyMap: channelHistories })
          .capture({ historyKey, limit: historyLimit })
          .filter(({ entry }) => selectedHistory.has(entry))
      : [];
    let combinedBody = body;
    if (historyKey) {
      const channelHistory = createChannelHistoryWindow({ historyMap: turnHistories });
      combinedBody = channelHistory.buildPendingContext({
        historyKey,
        limit: historyLimit,
        currentMessage: combinedBody,
        formatEntry: (entry) =>
          formatInboundEnvelope({
            channel: "Mattermost",
            from: fromLabel,
            timestamp: entry.timestamp,
            body: `${entry.body}${
              entry.messageId ? ` [id:${entry.messageId} channel:${channelId}]` : ""
            }`,
            chatType: kind,
            senderLabel: entry.sender,
            envelope: envelopeOptions,
          }),
      });
    }

    const inboundHistory =
      historyKey && historyLimit > 0
        ? createChannelHistoryWindow({ historyMap: turnHistories }).buildInboundHistory({
            historyKey,
            limit: historyLimit,
          })
        : undefined;
    const permalinkBinding = post.user_id === senderId
      ? createMattermostPostedPermalinkBinding({ account, currentChannelId: channelId, requesterId: senderId }, rawText)
      : undefined;
    const postContext = {
      Body: combinedBody,
      BodyForAgent: bodyForAgent,
      InboundHistory: inboundHistory,
      RawBody: commandBody,
      CommandBody: commandBody,
      BodyForCommands: commandBody,
      ...(permalinkContext
        ? {
            ChannelStructuredContext: [{
              label: "Mattermost thread context",
              source: "mattermost",
              payload: permalinkContext,
            }],
          }
        : {}),
      ConversationLabel: fromLabel,
      GroupSubject: kind !== "direct" ? channelDisplay || roomLabel : undefined,
      SenderName: senderName,
      MessageSid: post.id,
      MessageSids: allMessageIds.length > 1 ? allMessageIds : undefined,
      MessageSidFirst: allMessageIds.length > 1 ? allMessageIds[0] : undefined,
      MessageSidLast:
        allMessageIds.length > 1 ? allMessageIds[allMessageIds.length - 1] : undefined,
      Timestamp: typeof post.create_at === "number" ? post.create_at : undefined,
      ...(permalinkBinding ? { GatewayRunToolBindings: { [MATTERMOST_PERMALINK_BINDING]: permalinkBinding } } : {}),
      WasMentioned: kind !== "direct" ? mentionDecision.effectiveWasMentioned : undefined,
      CommandAuthorized: commandAuthorized,
      CommandInterpretationSuppressed: oncharTriggered && !isControlCommand ? true : undefined,
      // Tag typed text-slash control commands (e.g. ` /new`, ` /reset` sent via the regular
      // post path rather than Mattermost's native slash UI) so the explicit-command turn
      // exception in source-reply-delivery-mode.ts surfaces their acknowledgements under
      // message_tool_only delivery modes (e.g. Codex harness DMs). Mirrors iMessage #82642.
      CommandSource: commandAuthorized && isControlCommand ? ("text" as const) : undefined,
      ...(await buildMattermostInboundMediaPayload([...mediaList, ...referenceMedia])),
    };
    const ctxPayload = eventPlan.finalizeContext(postContext, gatewayIngress ? accessDecision : undefined);
    const pinnedMainDmOwner =
      kind === "direct"
        ? resolveMattermostPinnedMainDmOwner({
            dmScope: cfg.session?.dmScope,
            allowFrom: account.config.allowFrom,
          })
        : null;
    monitor.logVerboseMessage(
      `mattermost inbound: from=${ctxPayload.From} id=${post.id} len=${bodyText.length}`,
    );

    await dispatchMattermostInboundTurn(eventMonitor, {
      post,
      rawText,
      ctxPayload,
      eventPlan,
      historyKey,
      historyLimit,
      channelHistories,
      capturedHistory,
      pendingGroupHistory: historyKey
        ? groupHistory.pending(
            historyKey,
            historyLimit,
            turnHistories.get(historyKey) ?? [],
            inboundHistory,
          )
        : undefined,
      pinnedMainDmOwner,
      turnAdoptionLifecycle,
      queuedMessage:
        kind === "direct" && allMessageIds.length === 1 && !isControlCommand
          ? {
              original: bodyForAgent.trim(),
              read: async (signal) => {
                try {
                  const result = MattermostPostSchema.safeParse(
                    await monitor.client.request<unknown>(`/posts/${encodeURIComponent(post.id)}`, {
                      signal,
                    }),
                  );
                  if (!result.success) {
                    return undefined;
                  }
                  const latest = result.data;
                  const latestFiles = uniqueStrings(
                    normalizeTrimmedStringList(latest.file_ids ?? []),
                  );
                  if (
                    latest.id !== post.id ||
                    latest.user_id !== senderId ||
                    latest.channel_id !== channelId ||
                    normalizeOptionalString(latest.root_id) !== threadRootId ||
                    normalizeOptionalString(latest.type) !== normalizeOptionalString(post.type) ||
                    Boolean(latest.delete_at) ||
                    typeof latest.message !== "string" ||
                    latestFiles.length !== fileIds.length ||
                    latestFiles.some((id, index) => id !== fileIds[index])
                  ) {
                    return undefined;
                  }
                  const text = latest.message.trim();
                  return formatBodyText(text).trim() || text;
                } catch {
                  return undefined;
                }
              },
            }
          : undefined,
      reactionLifecycleStore,
      ackGate: {
        canDetectMention,
        effectiveWasMentioned: kind !== "direct" ? mentionDecision.effectiveWasMentioned : false,
        shouldBypassMention,
      },
    });
  };
}

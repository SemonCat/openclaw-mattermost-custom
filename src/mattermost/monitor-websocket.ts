// Mattermost plugin module implements monitor websocket behavior.
import { randomUUID } from "node:crypto";
import { safeParseJsonWithSchema, safeParseWithSchema } from "openclaw/plugin-sdk/extension-shared";
import { channelReadyPatch } from "openclaw/plugin-sdk/gateway-runtime";
import {
  captureWsEventAsync,
  createDebugProxyWebSocketAgent,
  resolveDebugProxySettings,
} from "openclaw/plugin-sdk/proxy-capture";
import {
  type ClientOptions,
  type RawData,
  WebSocket,
} from "openclaw/plugin-sdk/websocket-runtime";
import { z } from "zod";
import { MattermostPostSchema, type MattermostPost } from "./client.js";
import { rawDataToString } from "./monitor-helpers.js";
import type { ChannelAccountSnapshot, RuntimeEnv } from "./runtime-api.js";

type MattermostWebSocketLike = {
  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: RawData) => void | Promise<void>): void;
  on(event: "pong", listener: (data: Buffer) => void): void;
  on(event: "close", listener: (code: number, reason: Buffer) => void): void;
  on(event: "error", listener: (err: unknown) => void): void;
  pause?(): void;
  resume?(): void;
  ping(): void;
  send(data: string): void;
  close(): void;
  terminate(): void;
};

type MattermostWebSocketClientOptions = Pick<ClientOptions, "handshakeTimeout" | "maxPayload"> &
  Partial<Pick<ClientOptions, "headers">>;

export type MattermostWebSocketFactory = (
  url: string,
  options: MattermostWebSocketClientOptions,
) => MattermostWebSocketLike;
// Mattermost events can include double-encoded post props plus server/plugin metadata.
// Keep channel-compatible headroom while bounding ws's 100 MiB default before parsing.
const MATTERMOST_WEBSOCKET_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
// A TCP peer can accept without completing the HTTP upgrade; ws has no default deadline.
const MATTERMOST_WEBSOCKET_HANDSHAKE_TIMEOUT_MS = 30_000;
// After the challenge the server contract is reply-OK or close; this bounds a
// peer that does neither so the channel cannot sit unauthenticated forever.
const MATTERMOST_WEBSOCKET_AUTH_TIMEOUT_MS = 30_000;
// Read the stream metadata even on events the plugin doesn't interpret.
const MattermostWebSocketFrameSchema = z.object({
  event: z.string().optional(),
  status: z.string().optional(),
  seq: z.number().int().nonnegative().optional(),
  seq_reply: z.number().optional(),
  data: z.unknown().optional(),
  broadcast: z.unknown().optional(),
});
const MattermostHelloDataSchema = z.object({ connection_id: z.string().min(1) });
const MattermostEventPayloadSchema = z.object({
  event: z.string().optional(),
  status: z.string().optional(),
  seq_reply: z.number().optional(),
  data: z
    .object({
      // Durable ingress validates the post only after claiming the raw envelope.
      post: z.unknown().optional(),
      reaction: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
      channel_id: z.string().optional(),
      channel_name: z.string().optional(),
      channel_display_name: z.string().optional(),
      channel_type: z.string().optional(),
      sender_name: z.string().optional(),
      team_id: z.string().optional(),
    })
    .optional(),
  broadcast: z
    .object({
      channel_id: z.string().optional(),
      team_id: z.string().optional(),
      user_id: z.string().optional(),
    })
    .optional(),
});

export type MattermostEventPayload = z.infer<typeof MattermostEventPayloadSchema>;

export function parseMattermostEventPayload(raw: string): MattermostEventPayload | null {
  return safeParseJsonWithSchema(MattermostEventPayloadSchema, raw);
}

export function parseMattermostPost(value: unknown): MattermostPost | null {
  if (typeof value === "string") {
    return safeParseJsonWithSchema(MattermostPostSchema, value);
  }
  return safeParseWithSchema(MattermostPostSchema, value);
}

class WebSocketClosedBeforeOpenError extends Error {
  constructor(
    public readonly code: number,
    public readonly reason?: string,
  ) {
    super(`websocket closed before open (code ${code})`);
    this.name = "WebSocketClosedBeforeOpenError";
  }
}

class WebSocketClosedBeforeAuthenticationError extends Error {
  constructor(
    public readonly code: number,
    public readonly reason?: string,
  ) {
    // A rejected token and a transient drop (server restart, proxy reset) close
    // with the same pre-auth shape; the message must not assert a single cause.
    super(
      `websocket closed before authentication completed (code ${code}) — either the bot token was rejected or the connection dropped (server restart, proxy reset); check the Mattermost bot token if this repeats`,
    );
    this.name = "WebSocketClosedBeforeAuthenticationError";
  }
}

type CreateMattermostConnectOnceOpts = {
  wsUrl: string;
  botToken: string;
  abortSignal?: AbortSignal;
  statusSink?: (patch: Partial<ChannelAccountSnapshot>) => void;
  runtime: RuntimeEnv;
  nextSeq: () => number;
  onPosted: (rawEvent: string) => Promise<void>;
  onPostMutation?: (rawEvent: string) => Promise<void>;
  onReaction?: (payload: MattermostEventPayload) => Promise<void>;
  webSocketFactory?: MattermostWebSocketFactory;
  /**
   * Called periodically to check whether the bot account has been modified
   * (e.g. disabled then re-enabled) since the WebSocket was opened.
   * Returns the bot's current `update_at` timestamp.  When it differs from
   * the value recorded at connect time, the connection is terminated so the
   * reconnect loop can establish a fresh one.
   */
  getBotUpdateAt?: () => Promise<number>;
  healthCheckIntervalMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
};

const defaultMattermostWebSocketFactory: MattermostWebSocketFactory = (url, options) => {
  const agent = createDebugProxyWebSocketAgent(resolveDebugProxySettings());
  return new WebSocket(url, {
    ...options,
    ...(agent ? { agent } : {}),
  }) as MattermostWebSocketLike;
};

export function createMattermostConnectOnce(
  opts: CreateMattermostConnectOnceOpts,
): () => Promise<void> {
  const webSocketFactory = opts.webSocketFactory ?? defaultMattermostWebSocketFactory;
  const healthCheckIntervalMs = opts.healthCheckIntervalMs ?? 30_000;
  const pingIntervalMs = opts.pingIntervalMs ?? 30_000;
  const pongTimeoutMs = opts.pongTimeoutMs ?? 10_000;
  let cursor: { connectionId: string; nextSequence: number } | undefined;

  return async () => {
    const flowId = randomUUID();
    const resume = cursor;
    const wsUrl = new URL(opts.wsUrl);
    if (resume) {
      wsUrl.searchParams.set("connection_id", resume.connectionId);
      wsUrl.searchParams.set("sequence_number", String(resume.nextSequence));
    }
    const ws = webSocketFactory(wsUrl.href, {
      maxPayload: MATTERMOST_WEBSOCKET_MAX_PAYLOAD_BYTES,
      handshakeTimeout: MATTERMOST_WEBSOCKET_HANDSHAKE_TIMEOUT_MS,
      // Mattermost selects the replay stream during the authenticated upgrade.
      ...(resume ? { headers: { Authorization: `Bearer ${opts.botToken}` } } : {}),
    });
    const onAbort = () => ws.terminate();
    opts.abortSignal?.addEventListener("abort", onAbort, { once: true });
    const getBotUpdateAt = opts.getBotUpdateAt;

    try {
      return await new Promise<void>((resolve, reject) => {
        let opened = false;
        let authenticated = false;
        let settled = false;
        let closed = false;
        let eventStreamFailed = false;
        let pendingEvents: Promise<void> | undefined;
        let healthCheckEnabled = getBotUpdateAt != null;
        let healthCheckInFlight = false;
        let healthCheckTimer: ReturnType<typeof setTimeout> | undefined;
        let protocolKeepaliveEnabled = true;
        let protocolPingTimer: ReturnType<typeof setTimeout> | undefined;
        let protocolPongTimer: ReturnType<typeof setTimeout> | undefined;
        let initialUpdateAt: number | undefined;
        let authenticationSeq: number | undefined;
        let resumePingSeq: number | undefined;
        let authTimer: ReturnType<typeof setTimeout> | undefined;

        const clearTimers = () => {
          if (healthCheckTimer !== undefined) {
            clearTimeout(healthCheckTimer);
            healthCheckTimer = undefined;
          }
          if (authTimer !== undefined) {
            clearTimeout(authTimer);
            authTimer = undefined;
          }
          if (protocolPingTimer !== undefined) {
            clearTimeout(protocolPingTimer);
            protocolPingTimer = undefined;
          }
          if (protocolPongTimer !== undefined) {
            clearTimeout(protocolPongTimer);
            protocolPongTimer = undefined;
          }
        };

        const stopHealthChecks = () => {
          healthCheckEnabled = false;
          protocolKeepaliveEnabled = false;
          clearTimers();
        };

        const sendProtocolPing = () => {
          if (!protocolKeepaliveEnabled || settled) {
            return;
          }
          if (protocolPongTimer !== undefined) {
            clearTimeout(protocolPongTimer);
          }
          protocolPongTimer = setTimeout(() => {
            protocolPongTimer = undefined;
            if (!protocolKeepaliveEnabled || settled) {
              return;
            }
            opts.runtime.error?.("mattermost websocket pong timeout — reconnecting");
            stopHealthChecks();
            ws.terminate();
          }, pongTimeoutMs);
          try {
            ws.ping();
          } catch (err) {
            if (!protocolKeepaliveEnabled || settled) {
              return;
            }
            opts.runtime.error?.(`mattermost websocket ping failed: ${String(err)}`);
            stopHealthChecks();
            ws.terminate();
          }
        };

        const scheduleProtocolPing = () => {
          if (!protocolKeepaliveEnabled || settled || protocolPingTimer !== undefined) {
            return;
          }
          protocolPingTimer = setTimeout(() => {
            protocolPingTimer = undefined;
            sendProtocolPing();
          }, pingIntervalMs);
        };

        const scheduleHealthCheck = () => {
          if (!getBotUpdateAt || !healthCheckEnabled || settled || healthCheckInFlight) {
            return;
          }
          healthCheckTimer = setTimeout(() => {
            healthCheckTimer = undefined;
            void runHealthCheck();
          }, healthCheckIntervalMs);
        };

        const runHealthCheck = async () => {
          if (!getBotUpdateAt || !healthCheckEnabled || settled || healthCheckInFlight) {
            return;
          }
          healthCheckInFlight = true;
          try {
            const current = await getBotUpdateAt();
            if (!healthCheckEnabled || settled) {
              return;
            }
            if (initialUpdateAt === undefined) {
              initialUpdateAt = current;
              return;
            }
            if (current !== initialUpdateAt) {
              opts.runtime.log?.(
                `mattermost: bot account updated (update_at changed: ${initialUpdateAt} → ${current}) — reconnecting`,
              );
              stopHealthChecks();
              ws.terminate();
            }
          } catch (err) {
            if (!healthCheckEnabled || settled) {
              return;
            }
            const label =
              initialUpdateAt === undefined
                ? "mattermost: failed to get initial update_at"
                : "mattermost: health check error";
            opts.runtime.error?.(`${label}: ${String(err)}`);
          } finally {
            healthCheckInFlight = false;
            scheduleHealthCheck();
          }
        };

        const resolveOnce = () => {
          if (settled) {
            return;
          }
          settled = true;
          stopHealthChecks();
          resolve();
        };
        const rejectOnce = (error: Error) => {
          if (settled) {
            return;
          }
          settled = true;
          stopHealthChecks();
          reject(error);
        };

        const stopEventStream = () => {
          eventStreamFailed = true;
          stopHealthChecks();
          if (!closed) {
            ws.terminate();
          }
        };

        const sendRequest = (seq: number, action: string, data: Record<string, string>) => {
          const payload = JSON.stringify({ seq, action, data });
          void captureWsEventAsync({
            url: opts.wsUrl,
            direction: "outbound",
            kind: "ws-frame",
            flowId,
            payload,
            meta: { subsystem: "mattermost-websocket", eventType: action },
          }).catch(() => {});
          ws.send(payload);
        };

        ws.on("open", () => {
          opened = true;
          void captureWsEventAsync({
            url: opts.wsUrl,
            direction: "local",
            kind: "ws-open",
            flowId,
            meta: { subsystem: "mattermost-websocket" },
          }).catch(() => {});
          opts.statusSink?.({
            connected: true,
            lifecycle: "starting",
          });
          authTimer = setTimeout(() => {
            authTimer = undefined;
            if (settled) {
              return;
            }
            opts.runtime.error?.("mattermost websocket authentication timed out — reconnecting");
            stopHealthChecks();
            ws.terminate();
          }, MATTERMOST_WEBSOCKET_AUTH_TIMEOUT_MS);
          authenticationSeq = opts.nextSeq();
          sendRequest(authenticationSeq, "authentication_challenge", { token: opts.botToken });
          if (resume) {
            // Upgrade authentication makes the challenge a no-op. The app
            // ping confirms auth on an idle stream. A proxy that stripped the
            // upgrade header still leaves the challenge available.
            resumePingSeq = opts.nextSeq();
            sendRequest(resumePingSeq, "ping", {});
          }
          scheduleProtocolPing();

          // Periodically check if the bot account was modified (e.g. disable/enable).
          // After such a cycle the WebSocket silently stops delivering events even
          // though the connection itself stays alive.  Comparing update_at detects
          // this reliably regardless of how quickly the cycle happens.
          if (getBotUpdateAt) {
            // Use a recursive timeout so only one REST poll can be in flight at a time.
            void runHealthCheck();
          }
        });

        ws.on("pong", () => {
          if (protocolPongTimer !== undefined) {
            clearTimeout(protocolPongTimer);
            protocolPongTimer = undefined;
          }
          scheduleProtocolPing();
        });

        ws.on("message", (data) => {
          if (closed || eventStreamFailed || opts.abortSignal?.aborted) {
            return;
          }
          const raw = rawDataToString(data);
          void captureWsEventAsync({
            url: opts.wsUrl,
            direction: "inbound",
            kind: "ws-frame",
            flowId,
            payload: Buffer.from(raw),
            meta: { subsystem: "mattermost-websocket" },
          }).catch(() => {});
          const frame = safeParseJsonWithSchema(MattermostWebSocketFrameSchema, raw);
          if (!frame) {
            return;
          }

          if (frame.seq_reply !== undefined) {
            if (
              !authenticated &&
              frame.status === "OK" &&
              (frame.seq_reply === authenticationSeq || frame.seq_reply === resumePingSeq)
            ) {
              authenticated = true;
              if (authTimer !== undefined) {
                clearTimeout(authTimer);
                authTimer = undefined;
              }
              opts.statusSink?.(channelReadyPatch());
            }
            return;
          }

          const handleEvent = async () => {
            if (eventStreamFailed || opts.abortSignal?.aborted) {
              return;
            }
            const seq = frame.seq;
            if (frame.event === "hello" && seq === 0) {
              const hello = safeParseWithSchema(MattermostHelloDataSchema, frame.data);
              if (hello && hello.connection_id !== cursor?.connectionId) {
                if (cursor) {
                  opts.runtime.error?.(
                    "mattermost websocket replay unavailable; server started a new event stream",
                  );
                }
                cursor = { connectionId: hello.connection_id, nextSequence: 1 };
                return;
              }
            }

            const expected = cursor?.nextSequence;
            if (seq !== undefined && expected !== undefined && seq !== expected) {
              if (seq > expected) {
                opts.runtime.error?.(
                  `mattermost websocket event sequence gap (expected ${expected}, received ${seq}); reconnecting`,
                );
                stopEventStream();
              }
              return;
            }

            if (frame.event === "reaction_added" || frame.event === "reaction_removed") {
              const payload = safeParseWithSchema(MattermostEventPayloadSchema, frame);
              const onReaction = opts.onReaction;
              if (onReaction && payload) {
                const handleReaction = async () => {
                  try {
                    await onReaction(payload);
                  } catch (err) {
                    opts.runtime.error?.(`mattermost reaction handler failed: ${String(err)}`);
                  }
                };
                const reaction = handleReaction();
                if (seq === undefined) {
                  await reaction;
                }
              }
            } else {
              const mutation = frame.event === "post_edited" || frame.event === "post_deleted";
              const receive = mutation
                ? opts.onPostMutation
                : frame.event === "posted"
                  ? opts.onPosted
                  : undefined;
              try {
                await receive?.(raw);
              } catch (err) {
                // Keep the first unpersisted sequence for the next upgrade.
                opts.runtime.error?.(
                  `mattermost posted event handling failed; terminating websocket: ${String(err)}`,
                );
                stopEventStream();
                return;
              }
            }
            if (seq !== undefined && cursor) {
              cursor.nextSequence = seq + 1;
            }
          };

          if (frame.seq === undefined) {
            return handleEvent();
          }
          // ws can emit several frames already in its receive buffer. Serialize
          // these appends and pause the transport while the buffer drains.
          if (!pendingEvents) {
            ws.pause?.();
          }
          const work = (pendingEvents ?? Promise.resolve()).then(handleEvent);
          pendingEvents = work;
          return work.finally(() => {
            if (pendingEvents === work) {
              pendingEvents = undefined;
              if (!closed && !eventStreamFailed) {
                ws.resume?.();
              }
            }
          });
        });

        ws.on("close", async (code, reason) => {
          closed = true;
          void captureWsEventAsync({
            url: opts.wsUrl,
            direction: "local",
            kind: "ws-close",
            flowId,
            closeCode: code,
            payload: reason,
            meta: { subsystem: "mattermost-websocket" },
          }).catch(() => {});
          stopHealthChecks();
          const message = reasonToString(reason);
          opts.statusSink?.({
            connected: false,
            lifecycle: "recovering",
            lastDisconnect: {
              at: Date.now(),
              status: code,
              error: message || undefined,
            },
          });
          // The next socket must use the result of any received append that was
          // in flight at close. Failed appends leave that sequence uncommitted.
          await pendingEvents;
          if (opened && authenticated) {
            resolveOnce();
            return;
          }
          if (opened) {
            rejectOnce(new WebSocketClosedBeforeAuthenticationError(code, message || undefined));
            return;
          }
          rejectOnce(new WebSocketClosedBeforeOpenError(code, message || undefined));
        });

        ws.on("error", (err) => {
          void captureWsEventAsync({
            url: opts.wsUrl,
            direction: "local",
            kind: "error",
            flowId,
            errorText: String(err),
            meta: { subsystem: "mattermost-websocket" },
          }).catch(() => {});
          opts.runtime.error?.(`mattermost websocket error: ${String(err)}`);
          opts.statusSink?.({
            connected: false,
            lifecycle: "recovering",
            lastError: String(err),
          });
          try {
            ws.close();
          } catch {}
        });
      });
    } finally {
      opts.abortSignal?.removeEventListener("abort", onAbort);
    }
  };
}

function reasonToString(reason: Buffer | string | undefined): string {
  if (!reason) {
    return "";
  }
  if (typeof reason === "string") {
    return reason;
  }
  return reason.length > 0 ? reason.toString("utf8") : "";
}

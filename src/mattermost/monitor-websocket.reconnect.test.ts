import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { resolveMattermostAccount } from "./accounts.js";
import { createMattermostIngressQueue } from "./ingress-queue.js";
import { resolveMattermostMonitorInboundAccess } from "./monitor-auth.js";
import { createMattermostIngressMonitor } from "./monitor-ingress.js";
import { createMattermostConnectOnce } from "./monitor-websocket.js";

type IngressOptions = Parameters<typeof createMattermostIngressMonitor>[0];
type IngressPayload = Parameters<NonNullable<IngressOptions["queue"]>["enqueue"]>[1];

it("replays from a failed SQLite append and uses normal ingress deduplication and sender policy", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "mattermost-reconnect-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const listening = once(server, "listening");
  const streamId = "a".repeat(26);
  const token = "fixture-token";
  const runtime = {
    log: vi.fn(),
    error: vi.fn(),
    exit: (code: number): never => {
      throw new Error(`exit ${code}`);
    },
  };
  const queue = createMattermostIngressQueue<IngressPayload>({ accountId: "default", stateDir });
  const append = queue.enqueue.bind(queue);
  let storageAvailable = false;
  const enqueue = vi.spyOn(queue, "enqueue").mockImplementation(async (...args) => {
    if (args[0] === "retry" && !storageAvailable) {
      throw new Error("fixture SQLite unavailable");
    }
    return await append(...args);
  });
  const cfg = {
    channels: { mattermost: { groupPolicy: "allowlist" as const, groupAllowFrom: ["allowed"] } },
  };
  const account = resolveMattermostAccount({ cfg });
  const policyChecks: string[] = [];
  const runs: string[] = [];
  const mutations: string[] = [];
  const ingress = createMattermostIngressMonitor({
    accountId: "default",
    queue,
    runtime,
    dispatch: async (post, frame) => {
      if (frame.event !== "posted") {
        mutations.push(`${frame.event}:${post.id}`);
        return;
      }
      policyChecks.push(post.id);
      const access = await resolveMattermostMonitorInboundAccess({
        account,
        cfg,
        senderId: post.user_id,
        senderName: post.user_id,
        channelId: "room",
        kind: "channel",
        groupPolicy: "allowlist",
        storeAllowFrom: [],
        allowTextCommands: false,
        hasControlCommand: false,
      });
      if (access.ingress.decision === "allow") {
        runs.push(post.id);
      }
    },
  });
  const post = (
    seq: number,
    id: string,
    userId = "allowed",
    event: "posted" | "post_edited" = "posted",
  ) => JSON.stringify({
    event,
    seq,
    data: {
      channel_type: "O",
      post: JSON.stringify({ id, channel_id: "room", user_id: userId, message: id, edit_at: 100 }),
    },
  });

  server.on("connection", (socket, upgrade) => {
    socket.on("message", (raw) => {
      const request = JSON.parse(String(raw)) as { action: string; seq: number };
      if (request.action === "authentication_challenge" && !upgrade.headers.authorization) {
        socket.send(JSON.stringify({ event: "hello", seq: 0, data: { connection_id: streamId } }));
      } else if (request.action !== "ping" || upgrade.headers.authorization !== `Bearer ${token}`) {
        return;
      }
      socket.send(JSON.stringify({ status: "OK", seq_reply: request.seq }));
    });
  });

  const attempts: Promise<void>[] = [];
  try {
    await listening;
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected loopback websocket address");
    }
    let seq = 0;
    const statusSink = vi.fn();
    const connectOnce = createMattermostConnectOnce({
      wsUrl: `ws://127.0.0.1:${address.port}/api/v4/websocket`,
      botToken: token,
      runtime,
      statusSink,
      nextSeq: () => ++seq,
      onPosted: ingress.receive,
      onPostMutation: ingress.receive,
    });
    const connect = async () => {
      const accepted = new Promise<{ socket: WebSocket; upgrade: IncomingMessage }>((resolve) => {
        server.once("connection", (socket, upgrade) => resolve({ socket, upgrade }));
      });
      const done = connectOnce();
      attempts.push(done);
      void done.catch(() => {});
      return { ...(await accepted), done };
    };

    const first = await connect();
    await vi.waitFor(() =>
      expect(statusSink).toHaveBeenCalledWith(expect.objectContaining({ lifecycle: "ready" })),
    );
    first.socket.send(post(1, "initial"));
    await vi.waitFor(() => expect(runs).toEqual(["initial"]));
    first.socket.send('{"event":"status_change","seq":2}');
    first.socket.send(post(3, "retry"));
    first.socket.send(post(4, "denied", "outside-allowlist"));
    await first.done;
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("fixture SQLite unavailable"));
    const [initial, ...failed] = enqueue.mock.calls.map(([id]) => id);
    expect(initial).toBe("initial");
    expect(new Set(failed)).toEqual(new Set(["retry"]));

    storageAvailable = true;
    statusSink.mockClear();
    const second = await connect();
    const query = new URL(second.upgrade.url ?? "/", "http://localhost").searchParams;
    expect(Object.fromEntries(query)).toEqual({ connection_id: streamId, sequence_number: "3" });
    expect(second.upgrade.headers.authorization).toBe(`Bearer ${token}`);
    second.socket.send(post(3, "retry"));
    second.socket.send(post(4, "denied", "outside-allowlist"));
    second.socket.send(post(5, "initial"));
    second.socket.send(post(6, "initial", "allowed", "post_edited"));
    await vi.waitFor(() =>
      expect(statusSink).toHaveBeenCalledWith(expect.objectContaining({ lifecycle: "ready" })),
    );
    await vi.waitFor(() => expect(mutations).toEqual(["post_edited:initial"]));
    await ingress.waitForIdle();
    expect(policyChecks).toEqual(["initial", "retry", "denied"]);
    expect(runs).toEqual(["initial", "retry"]);
    second.socket.close();
    await second.done;
  } finally {
    for (const socket of server.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.allSettled(attempts);
    await ingress.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

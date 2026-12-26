import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { listMessageReceiptPlatformIds } from "openclaw/plugin-sdk/channel-outbound";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import { chunkTextForOutbound } from "openclaw/plugin-sdk/text-chunking";
import { chunkMarkdownTextWithMode } from "openclaw/plugin-sdk/reply-chunking";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { describe, expect, it, vi } from "vitest";
import { mattermostPlugin } from "../channel.js";
import { setMattermostRuntime } from "../runtime.js";
import { deliverMattermostReplyPayload } from "./reply-delivery.js";
import { sendMessageMattermost } from "./send.js";
import { MATTERMOST_LEGACY_TEXT_LIMIT } from "./text-limits.js";

const channelId = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
const botId = "bbbbbbbbbbbbbbbbbbbbbbbbbb";
const recipientId = "cccccccccccccccccccccccccc";
const rootId = "rrrrrrrrrrrrrrrrrrrrrrrrrr";
const quotedPostId = "qqqqqqqqqqqqqqqqqqqqqqqqqq";
const fileId = (n: number) => String(n).padStart(26, "f");

type FixtureOptions = {
  count?: number;
  uploadFailure?: number;
  postFailure?: number;
  missingId?: number;
  byteLimit?: number;
  textLimit?: number;
  chunkMode?: "length" | "newline";
  quotedPost?: Record<string, unknown>;
  postResponse?: Record<string, unknown>;
  afterUpload?: (count: number) => void;
  afterPost?: (count: number) => void;
};

async function fixture(
  options: FixtureOptions,
  run: (f: {
    cfg: Parameters<typeof sendMessageMattermost>[2]["cfg"];
    files: string[];
    directory: string;
    requests: Array<{ path: string; method: string; body: string }>;
  }) => Promise<void>,
) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "mattermost-group-")));
  const files = Array.from({ length: options.count ?? 2 }, (_, i) => path.join(directory, `${i}.txt`));
  await Promise.all(files.map((file, i) => writeFile(file, `file${i}`)));
  const requests: Array<{ path: string; method: string; body: string }> = [];
  let uploads = 0;
  let posts = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push({ path: request.url!, method: request.method!, body });
      let result: unknown;
      let status = 201;
      if (request.url === `/api/v4/posts/${quotedPostId}` && request.method === "GET") {
        status = 200;
        result = { id: quotedPostId, channel_id: channelId, root_id: rootId, ...options.quotedPost };
      } else if (request.url === "/api/v4/users/me") {
        status = 200;
        result = { id: botId, username: "fixture-bot" };
      } else if (request.url === "/api/v4/channels/direct") {
        result = { id: channelId, type: "D" };
      } else if (request.url === "/api/v4/files") {
        uploads++;
        status = uploads === options.uploadFailure ? 500 : 201;
        result = { file_infos: [{ id: fileId(uploads) }] };
        options.afterUpload?.(uploads);
      } else {
        posts++;
        status = posts === options.postFailure ? 500 : 201;
        result = posts === options.missingId ? {} : {
          id: `post-${posts}`, channel_id: channelId, ...JSON.parse(body), ...options.postResponse,
        };
        options.afterPost?.(posts);
      }
      const reply = () => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(result));
      };
      if (options.afterPost && request.url?.startsWith("/api/v4/posts")) {
        setImmediate(reply);
      } else {
        reply();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const core = {
    logging: { getChildLogger: () => ({ warn() {}, debug() {} }), shouldLogVerbose: () => false },
    channel: {
      activity: { record() {} },
      text: {
        convertMarkdownTables: (s: string) => s,
        resolveChunkMode: () => "length",
        chunkMarkdownTextWithMode: chunkTextForOutbound,
      },
    },
  } as unknown as PluginRuntime;
  setMattermostRuntime(core);
  try {
    await run({
      cfg: {
        agents: { defaults: { workspace: directory } },
        channels: { mattermost: {
          botToken: "fixture", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          textChunkLimit: options.textLimit,
          streaming: { chunkMode: options.chunkMode },
          mediaMaxMb: options.byteLimit === undefined ? undefined : options.byteLimit / 1024 / 1024,
          network: { dangerouslyAllowPrivateNetwork: true }, interactions: { blocks: false },
        } },
      },
      directory, files, requests,
    });
  } finally {
    server.close();
    await once(server, "close");
    await rm(directory, { recursive: true, force: true });
  }
}

describe("Mattermost scheduled delivery receipts", () => {
  it.each([`channel:${channelId}`, `user:${recipientId}`])(
    "reports the confirmed route for %s",
    async (to) => {
      await fixture({}, async ({ cfg, requests }) => {
        const onDeliveryResult = vi.fn();
        const result = await mattermostPlugin.message!.send!.text!({
          cfg,
          to,
          text: "scheduled report",
          threadId: rootId,
          onDeliveryResult,
        });
        const source = {
          channel: "mattermost",
          messageId: "post-1",
          target: { kind: "conversation", id: to },
          meta: { mattermostChannelId: channelId },
        };
        const expected = {
          messageId: "post-1",
          target: source.target,
          receipt: {
            platformMessageIds: ["post-1"],
            parts: [{ replyToId: rootId, raw: source }],
            raw: [source],
          },
        };
        expect(onDeliveryResult).toHaveBeenCalledTimes(1);
        expect(onDeliveryResult.mock.calls[0]?.[0]).toMatchObject(expected);
        expect(result).toMatchObject(expected);
        expect(result.receipt.raw).toEqual([source]);
        expect(requests.filter(({ path }) => path === "/api/v4/posts")).toEqual([
          {
            path: "/api/v4/posts",
            method: "POST",
            body: JSON.stringify({
              channel_id: channelId,
              message: "scheduled report",
              root_id: rootId,
            }),
          },
        ]);
      });
    },
  );

  it.each([
    { missingId: 1 },
    { postResponse: { channel_id: recipientId } },
    { postResponse: { root_id: "" } },
  ])("preserves uncertainty after an accepted response with %j", async (options) => {
    await fixture(options, async ({ cfg, requests }) => {
      const onDeliveryResult = vi.fn();
      await expect(mattermostPlugin.message!.send!.text!({
        cfg,
        to: `channel:${channelId}`,
        text: "scheduled report",
        threadId: rootId,
        onDeliveryResult,
      })).rejects.toMatchObject({ deliveryResult: { messageIds: [], visibleReplySent: true } });
      expect(onDeliveryResult).not.toHaveBeenCalled();
      expect(requests.filter(({ path }) => path === "/api/v4/posts")).toHaveLength(1);
    });
  });
});

async function prepareAndSend(f: Parameters<Parameters<typeof fixture>[1]>[0], extra = {}) {
  const payload = await mattermostPlugin.actions!.prepareSendPayload!({
    ctx: { cfg: f.cfg, channel: "mattermost", action: "send", params: {
      attachments: f.files.map((filePath) => ({ filePath })), ...extra,
    } },
    to: `channel:${channelId}`, payload: { text: "caption" },
  });
  return await mattermostPlugin.outbound!.sendPayload!({
    cfg: f.cfg, to: `channel:${channelId}`, text: "caption", payload: payload!,
    replyToId: rootId, silent: true, mediaLocalRoots: [f.directory],
    deliveryQueueId: "grouped-intent", deliveryPartIndex: 0, deliveryPartCount: 1,
  });
}

describe("Mattermost exact-post quotes", () => {
  const target = `channel:${channelId}`;

  async function prepareQuote(
    f: Parameters<Parameters<typeof fixture>[1]>[0],
    to = target,
    threadId = rootId,
  ) {
    return await mattermostPlugin.actions!.prepareSendPayload!({
      ctx: {
        cfg: f.cfg, channel: "mattermost", action: "send",
        accountId: "default", requesterAccountId: "default",
        params: { quotePostId: quotedPostId },
        toolContext: {
          currentChannelProvider: "mattermost", currentChannelId: target, currentThreadTs: rootId,
        },
      },
      to, threadId, payload: { text: "I will follow up." },
    });
  }

  it("links the particular reply, quotes it as inert text, and posts under the original root", async () => {
    await fixture({ count: 0, quotedPost: {
      message: "Can @channel check `[this]`? " + "x".repeat(300) + " END_MARKER",
    } }, async (f) => {
      const payload = await prepareQuote(f);
      const result = await mattermostPlugin.outbound!.sendPayload!({
        cfg: f.cfg, to: target, threadId: rootId, text: payload!.text!, payload: payload!,
      });
      expect(f.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        `GET /api/v4/posts/${quotedPostId}`, "POST /api/v4/posts",
      ]);
      const post = JSON.parse(f.requests[1]!.body);
      expect(post.root_id).toBe(rootId);
      expect(post.message).toContain("> ``Can ＠channel check `[this]`? ");
      expect(post.message).toContain(`/_redirect/pl/${quotedPostId}`);
      expect(post.message).toContain("\n\nI will follow up.");
      expect(post.message).not.toContain("@channel");
      expect(post.message).not.toContain("END_MARKER");
      expect(listMessageReceiptPlatformIds(result.receipt)).toEqual(["post-1"]);
    });
  });

  it.each([
    ["foreign channel", { channel_id: "b".repeat(26) }],
    ["other thread", { root_id: "z".repeat(26) }],
    ["deleted post", { delete_at: 1 }],
  ])("does not prepare a quote from a %s", async (_label, quotedPost) => {
    await fixture({ count: 0, quotedPost }, async (f) => {
      await expect(prepareQuote(f)).rejects.toThrow("quote source");
      expect(f.requests.map(({ method }) => method)).toEqual(["GET"]);
    });
  });

  it("rejects a different destination before reading the post", async () => {
    await fixture({ count: 0 }, async (f) => {
      await expect(prepareQuote(f, `channel:${"b".repeat(26)}`)).rejects.toThrow("current Mattermost");
      await expect(prepareQuote(f, target, "z".repeat(26))).rejects.toThrow("current Mattermost");
      expect(f.requests).toEqual([]);
    });
  });
});

describe("Mattermost attachment collections", () => {
  it("keeps a Markdown link intact across the default file caption limit", async () => {
    await fixture({ count: 1 }, async (f) => {
      const sentence = "The finance team reviewed the totals and approved the revised figures. ";
      const prose = sentence
        .repeat(Math.ceil(MATTERMOST_LEGACY_TEXT_LIMIT / sentence.length))
        .slice(0, MATTERMOST_LEGACY_TEXT_LIMIT - 20);
      const prefix = prose.slice(0, prose.lastIndexOf(" "));
      const link = "[the final quarterly budget workbook](https://reports.example.test/budget/april)";
      const continuation = `${link} before signing.`;
      const text = `${prefix} ${continuation}`;
      const result = await mattermostPlugin.outbound!.sendPayload!({
        cfg: f.cfg,
        to: `channel:${channelId}`,
        text,
        payload: { text, mediaUrl: f.files[0] },
        replyToId: rootId,
        mediaLocalRoots: [f.directory],
      });

      expect(f.requests.map((request) => request.path)).toEqual([
        "/api/v4/files",
        "/api/v4/posts",
        "/api/v4/posts",
      ]);
      const posts = f.requests.slice(1).map(({ body }) => JSON.parse(body));
      expect(posts.map(({ message, root_id, file_ids }) => [message, root_id, file_ids])).toEqual([
        [prefix, rootId, [fileId(1)]],
        [continuation, rootId, undefined],
      ]);
      expect(listMessageReceiptPlatformIds(result.receipt)).toEqual(["post-1", "post-2"]);
    });
  });

  it.each([undefined, 2])("keeps single-file caption continuations and receipts in the source thread (failure %s)", async (postFailure) => {
    await fixture({ count: 1, textLimit: 8, postFailure }, async (f) => {
      const text = "abcdefgh ijklmnop qrstuvwx";
      const delivered = vi.fn();
      const send = mattermostPlugin.outbound!.sendPayload!({
        cfg: f.cfg, to: `channel:${channelId}`, text,
        payload: { text, mediaUrl: f.files[0], channelData: { mattermost: {
          presentationButtons: [[{ text: "Open", callback_data: "open" }]],
        } } },
        replyToId: rootId, silent: true, mediaLocalRoots: [f.directory],
        onDeliveryResult: delivered,
      });
      if (postFailure) {
        await expect(send).rejects.toMatchObject({
          deliveryResult: { messageIds: ["post-1"], visibleReplySent: true },
        });
      } else {
        expect(listMessageReceiptPlatformIds((await send).receipt)).toEqual(["post-1", "post-2", "post-3"]);
      }
      const chunks = ["abcdefgh", "ijklmnop", ...(postFailure ? [] : ["qrstuvwx"])];
      expect(f.requests.map(({ path }) => path)).toEqual([
        "/api/v4/files", ...chunks.map(() => "/api/v4/posts?silent=true"),
      ]);
      const posts = f.requests.slice(1).map(({ body }) => JSON.parse(body));
      expect(posts.map(({ message, root_id }) => [message, root_id])).toEqual(
        chunks.map((chunk) => [chunk, rootId]),
      );
      expect(posts[0]).toMatchObject({ file_ids: [fileId(1)], props: { attachments: expect.any(Array) } });
      expect(posts.slice(1).every((post) => !post.file_ids && !post.props?.attachments)).toBe(true);
      expect(delivered).toHaveBeenCalledTimes(postFailure ? 1 : 3);
    });
  });

  it("converts a local link in a message-tool send without uploading the referenced file", async () => {
    await fixture({}, async (f) => {
      const text = `[Local report](<${f.files[0]}>) and [PR](https://example.com/pull/42)`;
      const visible = "Local report and [PR](https://example.com/pull/42)";
      const result = await mattermostPlugin.message!.send!.text!({
        cfg: f.cfg, to: `channel:${channelId}`, text, threadId: rootId,
      });

      expect(f.requests.map((request) => request.path)).toEqual(["/api/v4/posts"]);
      expect(JSON.parse(f.requests[0].body)).toMatchObject({ message: visible, root_id: rootId });
      expect(listMessageReceiptPlatformIds(result.receipt)).toEqual(["post-1"]);
    });
  });

  it("attaches only the explicitly selected file in an ordinary threaded reply", async () => {
    await fixture({}, async (f) => {
      const text = `[Referenced](<${f.files[0]}>) with attached report`;
      const result = await deliverMattermostReplyPayload({
        cfg: f.cfg,
        core: { channel: { text: {
          convertMarkdownTables: (value: string) => value,
          resolveChunkMode: () => "length",
        } } } as unknown as PluginRuntime,
        payload: { text, mediaUrl: f.files[1] },
        channelId,
        accountId: "default",
        agentId: "main",
        replyToId: rootId,
        textLimit: 16383,
        tableMode: "off",
        sendMessage: sendMessageMattermost,
      });

      expect(f.requests.map((request) => request.path)).toEqual(["/api/v4/files", "/api/v4/posts"]);
      expect(f.requests[0].body).toContain("file1");
      expect(f.requests[0].body).not.toContain("file0");
      expect(JSON.parse(f.requests[1].body)).toMatchObject({
        message: "Referenced with attached report",
        root_id: rootId,
        file_ids: [fileId(1)],
      });
      expect(result).toMatchObject({ content: "Referenced with attached report", visibleReplySent: true });
      expect(listMessageReceiptPlatformIds(result.receipt)).toEqual(["post-1"]);
    });
  });

  it.each([
    { grouped: false, silent: false, missingId: false },
    { grouped: false, silent: true, missingId: false },
    { grouped: true, silent: false, missingId: false },
    { grouped: true, silent: true, missingId: false },
    { grouped: false, silent: false, missingId: true },
    { grouped: false, silent: true, missingId: true },
    { grouped: true, silent: false, missingId: true },
    { grouped: true, silent: true, missingId: true },
  ])("settles an accepted create receipt after caller cancellation %j", async ({ grouped, silent, missingId }) => {
    const controller = new AbortController();
    await fixture({
      missingId: missingId ? 1 : undefined,
      afterPost: () => controller.abort(new Error("caller retired after provider acceptance")),
    }, async (f) => {
      const delivered = vi.fn();
      const ctx = {
        cfg: f.cfg, to: `channel:${channelId}`, text: "caption", silent,
        signal: controller.signal, onDeliveryResult: delivered,
      };
      const sending = grouped
        ? mattermostPlugin.message!.send!.payload!({
            ...ctx, payload: { text: ctx.text, mediaUrls: f.files },
            mediaLocalRoots: [f.directory],
          })
        : mattermostPlugin.message!.send!.text!(ctx);
      if (missingId) {
        const error = await sending.catch((e: unknown) => e);
        expect(isChannelPartialDeliveryError(error)).toBe(true);
        expect(error).toMatchObject({
          deliveryResult: { visibleReplySent: true, messageIds: [] },
        });
        expect(delivered).not.toHaveBeenCalled();
      } else {
        const result = await sending;
        expect(listMessageReceiptPlatformIds(result.receipt)).toEqual(["post-1"]);
        expect(delivered).toHaveBeenCalledOnce();
      }
      expect(controller.signal.aborted).toBe(true);
      expect(f.requests.map((r) => r.path)).toEqual([
        ...(grouped ? ["/api/v4/files", "/api/v4/files"] : []),
        `/api/v4/posts${silent ? "?silent=true" : ""}`,
      ]);
    });
  });

  it.each([false, true])("rejects cancelled silent=%s before dispatch without a create", async (silent) => {
    await fixture({}, async (f) => {
      for (const beforeCall of [true, false]) {
        const controller = new AbortController();
        if (beforeCall) controller.abort(new Error("already retired"));
        const error = await mattermostPlugin.message!.send!.text!({
          cfg: f.cfg, to: `channel:${channelId}`, text: "cancelled", silent,
          signal: controller.signal,
          onPlatformSendDispatch: () => { controller.abort(new Error("retired in handoff")); },
        }).catch((e: unknown) => e);
        if (beforeCall) {
          expect(error).toBeInstanceOf(Error);
          expect(String(error)).toContain("already retired");
        } else {
          expect(error).toBeInstanceOf(PlatformMessageNotDispatchedError);
        }
        expect(isChannelPartialDeliveryError(error)).toBe(false);
        expect(f.requests).toEqual([]);
      }
    });
  });

  it("keeps the accepted group receipt when cancellation fences a caption overflow", async () => {
    const controller = new AbortController();
    await fixture({
      textLimit: 8,
      afterPost: () => controller.abort(new Error("retired before overflow")),
    }, async (f) => {
      const delivered = vi.fn();
      const error = await mattermostPlugin.message!.send!.payload!({
        cfg: f.cfg, to: `channel:${channelId}`, text: "first caption and overflow",
        payload: { text: "first caption and overflow", mediaUrls: f.files },
        signal: controller.signal, mediaLocalRoots: [f.directory],
        onDeliveryResult: delivered,
      }).catch((e: unknown) => e);
      expect(isChannelPartialDeliveryError(error)).toBe(true);
      expect(error).toMatchObject({
        deliveryResult: { visibleReplySent: true, messageIds: ["post-1"] },
      });
      expect(delivered).toHaveBeenCalledOnce();
      expect(f.requests.map((r) => r.path)).toEqual([
        "/api/v4/files", "/api/v4/files", "/api/v4/posts",
      ]);
    });
  });

  it("opts into intact host payload routing and groups through the published message bridge", async () => {
    expect(mattermostPlugin.outbound!.sendPayloadGroupsMedia).toBe(true);
    await fixture({}, async (f) => {
      const delivered = vi.fn();
      const result = await mattermostPlugin.message!.send!.payload!({
        cfg: f.cfg, to: `channel:${channelId}`, text: "caption",
        payload: { text: "caption", mediaUrls: f.files },
        mediaLocalRoots: [f.directory], threadId: rootId, silent: true,
        deliveryQueueId: "host-payload", deliveryPartIndex: 0, deliveryPartCount: 1,
        onDeliveryResult: delivered,
      });
      expect(f.requests.map((r) => r.path)).toEqual([
        "/api/v4/files", "/api/v4/files", "/api/v4/posts?silent=true",
      ]);
      expect(JSON.parse(f.requests[2].body)).toMatchObject({
        root_id: rootId, file_ids: [fileId(1), fileId(2)],
        props: { openclaw_delivery: { part_index: 0, part_count: 1 } },
      });
      expect(listMessageReceiptPlatformIds(result.receipt)).toEqual(["post-1"]);
      expect(delivered).toHaveBeenCalledOnce();
      expect(listMessageReceiptPlatformIds(delivered.mock.calls[0][0].receipt)).toEqual(["post-1"]);
    });
  });

  it.each([{}, { attachmentText: "detail" }])("uploads in order then creates one post through public action/payload seams %j", async (extra) => {
    await fixture({}, async (f) => {
      const result = await prepareAndSend(f, extra);
      expect(f.requests.map((r) => r.path)).toEqual(["/api/v4/files", "/api/v4/files", "/api/v4/posts?silent=true"]);
      expect(f.requests[0].body).toContain('filename="0.txt"');
      expect(f.requests[1].body).toContain('filename="1.txt"');
      const post = JSON.parse(f.requests[2].body);
      expect(post).toMatchObject({
        message: "caption", root_id: rootId, file_ids: [fileId(1), fileId(2)],
        props: { openclaw_delivery: { part_index: 0, part_count: 1 } },
      });
      expect(post.props.openclaw_delivery.signature).toBe(createHmac("sha256", "grouped-intent")
        .update(JSON.stringify(["openclaw.mattermost.delivery.v1", channelId, rootId, 0, 1])).digest("base64url"));
      expect(result.messageId).toBe("post-1");
      expect(listMessageReceiptPlatformIds(result.receipt!)).toEqual(["post-1"]);
    });
  });

  it("keeps ten files on a single post", async () => {
    await fixture({ count: 10 }, async (f) => {
      await prepareAndSend(f);
      expect(f.requests).toHaveLength(11);
      expect(JSON.parse(f.requests[10].body).file_ids).toHaveLength(10);
    });
  });

  it("delivers the wallpaper preview and package as two posts on the inbound reply path", async () => {
    await fixture({ count: 3, byteLimit: 1024 ** 3 }, async (f) => {
      const sizes = [560216, 4724664, 20564099];
      for (const [index, size] of sizes.entries()) {
        await writeFile(f.files[index]!, Buffer.alloc(size, 97));
      }
      const result = await deliverMattermostReplyPayload({
        cfg: f.cfg,
        core: {
          channel: { text: { convertMarkdownTables: (s: string) => s, resolveChunkMode: () => "length" } },
        } as unknown as PluginRuntime,
        payload: { text: "Arrow", mediaUrls: f.files },
        channelId, accountId: "default", agentId: "main", replyToId: rootId,
        textLimit: 4096, tableMode: "off", sendMessage: sendMessageMattermost,
      });
      expect(result.messageIds).toEqual(["post-1", "post-2"]);
      const posts = f.requests.filter(r => r.path === "/api/v4/posts").map(r => JSON.parse(r.body));
      expect(posts).toMatchObject([
        { message: "Arrow", root_id: rootId, file_ids: [fileId(1), fileId(2)] },
        { message: "", root_id: rootId, file_ids: [fileId(3)] },
      ]);
    });
  });

  it("isolates a file larger than the group budget within the configured single-file limit", async () => {
    await fixture({ count: 3, byteLimit: 32 * 1024 ** 2 }, async (f) => {
      await writeFile(f.files[1]!, Buffer.alloc(20 * 1024 ** 2 + 1, 97));
      await prepareAndSend(f);
      const posts = f.requests.filter(r => r.path.includes("/posts")).map(r => JSON.parse(r.body));
      expect(posts.map(post => post.file_ids)).toEqual([[fileId(1)], [fileId(2)], [fileId(3)]]);
      expect(posts.map(post => post.props.openclaw_delivery.part_count)).toEqual([3, 3, 3]);
    });
  });

  it("continues past an upload failure and reports accepted posts without reposting the caption", async () => {
    await fixture({ count: 3, uploadFailure: 2, byteLimit: 8 }, async (f) => {
      const error = await prepareAndSend(f).catch((err: unknown) => err);
      expect(error).toMatchObject({
        sentBeforeError: true,
        deliveryResult: { messageIds: ["post-1", "post-2"], visibleReplySent: true, content: "caption" },
      });
      const posts = f.requests.filter(r => r.path.includes("/posts")).map(r => JSON.parse(r.body));
      expect(posts).toMatchObject([
        { message: "caption", file_ids: [fileId(1)], root_id: rootId },
        { message: "", file_ids: [fileId(3)], root_id: rootId },
      ]);
    });
  });

  it.each(["host payload", "inbound reply", "message action"])(
    "delivers twelve attachments in two ordered posts through the %s path",
    async (seam) => {
      // Each group fits the budget. All twelve together exceed it.
      await fixture({ count: 12, byteLimit: 36 }, async (f) => {
        const delivered = vi.fn();
        const payload = { text: "caption", mediaUrls: f.files };
        const result = seam === "host payload"
          ? await mattermostPlugin.message!.send!.payload!({
              cfg: f.cfg, to: `channel:${channelId}`, text: payload.text, payload,
              mediaLocalRoots: [f.directory], threadId: rootId,
              deliveryQueueId: "resumed-final", deliveryPartCount: 1, deliveryPartIndex: 0,
              onDeliveryResult: delivered,
            })
          : seam === "inbound reply"
            ? await deliverMattermostReplyPayload({
                cfg: f.cfg, core: {
                  channel: { text: { convertMarkdownTables: (s: string) => s, resolveChunkMode: () => "length" } },
                } as unknown as PluginRuntime,
                payload, channelId, accountId: "default", agentId: "main", replyToId: rootId,
                textLimit: 4096, tableMode: "off", sendMessage: sendMessageMattermost,
              })
            : await prepareAndSend(f);

        const uploads = f.requests.filter((r) => r.path === "/api/v4/files");
        expect(uploads.map((r) => r.body.match(/filename="([^"]+)"/)?.[1]))
          .toEqual(f.files.map((file) => path.basename(file)));
        const postPath = seam === "message action" ? "/api/v4/posts?silent=true" : "/api/v4/posts";
        // Signed intents need the exact byte-split post count before creating post 1.
        const expectedPaths = seam === "inbound reply"
          ? [...Array(6).fill("/api/v4/files"), postPath, ...Array(6).fill("/api/v4/files"), postPath]
          : [...Array(12).fill("/api/v4/files"), postPath, postPath];
        expect(f.requests.map((r) => r.path)).toEqual(expectedPaths);
        const posts = f.requests.filter((r) => r.path === postPath).map((r) => JSON.parse(r.body));
        expect(posts.map(({ message, root_id, file_ids }) => ({ message, root_id, file_ids }))).toEqual([
          { message: "caption", root_id: rootId, file_ids: Array.from({ length: 6 }, (_, i) => fileId(i + 1)) },
          { message: "", root_id: rootId, file_ids: Array.from({ length: 6 }, (_, i) => fileId(i + 7)) },
        ]);
        expect(listMessageReceiptPlatformIds(result.receipt!)).toEqual(["post-1", "post-2"]);
        if (seam === "host payload") {
          expect(delivered.mock.calls.map(([entry]) => listMessageReceiptPlatformIds(entry.receipt)))
            .toEqual([["post-1"], ["post-2"]]);
          expect(posts.map((post) => [post.props.openclaw_delivery.part_index, post.props.openclaw_delivery.part_count]))
            .toEqual([[0, 2], [1, 2]]);
        }
      });
    },
  );

  it.each(["post rejection", "missing id", "cancelled"] as const)(
    "reports the accepted prefix and stops attachment delivery on %s",
    async (failure) => {
      const controller = new AbortController();
      await fixture({
        count: 21,
        byteLimit: 42,
        postFailure: failure === "post rejection" ? 2 : undefined,
        missingId: failure === "missing id" ? 2 : undefined,
        afterPost: (count) => {
          if (failure === "cancelled" && count === 1) {
            controller.abort(new Error("retired after first batch"));
          }
        },
      }, async (f) => {
        const delivered = vi.fn();
        const dispatch = vi.fn();
        const error = await mattermostPlugin.message!.send!.payload!({
          cfg: f.cfg, to: `channel:${channelId}`, text: "caption",
          payload: { text: "caption", mediaUrls: f.files },
          mediaLocalRoots: [f.directory], threadId: rootId, signal: controller.signal,
          onPlatformSendDispatch: dispatch, onDeliveryResult: delivered,
        }).catch((cause: unknown) => cause);

        expect(isChannelPartialDeliveryError(error)).toBe(true);
        expect(error).toMatchObject({
          deliveryResult: { visibleReplySent: true, messageIds: ["post-1"], content: "caption" },
        });
        expect(delivered.mock.calls.map(([entry]) => entry.messageId)).toEqual(["post-1"]);
        const lastCreateAttempt = failure === "post rejection" || failure === "missing id";
        expect(dispatch).toHaveBeenCalledTimes(lastCreateAttempt ? 2 : 1);
        const remainingUploads = lastCreateAttempt ? 7 : 0;
        expect(f.requests.map((r) => r.path)).toEqual([
          ...Array(7).fill("/api/v4/files"), "/api/v4/posts",
          ...Array(remainingUploads).fill("/api/v4/files"),
          ...(lastCreateAttempt ? ["/api/v4/posts"] : []),
        ]);
        if (lastCreateAttempt) {
          expect(JSON.parse(f.requests.at(-1)!.body)).toMatchObject({
            message: "", root_id: rootId, file_ids: Array.from({ length: 7 }, (_, i) => fileId(i + 8)),
          });
        }
      });
    },
  );

  it("sends remaining media batches before caption overflow and marks the actual post count", async () => {
    await fixture({ count: 11, textLimit: 8 }, async (f) => {
      const text = "abcdefgh ijklmnop";
      const result = await mattermostPlugin.outbound!.sendPayload!({
        cfg: f.cfg, to: `channel:${channelId}`, text, payload: { text, mediaUrls: f.files },
        mediaLocalRoots: [f.directory], replyToId: rootId,
        deliveryQueueId: "media-and-text", deliveryPartIndex: 0, deliveryPartCount: 1,
      });
      const posts = f.requests.filter((r) => r.path === "/api/v4/posts").map((r) => JSON.parse(r.body));
      expect(posts.map((post) => [post.message, post.file_ids?.length, post.root_id])).toEqual([
        ["abcdefgh", 6, rootId], ["", 5, rootId], ["ijklmnop", undefined, rootId],
      ]);
      expect(posts.map((post) => [post.props.openclaw_delivery.part_index, post.props.openclaw_delivery.part_count]))
        .toEqual([[0, 3], [1, 3], [2, 3]]);
      expect(listMessageReceiptPlatformIds(result.receipt!)).toEqual(["post-1", "post-2", "post-3"]);
    });
  });

  it("signs the actual count after splitting a later batch by bytes", async () => {
    await fixture({ count: 21, byteLimit: 42 }, async (f) => {
      await writeFile(f.files[8]!, "x".repeat(40));
      await prepareAndSend(f);
      const posts = f.requests.filter(r => r.path.includes("/posts")).map(r => JSON.parse(r.body));
      expect(posts.map(post => post.file_ids.length)).toEqual([7, 1, 1, 5, 7]);
      expect(posts.flatMap(post => post.file_ids)).toEqual(f.files.map((_, i) => fileId(i + 1)));
      expect(posts.map(post => post.props.openclaw_delivery.part_count)).toEqual([5, 5, 5, 5, 5]);
    });
  });

  it("reports every accepted batch when a later upload fails", async () => {
    await fixture({ count: 21, uploadFailure: 9 }, async (f) => {
      const delivered = vi.fn();
      const error = await mattermostPlugin.message!.send!.payload!({
        cfg: f.cfg, to: `channel:${channelId}`, text: "caption",
        payload: { text: "caption", mediaUrls: f.files },
        mediaLocalRoots: [f.directory], threadId: rootId, onDeliveryResult: delivered,
      }).catch((cause: unknown) => cause);
      const ids = ["post-1", "post-2", "post-3"];
      expect(error).toMatchObject({
        deliveryResult: { visibleReplySent: true, messageIds: ids, content: "caption" },
      });
      expect(delivered.mock.calls.map(([entry]) => entry.messageId)).toEqual(ids);
      const posts = f.requests.filter(r => r.path.includes("/posts")).map(r => JSON.parse(r.body));
      expect(posts.flatMap(post => post.file_ids)).toEqual(
        f.files.map((_, i) => fileId(i + 1)).filter(id => id !== fileId(9)),
      );
    });
  });

  it.each(["upload", "local-root", "ssrf"])("delivers only the allowed file after %s failure", async (failure) => {
    await fixture({ uploadFailure: failure === "upload" ? 2 : undefined }, async (f) => {
      if (failure === "local-root") f.files[1] = path.join(os.tmpdir(), "outside-authorized-roots.txt");
      if (failure === "ssrf") f.files[1] = "http://127.0.0.1:9/blocked.txt";
      const error = await prepareAndSend(f).catch((e: unknown) => e);
      expect(isChannelPartialDeliveryError(error)).toBe(true);
      expect(f.requests.map(r => r.path)).toEqual([
        ...Array(failure === "upload" ? 2 : 1).fill("/api/v4/files"), "/api/v4/posts?silent=true",
      ]);
      expect(JSON.parse(f.requests.at(-1)!.body)).toMatchObject({
        message: "caption", file_ids: [fileId(1)], root_id: rootId,
      });
    });
  });

  it("preserves the caption alone if all attachments exceed the single-file limit", async () => {
    await fixture({ byteLimit: 4 }, async (f) => {
      const error = await prepareAndSend(f).catch((e: unknown) => e);
      expect(error).toMatchObject({ deliveryResult: { messageIds: ["post-1"], content: "caption" } });
      expect(f.requests.map(r => r.path)).toEqual(["/api/v4/posts?silent=true"]);
      expect(JSON.parse(f.requests[0]!.body)).not.toHaveProperty("file_ids");
    });
  });

  it.each(["single media", "grouped payload", "inbound reply"])(
    "applies the outbound hostname deny list to %s",
    async (seam) => {
      await fixture({ byteLimit: 1024 }, async (f) => {
        const hostname = "blocked-media.example";
        const mediaUrl = `https://${hostname}/file.txt`;
        const ctx = {
          cfg: f.cfg, to: `channel:${channelId}`, text: "caption",
          mediaAccess: { blockedHostnames: [hostname] },
        };
        const delivery = seam === "single media"
          ? mattermostPlugin.outbound!.sendMedia!({ ...ctx, mediaUrl })
          : seam === "grouped payload"
            ? mattermostPlugin.message!.send!.payload!({
                ...ctx, payload: { text: ctx.text, mediaUrls: [mediaUrl, f.files[0]] },
                mediaLocalRoots: [f.directory],
              })
            : deliverMattermostReplyPayload({
                cfg: { ...f.cfg, tools: {
                  web: { fetch: { ssrfPolicy: { blockedHostnames: [hostname] } } },
                } },
                core: {
                  channel: { text: { convertMarkdownTables: (text: string) => text, resolveChunkMode: () => "length" } },
                } as unknown as PluginRuntime,
                payload: { text: ctx.text, mediaUrls: [mediaUrl, f.files[0]] },
                channelId, accountId: "default", agentId: "main", textLimit: 4096,
                tableMode: "off", sendMessage: sendMessageMattermost,
              });
        await expect(delivery).rejects.toThrow(`Blocked hostname (configured blocklist): ${hostname}`);
        if (seam === "single media") {
          expect(f.requests).toEqual([]);
        } else {
          expect(f.requests.map(r => r.path)).toEqual(["/api/v4/files", "/api/v4/posts"]);
          expect(JSON.parse(f.requests[1]!.body)).toMatchObject({ message: "caption", file_ids: [fileId(1)] });
        }
      });
    },
  );

  it.each(["fence", "signal", "dispatch-hook"])("rechecks %s authority after awaited preparation", async (mode) => {
    let retired = false;
    const controller = new AbortController();
    await fixture({ afterUpload: (count) => {
      if (count === 1 && mode !== "dispatch-hook") {
        retired = true;
        if (mode === "signal") controller.abort(new Error("retired"));
      }
    } }, async (f) => {
      await expect(mattermostPlugin.outbound!.sendPayload!({
        cfg: f.cfg, to: `channel:${channelId}`, text: "caption", payload: { text: "caption", mediaUrls: f.files },
        mediaLocalRoots: [f.directory], signal: controller.signal,
        assertDirectAdapterHandoff: () => { if (retired) throw new Error("retired"); },
        onPlatformSendDispatch: async () => { if (mode === "dispatch-hook") retired = true; },
      })).rejects.toThrow("retired");
      expect(f.requests.map((r) => r.path)).toEqual(Array(mode === "dispatch-hook" ? 2 : 1).fill("/api/v4/files"));
    });
  });

  it("stops after accepted creation without an id, with no create or cleanup retry", async () => {
    await fixture({ missingId: 1 }, async (f) => {
      const error = await prepareAndSend(f).catch((e: unknown) => e);
      expect(isChannelPartialDeliveryError(error)).toBe(true);
      expect(error).toMatchObject({ deliveryResult: { visibleReplySent: true, messageIds: [] } });
      expect(f.requests.map((r) => r.path)).toEqual(["/api/v4/files", "/api/v4/files", "/api/v4/posts?silent=true"]);
    });
  });

  it.each(["outbound", "inbound"])("chunks %s caption overflow, keeps files on the first post and returns all receipts", async (seam) => {
    await fixture({ textLimit: 8 }, async (f) => {
      const text = "abcdefgh ijklmnop qrstuvwx";
      const delivered = vi.fn();
      const result = seam === "outbound"
        ? await mattermostPlugin.outbound!.sendPayload!({
          cfg: f.cfg, to: `channel:${channelId}`, text,
          payload: { text, mediaUrls: f.files, channelData: { mattermost: { presentationButtons: [[{ text: "Open", callback_data: "open" }]] } } },
          mediaLocalRoots: [f.directory], replyToId: rootId, onDeliveryResult: delivered,
          deliveryQueueId: "overflow-intent", deliveryPartCount: 1, deliveryPartIndex: 0,
        })
        : await deliverMattermostReplyPayload({
          cfg: f.cfg, core: {
            channel: { text: { convertMarkdownTables: (s: string) => s, resolveChunkMode: () => "length" } },
          } as unknown as PluginRuntime,
          payload: { text, mediaUrls: f.files }, channelId, accountId: "default", agentId: "main",
          replyToId: rootId, textLimit: 8, tableMode: "off", sendMessage: sendMessageMattermost,
        });
      const posts = f.requests.filter((r) => r.path.startsWith("/api/v4/posts")).map((r) => JSON.parse(r.body));
      expect(posts.map((post) => post.message)).toEqual(chunkTextForOutbound(text, 8));
      expect(posts[0].file_ids).toEqual([fileId(1), fileId(2)]);
      expect(posts.slice(1).every((post) => !post.file_ids)).toBe(true);
      expect(posts.every((post) => post.root_id === rootId)).toBe(true);
      expect(listMessageReceiptPlatformIds(result.receipt!)).toEqual(["post-1", "post-2", "post-3"]);
      if (seam === "outbound") {
        expect(delivered).toHaveBeenCalledTimes(3);
        expect(posts[0].props.attachments).toBeDefined();
        expect(posts.map((post) => [post.props.openclaw_delivery.part_index, post.props.openclaw_delivery.part_count]))
          .toEqual([[0, 3], [1, 3], [2, 3]]);
      }
    });
  });

  it.each(["outbound", "inbound"])("preserves %s accepted receipts when a text-only tail fails", async (seam) => {
    await fixture({ textLimit: 8, postFailure: 2 }, async (f) => {
      const text = "abcdefgh ijklmnop qrstuvwx";
      const promise = seam === "outbound"
        ? mattermostPlugin.outbound!.sendPayload!({
          cfg: f.cfg, to: `channel:${channelId}`, text, payload: { text, mediaUrls: f.files },
          mediaLocalRoots: [f.directory],
        })
        : deliverMattermostReplyPayload({
          cfg: f.cfg, core: { channel: { text: { convertMarkdownTables: (s: string) => s, resolveChunkMode: () => "length" } } } as unknown as PluginRuntime,
          payload: { text, mediaUrls: f.files }, channelId, accountId: "default", agentId: "main",
          textLimit: 8, tableMode: "off", sendMessage: sendMessageMattermost,
        });
      const error = await promise.catch((e: unknown) => e);
      expect(isChannelPartialDeliveryError(error)).toBe(true);
      if (!isChannelPartialDeliveryError(error)) throw error;
      expect(error.deliveryResult.visibleReplySent).toBe(true);
      expect(error.deliveryResult.messageIds).toEqual(["post-1"]);
      expect(f.requests.map((r) => r.path)).toEqual(["/api/v4/files", "/api/v4/files", "/api/v4/posts", "/api/v4/posts"]);
    });
  });

  it.each(["outbound", "inbound"])("preserves configured newline/Markdown chunking for %s grouped captions", async (seam) => {
    await fixture({ textLimit: 32, chunkMode: "newline" }, async (f) => {
      const text = "short paragraph\n\n```ts\nconst a = 123456789;\nconst b = 987654321;\n```\n\nlast paragraph";
      if (seam === "outbound") {
        await mattermostPlugin.outbound!.sendPayload!({
          cfg: f.cfg, to: `channel:${channelId}`, text, payload: { text, mediaUrls: f.files },
          mediaLocalRoots: [f.directory], deliveryQueueId: "nested-intent",
          deliveryPartIndex: 2, deliveryPartCount: 4,
        });
      } else {
        await deliverMattermostReplyPayload({
          cfg: f.cfg, core: { channel: { text: { convertMarkdownTables: (s: string) => s, resolveChunkMode: () => "newline" } } } as unknown as PluginRuntime,
          payload: { text, mediaUrls: f.files }, channelId, accountId: "default", agentId: "main",
          textLimit: 32, tableMode: "off", sendMessage: sendMessageMattermost,
        });
      }
      const posts = f.requests.filter((r) => r.path === "/api/v4/posts").map((r) => JSON.parse(r.body));
      expect(posts.map((post) => post.message)).toEqual(chunkMarkdownTextWithMode(text, 32, "newline"));
      expect(posts.every((post) => post.message.length <= 32)).toBe(true);
      expect(posts[0].file_ids).toHaveLength(2);
      expect(posts.slice(1).every((post) => !post.file_ids)).toBe(true);
      // The caller's 2/4 describes a different batch. Never sign that false
      // total on locally expanded posts; media unknown-send reconciliation is off.
      expect(posts.every((post) => !post.props?.openclaw_delivery)).toBe(true);
    });
  });

  it("keeps known prefix receipts and stops on an accepted tail with no id", async () => {
    await fixture({ textLimit: 8, missingId: 2 }, async (f) => {
      const text = "abcdefgh ijklmnop qrstuvwx";
      const error = await mattermostPlugin.outbound!.sendPayload!({
        cfg: f.cfg, to: `channel:${channelId}`, text, payload: { text, mediaUrls: f.files },
        mediaLocalRoots: [f.directory],
      }).catch((e: unknown) => e);
      expect(isChannelPartialDeliveryError(error)).toBe(true);
      if (!isChannelPartialDeliveryError(error)) throw error;
      expect(error.deliveryResult.messageIds).toEqual(["post-1"]);
      expect(f.requests.filter((r) => r.path === "/api/v4/posts")).toHaveLength(2);
    });
  });
});

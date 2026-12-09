// Mattermost plugin module implements client behavior.
import { isDeepStrictEqual } from "node:util";
import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  collectErrorGraphCandidates,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import {
  captureChannelReadAuthority,
  captureEffectAuthority,
  responseWithRelease,
} from "openclaw/plugin-sdk/fetch-runtime";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  readProviderJsonResponse,
  redactProviderResponseErrorText,
} from "openclaw/plugin-sdk/provider-http";
import {
  readResponseTextPrefix,
  readResponseWithLimit,
} from "openclaw/plugin-sdk/response-limit-runtime";
import { retryAsync } from "openclaw/plugin-sdk/retry-runtime";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromPrivateNetworkOptIn,
} from "openclaw/plugin-sdk/ssrf-runtime";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";
import { observeMattermostServerVersion } from "./text-limits.js";
import { mattermostWorkDetailsProps } from "./work-details.js";

const MATTERMOST_ERROR_BODY_LIMIT_BYTES = 8 * 1024;
const MATTERMOST_REQUEST_TIMEOUT_MS = 30_000;
// Keep the SDK's bounded JSON reader for posts and control-plane responses.
// Non-JSON success bodies are a rare fallback (the API is JSON-first); keep a
// generous text budget but still bound it instead of buffering the whole stream.
const MATTERMOST_TEXT_RESPONSE_LIMIT_BYTES = 64 * 1024;

export type MattermostFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type MattermostRequestInit = RequestInit & {
  timeoutMs?: number;
  /** Only for explicitly idempotent operations with non-GET provider methods. */
  retryRateLimit?: boolean;
  /**
   * The caller discards the success receipt of this mutation. Once Mattermost
   * accepted it, a lost or unreadable body must not report the mutation failed.
   */
  discardResponse?: boolean;
  /** Internal dispatch evidence; never forwarded to the HTTP transport. */
  isMessagePost?: boolean;
};

export type MattermostClient = {
  baseUrl: string;
  apiBaseUrl: string;
  token: string;
  /** Operation-local sender fence, independent of ambient read authority. */
  assertRequestCurrent?: () => void;
  request: <T>(path: string, init?: MattermostRequestInit) => Promise<T>;
  /** Guarded fetch implementation; use in place of raw fetch for outbound requests. */
  fetchImpl: MattermostFetch;
};

export type MattermostUser = {
  id: string;
  username?: string | null;
  nickname?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  update_at?: number | null;
};

export type MattermostChannel = {
  id: string;
  name?: string | null;
  display_name?: string | null;
  header?: string | null;
  type?: string | null;
  team_id?: string | null;
  delete_at?: number | null;
  creator_id?: string | null;
  discoverable?: boolean;
  group_constrained?: boolean | null;
  shared?: boolean | null;
  scheme_id?: string | null;
  policy_id?: string | null;
  policy_enforced?: boolean;
  policy_auto_add?: boolean;
};

export const MattermostPostSchema = z
  .object({
    id: z.string(),
    user_id: z.string().nullable().optional(),
    channel_id: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
    file_ids: z.array(z.string()).nullable().optional(),
    type: z.string().nullable().optional(),
    root_id: z.string().nullable().optional(),
    create_at: z.number().nullable().optional(),
    update_at: z.number().nullable().optional(),
    edit_at: z.number().nullable().optional(),
    props: z.record(z.string(), z.unknown()).nullable().optional(),
    pending_post_id: z.string().nullable().optional(),
    delete_at: z.number().nullable().optional(),
  })
  .passthrough();

export type MattermostPost = z.infer<typeof MattermostPostSchema>;

export function isMattermostSystemPost(post: Pick<MattermostPost, "type">): boolean {
  return normalizeOptionalString(post.type)?.startsWith("system_") ?? false;
}

const MattermostReactionSchema = z
  .object({
    user_id: z.string(),
    post_id: z.string(),
    emoji_name: z.string(),
    create_at: z.number().nullable().optional(),
  })
  .passthrough();

export type MattermostReaction = z.infer<typeof MattermostReactionSchema>;

const MattermostPostListSchema = z
  .object({
    order: z.array(z.string()),
    posts: z.record(z.string(), MattermostPostSchema),
    next_post_id: z.string().nullable().optional(),
    prev_post_id: z.string().nullable().optional(),
  })
  .passthrough();

export type MattermostFileInfo = {
  id: string;
  post_id?: string | null;
  name?: string | null;
  mime_type?: string | null;
  size?: number | null;
};

const MattermostUserSchema = z
  .object({
    id: z.string(),
    username: z.string().nullable().optional(),
    nickname: z.string().nullable().optional(),
    first_name: z.string().nullable().optional(),
    last_name: z.string().nullable().optional(),
    update_at: z.number().nullable().optional(),
  })
  .passthrough();

const MattermostFileInfoSchema = z
  .object({
    id: z.string(),
    post_id: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    mime_type: z.string().nullable().optional(),
    size: z.number().nullable().optional(),
  })
  .passthrough();

export class MattermostApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
    readonly errorId?: string,
  ) {
    super(message);
    this.name = "MattermostApiError";
  }
}

/** Mattermost Reset is a duration in seconds, not an epoch (app/ratelimit.go). */
export function resolveMattermostRateLimitDelay(headers: Headers, now = Date.now()): number | undefined {
  const raw = headers.get("Retry-After") ?? headers.get("X-RateLimit-Reset");
  if (raw === null) {
    return undefined;
  }
  let delay: number;
  if (/^\d{1,10}$/.test(raw)) {
    delay = Number(raw) * 1000;
  } else if (headers.has("Retry-After") && /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(raw)) {
    const date = Date.parse(raw);
    if (!Number.isFinite(date) || new Date(date).toUTCString() !== raw) {
      return undefined;
    }
    delay = Math.max(0, date - now);
  } else {
    return undefined;
  }
  return Number.isSafeInteger(delay) && delay <= 30_000 ? delay : undefined;
}

function waitForRateLimit(delayMs: number, signal?: AbortSignal | null): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function parseMattermostApiStatus(error: unknown): number | undefined {
  if (error instanceof MattermostApiError) {
    return error.status;
  }
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  // Read only the provider's status prefix; upstream details can mention other HTTP statuses.
  const match = /Mattermost API (\d{3})\b/.exec(message);
  if (!match) {
    return undefined;
  }
  const status = Number(match[1]);
  return Number.isFinite(status) ? status : undefined;
}

export function normalizeMattermostBaseUrl(raw?: string | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const withoutTrailing = trimmed.replace(/\/+$/, "");
  return withoutTrailing.replace(/\/api\/v4$/i, "");
}

export function buildMattermostApiUrl(baseUrl: string, path: string): string {
  const normalized = normalizeMattermostBaseUrl(baseUrl);
  if (!normalized) {
    throw new Error("Mattermost baseUrl is required");
  }
  const pathname = (path.split(/[?#]/, 1)[0] ?? "").replace(/[\t\r\n]/g, "").replace(/\\/g, "/");
  for (const segment of pathname.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment).replace(/[\t\r\n]/g, "");
    } catch {
      throw new Error("Mattermost API path must not contain unsafe path segments");
    }
    if (decoded.split(/[\\/]/).some((part) => part === "." || part === "..")) {
      throw new Error("Mattermost API path must not contain unsafe path segments");
    }
  }
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${normalized}/api/v4${suffix}`;
}

async function readMattermostSuccessText(res: Response, path: string): Promise<string> {
  const bytes = await readResponseWithLimit(res, MATTERMOST_TEXT_RESPONSE_LIMIT_BYTES, {
    onOverflow: ({ maxBytes }) =>
      new Error(`Mattermost API ${path}: text response exceeds ${maxBytes} bytes`),
  });
  return new TextDecoder().decode(bytes);
}

export async function readMattermostError(
  res: Response,
  requestHeaders: HeadersInit,
): Promise<string> {
  return (await readMattermostErrorBody(res, requestHeaders)).detail;
}

async function readMattermostErrorBody(
  res: Response,
  requestHeaders: NonNullable<RequestInit["headers"]>,
) {
  const contentType = res.headers.get("content-type") ?? "";
  const { text, truncated } = await readResponseTextPrefix(res, MATTERMOST_ERROR_BODY_LIMIT_BYTES, {
    chunkTimeoutMs: 10_000,
    onIdleTimeout: ({ chunkTimeoutMs }) =>
      new Error(`error body read stalled for ${chunkTimeoutMs}ms`),
  }).catch(() => ({ text: "error response body unavailable", truncated: false }));
  let detail = text;
  let errorId: string | undefined;
  if (contentType.includes("application/json")) {
    try {
      const data: unknown = JSON.parse(text);
      if (data && typeof data === "object" && "id" in data &&
          typeof data.id === "string" && /^[a-z0-9_.]{1,120}$/u.test(data.id)) {
        errorId = data.id;
      }
      detail =
        data !== null &&
        typeof data === "object" &&
        "message" in data &&
        typeof data.message === "string" &&
        data.message
          ? data.message
          : JSON.stringify(data);
    } catch {
      // A mislabeled or truncated JSON response retains its bounded text diagnostic.
    }
  }
  return {
    detail: redactProviderResponseErrorText(detail, requestHeaders, { sourceTruncated: truncated }),
    errorId,
  };
}

export function createMattermostClient(params: {
  baseUrl: string;
  botToken: string;
  fetchImpl?: MattermostFetch;
  /** Timeout for REST requests in milliseconds (default: 30000). */
  timeoutMs?: number;
  /** Allow requests to private/internal IPs (self-hosted/LAN deployments). */
  allowPrivateNetwork?: boolean;
  assertRequestCurrent?: () => void;
}): MattermostClient {
  const baseUrl = normalizeMattermostBaseUrl(params.baseUrl);
  if (!baseUrl) {
    throw new Error("Mattermost baseUrl is required");
  }
  const apiBaseUrl = `${baseUrl}/api/v4`;
  const token = params.botToken.trim();
  const requestTimeoutMs = resolveTimerTimeoutMs(params.timeoutMs, MATTERMOST_REQUEST_TIMEOUT_MS);
  const assertSenderCurrent = params.assertRequestCurrent;
  let postDispatchStarted = false;
  const assertRequestCurrent = assertSenderCurrent
    ? () => {
        try {
          assertSenderCurrent();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (postDispatchStarted) {
            // A redirected POST may already have had an effect. Keep that
            // uncertainty even if the caller's assertion carries no-send proof.
            throw new AggregateError(
              [error, new Error("A Mattermost post request was already dispatched")],
              message,
              { cause: error },
            );
          }
          throw new PlatformMessageNotDispatchedError(message, { cause: error, retryable: false });
        }
      }
    : undefined;
  // When no custom fetchImpl is provided (production path), use an SSRF-guarded wrapper
  // that validates the target URL before making the request (DNS rebinding protection etc.).
  // A custom fetchImpl is accepted for testing and special cases.
  const externalFetchImpl = params.fetchImpl;

  const guardedFetchImpl = async (
    input: RequestInfo | URL,
    init?: MattermostRequestInit,
  ): Promise<Response> => {
    const assertReadAuthority = captureChannelReadAuthority();
    assertReadAuthority?.();
    assertRequestCurrent?.();
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const { timeoutMs: initTimeoutMs, isMessagePost, ...requestInit } = init ?? {};
    const timeoutMs = resolveTimerTimeoutMs(initTimeoutMs, requestTimeoutMs);
    const { response, release } = await fetchWithSsrFGuard({
      url,
      init: requestInit,
      beforeRequest: () => {
        assertReadAuthority?.();
        assertRequestCurrent?.();
        if (isMessagePost) {
          postDispatchStarted = true;
        }
      },
      auditContext: "mattermost-api",
      policy: ssrfPolicyFromPrivateNetworkOptIn(params.allowPrivateNetwork),
      signal: requestInit.signal ?? undefined,
      timeoutMs,
    });
    return responseWithRelease(response, release);
  };

  const timedExternalFetchImpl:
    | ((input: RequestInfo | URL, init?: MattermostRequestInit) => Promise<Response>)
    | undefined = externalFetchImpl
    ? async (input, init) => {
        const effect = captureEffectAuthority();
        const assertReadAuthority = captureChannelReadAuthority();
        assertReadAuthority?.();
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const { timeoutMs: initTimeoutMs, isMessagePost, ...requestInit } = init ?? {};
        const timeoutMs = resolveTimerTimeoutMs(initTimeoutMs, requestTimeoutMs);
        const { signal: timeoutSignal, cleanup } = buildTimeoutAbortSignal({
          timeoutMs,
          operation: "mattermost-api",
          url,
        });
        const callerSignal = requestInit.signal ?? undefined;
        const signal =
          callerSignal && timeoutSignal
            ? AbortSignal.any([callerSignal, timeoutSignal])
            : (callerSignal ?? timeoutSignal);
        try {
          const response = await effect.initiate(() => {
            assertReadAuthority?.();
            assertRequestCurrent?.();
            signal?.throwIfAborted();
            if (isMessagePost) {
              postDispatchStarted = true;
            }
            return externalFetchImpl(input, { ...requestInit, signal });
          });
          // Match guarded production fetches: retain cancellation and the
          // request deadline until the custom response body is consumed.
          return responseWithRelease(response, async () => cleanup());
        } catch (error) {
          cleanup();
          throw error;
        }
      }
    : undefined;

  const fetchImpl = timedExternalFetchImpl ?? guardedFetchImpl;

  const request = async <T>(path: string, init?: MattermostRequestInit): Promise<T> => {
    const url = buildMattermostApiUrl(baseUrl, path);
    const { discardResponse, retryRateLimit, ...requestInit } = init ?? {};
    const headers = new Headers(requestInit.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (typeof requestInit.body === "string" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    // Only the create endpoint (including its documented silent query) owns
    // message dispatch evidence; other POST endpoints must not inherit it.
    const isMessagePost =
      (path === "/posts" || path === "/posts?silent=true") &&
      requestInit.method?.toUpperCase() === "POST";
    const safeRetry = (requestInit.method ?? "GET").toUpperCase() === "GET" || retryRateLimit === true;
    const budgetMs = Math.min(30_000, resolveTimerTimeoutMs(requestInit.timeoutMs, requestTimeoutMs));
    const startedAt = Date.now();
    let res: Response;
    for (let attempt = 1; ; attempt += 1) {
      requestInit.signal?.throwIfAborted();
      res = await fetchImpl(url, {
        ...requestInit,
        ...(safeRetry ? { timeoutMs: Math.max(1, budgetMs - (Date.now() - startedAt)) } : {}),
        headers,
        isMessagePost,
      });
      if (res.ok) {
        observeMattermostServerVersion(baseUrl, res.headers.get("x-version-id"));
        break;
      }
      const delay = res.status === 429 ? resolveMattermostRateLimitDelay(res.headers) : undefined;
      const retry = safeRetry && res.status === 429 && attempt < 3 && delay !== undefined &&
        delay < budgetMs - (Date.now() - startedAt);
      if (retry) {
        // Release the response before waiting; a throttled body may never end.
        try { await res.body?.cancel(); } catch { /* best-effort release */ }
        await waitForRateLimit(delay, requestInit.signal);
        if (Date.now() - startedAt >= budgetMs) {
          throw new MattermostApiError("Mattermost API 429: rate-limit budget exhausted", 429, delay);
        }
        continue;
      }
      const { detail, errorId } = await readMattermostErrorBody(res, headers);
      throw new MattermostApiError(
        `Mattermost API ${res.status} ${res.statusText}: ${detail || "unknown error"}`,
        res.status,
        delay,
        errorId,
      );
    }

    if (res.status === 204) {
      return undefined as T;
    }

    if (discardResponse) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore cancellation failures.
      }
      // The caller declared a no-result mutation and discards the receipt.
      return undefined as T;
    }

    try {
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        return await readProviderJsonResponse<T>(res, `Mattermost API ${path}`);
      }
      return (await readMattermostSuccessText(res, path)) as T;
    } catch (error) {
      if (isMessagePost) {
        // POST already succeeded; a lost/unreadable receipt must never schedule another visible post.
        throw createChannelPartialDeliveryError(error, { messageIds: [], visibleReplySent: true });
      }
      throw error;
    }
  };

  return {
    baseUrl,
    apiBaseUrl,
    token,
    request,
    fetchImpl,
    ...(assertRequestCurrent ? { assertRequestCurrent } : {}),
  };
}

export async function fetchMattermostMe(client: MattermostClient): Promise<MattermostUser> {
  return await client.request<MattermostUser>("/users/me");
}

export async function fetchMattermostUser(
  client: MattermostClient,
  userId: string,
): Promise<MattermostUser> {
  return await client.request<MattermostUser>(`/users/${userId}`);
}

export async function fetchMattermostUsersByIds(
  client: MattermostClient,
  userIds: string[],
  timeoutMs?: number,
): Promise<MattermostUser[]> {
  if (userIds.length === 0) {
    return [];
  }
  const response = await client.request<unknown>("/users/ids", {
    method: "POST",
    body: JSON.stringify(userIds),
    timeoutMs,
  });
  const parsed = z.array(MattermostUserSchema).safeParse(response);
  if (!parsed.success) {
    throw new Error("Unexpected Mattermost users response.");
  }
  return parsed.data;
}

export async function fetchMattermostUserByUsername(
  client: MattermostClient,
  username: string,
): Promise<MattermostUser> {
  return await client.request<MattermostUser>(`/users/username/${encodeURIComponent(username)}`);
}

export async function fetchMattermostChannel(
  client: MattermostClient,
  channelId: string,
): Promise<MattermostChannel> {
  return await client.request<MattermostChannel>(`/channels/${encodeURIComponent(channelId)}`);
}

export async function patchMattermostChannelHeader(
  client: MattermostClient,
  channelId: string,
  header: string,
): Promise<MattermostChannel> {
  return await client.request<MattermostChannel>(
    `/channels/${encodeURIComponent(channelId)}/patch`,
    {
      method: "PUT",
      body: JSON.stringify({ header }),
    },
  );
}

export async function fetchMattermostPost(
  client: MattermostClient,
  postId: string,
): Promise<MattermostPost> {
  const response = await client.request<unknown>(`/posts/${encodeURIComponent(postId)}`);
  const parsed = MattermostPostSchema.safeParse(response);
  if (!parsed.success) {
    throw new Error("Unexpected Mattermost post response.");
  }
  return parsed.data;
}

export async function fetchMattermostPostThread(
  client: MattermostClient,
  rootPostId: string,
  options: { limit?: number; beforeCreateAt?: number } = {},
): Promise<{ messages: MattermostPost[]; hasMore: boolean }> {
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit <= 0)) {
    throw new Error("Mattermost thread limit must be a positive integer.");
  }
  const limit = Math.min(options.limit ?? 50, 100);
  const query = new URLSearchParams({ perPage: String(limit + 1) });
  if (options.beforeCreateAt !== undefined) {
    if (!Number.isSafeInteger(options.beforeCreateAt) || options.beforeCreateAt <= 0) {
      throw new Error("Mattermost thread timestamp must be a positive integer.");
    }
    query.set("direction", "up");
    query.set("fromCreateAt", String(options.beforeCreateAt));
  }
  const response = await client.request<unknown>(
    `/posts/${encodeURIComponent(rootPostId)}/thread?${query.toString()}`,
  );
  const parsed = MattermostPostListSchema.safeParse(response);
  if (!parsed.success || parsed.data.order.some((postId) => !parsed.data.posts[postId])) {
    throw new Error("Unexpected Mattermost post thread response.");
  }
  const order = parsed.data.order;
  const anchored = options.beforeCreateAt !== undefined;
  const page = anchored ? order.filter((postId) => postId !== rootPostId) : order;
  const selected = page.slice(0, limit);
  if (anchored && order.includes(rootPostId)) {
    selected.unshift(rootPostId);
  }
  return {
    messages: selected.map((postId) => parsed.data.posts[postId] as MattermostPost),
    hasMore:
      page.length > limit ||
      Boolean(parsed.data.next_post_id) ||
      Boolean(parsed.data.prev_post_id) ||
      parsed.data.has_next === true,
  };
}

export async function fetchMattermostFileInfo(
  client: MattermostClient,
  fileId: string,
): Promise<MattermostFileInfo> {
  const response = await client.request<unknown>(`/files/${encodeURIComponent(fileId)}/info`);
  const parsed = MattermostFileInfoSchema.safeParse(response);
  if (!parsed.success) {
    throw new Error("Unexpected Mattermost file info response.");
  }
  return parsed.data;
}

export async function fetchMattermostChannelPosts(
  client: MattermostClient,
  channelId: string,
  options: {
    limit?: number;
    before?: string;
    after?: string;
    skipFetchThreads?: boolean;
  } = {},
): Promise<{ messages: MattermostPost[]; hasMore: boolean }> {
  const before = normalizeOptionalString(options.before);
  const after = normalizeOptionalString(options.after);
  if (before && after) {
    throw new Error("Mattermost read accepts either before or after, not both.");
  }

  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit <= 0)) {
    throw new Error("Mattermost read limit must be a positive integer.");
  }
  const perPage = Math.min(options.limit ?? 60, 200);
  const query = new URLSearchParams({ per_page: String(perPage) });
  if (before) {
    query.set("before", before);
  }
  if (after) {
    query.set("after", after);
  }
  if (options.skipFetchThreads) {
    query.set("skipFetchThreads", "true");
  }
  const response = await client.request<unknown>(
    `/channels/${encodeURIComponent(channelId)}/posts?${query.toString()}`,
  );
  const parsed = MattermostPostListSchema.safeParse(response);
  if (!parsed.success || parsed.data.order.some((postId) => !parsed.data.posts[postId])) {
    throw new Error("Unexpected Mattermost channel posts response.");
  }

  return {
    messages: parsed.data.order.map((postId) => parsed.data.posts[postId] as MattermostPost),
    // Mattermost returns the cursor for the opposite direction as well. For
    // descending/default and `before` reads, `prev_post_id` points to older
    // posts; for `after` reads, `next_post_id` points to newer posts.
    hasMore: Boolean(after ? parsed.data.next_post_id : parsed.data.prev_post_id),
  };
}

/**
 * Fetch posts modified since a provider timestamp for bounded delivery reconciliation.
 * Mattermost caps this query at 1000 posts and does not guarantee a gap-free result, so
 * callers may prove a matching delivery but must not infer `not_sent` from its absence.
 */
export async function fetchMattermostChannelPostsSince(
  client: MattermostClient,
  channelId: string,
  since: number,
): Promise<MattermostPost[]> {
  if (!Number.isSafeInteger(since) || since <= 0) {
    throw new Error("Mattermost posts-since timestamp must be a positive integer.");
  }
  const query = new URLSearchParams({ since: String(since) });
  const response = await client.request<unknown>(
    `/channels/${encodeURIComponent(channelId)}/posts?${query.toString()}`,
  );
  const parsed = MattermostPostListSchema.safeParse(response);
  if (!parsed.success || parsed.data.order.some((postId) => !parsed.data.posts[postId])) {
    throw new Error("Unexpected Mattermost posts-since response.");
  }
  return parsed.data.order.map((postId) => parsed.data.posts[postId] as MattermostPost);
}

export async function fetchMattermostChannelByName(
  client: MattermostClient,
  teamId: string,
  channelName: string,
  includeDeleted = false,
): Promise<MattermostChannel> {
  return await client.request<MattermostChannel>(
    `/teams/${teamId}/channels/name/${encodeURIComponent(channelName)}${includeDeleted ? "?include_deleted=true" : ""}`,
  );
}

export function normalizeMattermostSearchQuery(query: string): string {
  if (typeof query !== "string" || query.length > 200 || !query.trim() ||
    !/^[\p{L}\p{N} ]+$/u.test(query) || /\b(?:OR|AND|NOT)\b/i.test(query)) {
    throw new Error("Mattermost search query must be 1–200 characters of plain words; operators are not supported.");
  }
  return query.trim().replace(/ +/g, " ");
}

/** One response only: SQL search ignores requested pagination and may cap matches. */
export async function searchMattermostChannelPosts(client: MattermostClient, params: {
  teamId: string; channelId: string; channelName: string; query: string;
}): Promise<{ messages: MattermostPost[]; sourceCount: number; orderedCount: number }> {
  const id = /^[a-z0-9]{26}$/;
  if (!id.test(params.teamId) || !id.test(params.channelId) || !/^[a-z0-9_-]{1,64}$/.test(params.channelName)) {
    throw new Error("Mattermost search requires valid team/channel identity and channel name.");
  }
  const query = normalizeMattermostSearchQuery(params.query);
  const response = await client.request<unknown>(`/teams/${params.teamId}/posts/search`, {
    method: "POST", retryRateLimit: true,
    body: JSON.stringify({ terms: `${query} in:${params.channelName}`, is_or_search: false, include_deleted_channels: false }),
  });
  const postSchema = z.object({
    id: z.string().regex(id), channel_id: z.string().regex(id), user_id: z.string().regex(id),
    message: z.string(), root_id: z.union([z.literal(""), z.string().regex(id)]).optional(),
    create_at: z.number().int().nonnegative().optional(), delete_at: z.number().int().nonnegative().optional(),
  });
  const parsed = z.object({ order: z.array(z.string().regex(id)).max(1000), posts: z.record(z.string(), postSchema) }).safeParse(response);
  if (!parsed.success || Object.keys(parsed.data.posts).length > 1000) throw new Error("Unexpected Mattermost search response.");
  // Inspect ALL source rows (including unordered/off-window rows) before filtering or limiting.
  if (Object.entries(parsed.data.posts).some(([key, post]) => key !== post.id || post.channel_id !== params.channelId) ||
    new Set(parsed.data.order).size !== parsed.data.order.length || parsed.data.order.some(key => !parsed.data.posts[key])) {
    throw new Error("Unexpected Mattermost search response identity or channel.");
  }
  return {
    messages: parsed.data.order.map(key => parsed.data.posts[key]!),
    sourceCount: Object.keys(parsed.data.posts).length,
    orderedCount: parsed.data.order.length,
  };
}

export async function sendMattermostTyping(
  client: MattermostClient,
  params: { channelId: string; parentId?: string },
): Promise<void> {
  const payload: Record<string, string> = {
    channel_id: params.channelId,
  };
  const parentId = params.parentId?.trim();
  if (parentId) {
    payload.parent_id = parentId;
  }
  await client.request<void>("/users/me/typing", {
    method: "POST",
    body: JSON.stringify(payload),
    discardResponse: true,
  });
}

async function createMattermostDirectChannel(
  client: MattermostClient,
  userIds: string[],
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<MattermostChannel> {
  return await client.request<MattermostChannel>("/channels/direct", {
    method: "POST",
    body: JSON.stringify(userIds),
    signal,
    timeoutMs,
  });
}

export type CreateDmChannelRetryOptions = {
  /** Maximum number of retry attempts (default: 3) */
  maxRetries?: number;
  /** Initial delay in milliseconds (default: 1000) */
  initialDelayMs?: number;
  /** Maximum delay in milliseconds (default: 10000) */
  maxDelayMs?: number;
  /** Timeout for each individual request in milliseconds (default: 30000) */
  timeoutMs?: number;
  /** Optional logger for retry events */
  onRetry?: (attempt: number, delayMs: number, error: Error) => void;
};

const DM_REPLY_DELIVERY_BARRIER_SLACK_MS = 60_000;

/** Covers DM creation retries without extending channel-delivery stalls. */
export function resolveMattermostReplyDeliveryBarrierTimeoutMs(params: {
  isDirect: boolean;
  dmRetryOptions?: CreateDmChannelRetryOptions;
  queuedCounts: Readonly<Record<"tool" | "block" | "final", number>>;
  humanDelayBudgetMs?: number;
}): number | undefined {
  if (!params.isDirect) {
    return undefined;
  }
  const deliveryCount = Object.values(params.queuedCounts).reduce((sum, count) => sum + count, 0);
  if (deliveryCount === 0) {
    return undefined;
  }
  const maxRetries = params.dmRetryOptions?.maxRetries ?? 3;
  const maxDelayMs = params.dmRetryOptions?.maxDelayMs ?? 10_000;
  const timeoutMs = params.dmRetryOptions?.timeoutMs ?? 30_000;
  const perDeliveryTimeoutMs =
    (maxRetries + 1) * timeoutMs + maxRetries * maxDelayMs + DM_REPLY_DELIVERY_BARRIER_SLACK_MS;
  const totalTimeoutMs =
    perDeliveryTimeoutMs * deliveryCount + Math.max(0, params.humanDelayBudgetMs ?? 0);
  return resolveTimerTimeoutMs(
    Number.isFinite(totalTimeoutMs) ? totalTimeoutMs : Number.MAX_SAFE_INTEGER,
    perDeliveryTimeoutMs,
  );
}

const RETRYABLE_NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_DNS_RESOLVE_FAILED",
  "UND_ERR_CONNECT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const RETRYABLE_NETWORK_ERROR_NAMES = new Set([
  "AbortError",
  "TimeoutError",
  "ConnectTimeoutError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
]);

const RETRYABLE_NETWORK_MESSAGE_SNIPPETS = [
  "network error",
  "timeout",
  "timed out",
  "abort",
  "connection refused",
  "econnreset",
  "econnrefused",
  "etimedout",
  "enotfound",
  "socket hang up",
  "getaddrinfo",
];

/**
 * Creates a Mattermost DM channel with exponential backoff retry logic.
 * Retries on transient errors (429, 5xx, network errors) but not on
 * client errors (4xx except 429) or permanent failures.
 */
export async function createMattermostDirectChannelWithRetry(
  client: MattermostClient,
  userIds: string[],
  options: CreateDmChannelRetryOptions = {},
): Promise<MattermostChannel> {
  const {
    maxRetries = 3,
    initialDelayMs = 1000,
    maxDelayMs = 10000,
    timeoutMs: rawTimeoutMs = 30000,
    onRetry,
  } = options;
  const timeoutMs = resolveTimerTimeoutMs(rawTimeoutMs, 30000);

  return await retryAsync(
    async () => {
      // Use AbortController for per-request timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await createMattermostDirectChannel(client, userIds, controller.signal, timeoutMs);
      } catch (err) {
        // Normalize before rethrowing so shouldRetry/onRetry below always see Errors.
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        clearTimeout(timeoutId);
      }
    },
    {
      attempts: maxRetries + 1,
      // Core retry raises maxDelayMs to the minDelayMs floor, but the schema
      // allows initialDelayMs above the (defaulted) maxDelayMs cap. The cap is
      // the documented contract here and the reply-delivery barrier budgets
      // with it, so clamp the base instead of letting the floor win.
      minDelayMs: Math.min(initialDelayMs, maxDelayMs),
      maxDelayMs,
      // Full jitter (uniform [delay, 2*delay) with maxDelayMs applied after
      // the draw) preserves the schedule pinned by client.retry.test.ts.
      jitter: "full",
      shouldRetry: (err) => isRetryableError(err as Error),
      onRetry: (info) => onRetry?.(info.attempt, info.delayMs, info.err as Error),
    },
  );
}

export function isRetryableError(error: Error): boolean {
  if (error instanceof PlatformMessageNotDispatchedError && !error.retryable) {
    return false;
  }
  const candidates = collectErrorGraphCandidates(error, (current) => [
    current.cause,
    current.reason,
    ...(Array.isArray(current.errors) ? current.errors : []),
  ]);
  // The first outer provider status wins over nested statuses and diagnostic keywords.
  for (const candidate of candidates) {
    const status = parseMattermostApiStatus(candidate);
    if (status !== undefined) {
      return status === 429 || (status >= 500 && status < 600);
    }
  }

  const codes: string[] = [];
  for (const candidate of candidates) {
    const code = readErrorCode(candidate);
    if (code) {
      codes.push(code);
    }
  }
  if (codes.some((code) => RETRYABLE_NETWORK_ERROR_CODES.has(code))) {
    return true;
  }

  const names: string[] = [];
  for (const candidate of candidates) {
    const name = readErrorName(candidate);
    if (name) {
      names.push(name);
    }
  }
  if (names.some((name) => RETRYABLE_NETWORK_ERROR_NAMES.has(name))) {
    return true;
  }

  return candidates.some((candidate) => {
    const message = normalizeLowercaseStringOrEmpty(readErrorMessage(candidate));
    return message.includes("too many requests") ||
      RETRYABLE_NETWORK_MESSAGE_SNIPPETS.some((pattern) => message.includes(pattern));
  });
}

function readErrorMessage(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && message.trim() ? message : undefined;
}

function readErrorName(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" && name.trim() ? name : undefined;
}

function readErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const { code, errno } = error as {
    code?: unknown;
    errno?: unknown;
  };
  const raw = typeof code === "string" && code.trim() ? code : errno;
  if (typeof raw === "string" && raw.trim()) {
    return raw.trim().toUpperCase();
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return String(raw);
  }
  return undefined;
}

export async function createMattermostPost(
  client: MattermostClient,
  params: {
    channelId: string;
    message: string;
    rootId?: string;
    fileIds?: string[];
    props?: Record<string, unknown>;
    type?: string;
    pendingPostId?: string;
    silent?: boolean;
  },
): Promise<MattermostPost> {
  const payload: Record<string, unknown> = {
    channel_id: params.channelId,
    message: params.message,
  };
  if (params.rootId) {
    payload.root_id = params.rootId;
  }
  if (params.fileIds?.length) {
    payload.file_ids = params.fileIds;
  }
  if (params.props) {
    payload.props = params.props;
  }
  if (params.type) {
    payload.type = params.type;
  }
  if (params.pendingPostId) {
    payload.pending_post_id = params.pendingPostId;
  }
  // The sender fences caller cancellation before dispatch. Let an initiated
  // create settle so cancellation cannot discard its acceptance receipt.
  const post = await client.request<MattermostPost>(params.silent === true ? "/posts?silent=true" : "/posts", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const postId = post && typeof post === "object" ? normalizeOptionalString(post.id) : undefined;
  if (!postId) {
    // Successful POST may already be visible; retrying because its receipt is malformed duplicates it.
    throw createChannelPartialDeliveryError(
      new Error("Mattermost post creation response did not include a post id"),
      { messageIds: [], visibleReplySent: true },
    );
  }
  const projection = post.props?.openclaw_work_projection as Record<string, unknown> | undefined;
  const canonical = projection?.version === 1 && post.message === "Work details" &&
    projection.source_message === params.message ? { ...post, message: params.message } : post;
  return postId === canonical.id ? canonical : { ...canonical, id: postId };
}

type MattermostTeam = {
  id: string;
  name?: string | null;
  display_name?: string | null;
};

export async function fetchMattermostUserTeams(
  client: MattermostClient,
  userId: string,
): Promise<MattermostTeam[]> {
  return await client.request<MattermostTeam[]>(`/users/${userId}/teams`);
}

export async function updateMattermostPost(
  client: MattermostClient,
  postId: string,
  params: {
    message?: string;
    props?: Record<string, unknown>;
  },
): Promise<MattermostPost> {
  const payload: Record<string, unknown> = { id: postId };
  if (params.message !== undefined) {
    payload.message = params.message;
  }
  if (params.props !== undefined) {
    payload.props = params.props;
  } else if (params.message !== undefined && /\B@(channel|all|here)\b/i.test(params.message)) {
    // PatchPost's mention suppression replaces omitted props with its own map.
    const current = MattermostPostSchema.parse(await client.request<unknown>(`/posts/${postId}`));
    if (current.id !== postId) {
      throw new Error("Mattermost post lookup returned a different post id");
    }
    payload.props = current.props ?? {};
  }
  return await client.request<MattermostPost>(`/posts/${postId}/patch`, {
    method: "PUT",
    retryRateLimit: true,
    body: JSON.stringify(payload),
  });
}

/**
 * Reconcile an ambiguous edit only when both text and requested presentation
 * match. Same-text promotion still has to remove the old work presentation.
 */
export async function updateMattermostPostMessageWithReadback(
  client: MattermostClient,
  postId: string,
  message: string,
  presentation?: "work" | "final",
): Promise<MattermostPost> {
  let props: Record<string, unknown> | undefined;
  let removedProjection = false;
  if (presentation) {
    const current = await fetchMattermostPost(client, postId);
    props = { ...current.props };
    // Only these props belong to the work-details projection. Keep stream generation,
    // identity and other provider props intact when promoting an answer.
    if (props.openclaw_work_projection) {
      removedProjection = true;
      delete props.attachments;
      delete props.mm_blocks;
    }
    delete props.openclaw_work_projection;
    delete props.openclaw_work_details;
    if (presentation === "work") {
      const details = mattermostWorkDetailsProps(message);
      if (details) props.openclaw_work_details = details;
    }
  }
  try {
    const post = await updateMattermostPost(client, postId, { message, ...(props ? { props } : {}) });
    const projection = post.props?.openclaw_work_projection as Record<string, unknown> | undefined;
    return presentation === "work" && post.message === "Work details" &&
      projection?.version === 1 && projection.source_message === message
      ? { ...post, message } : post;
  } catch (error: unknown) {
    try {
      const post = await fetchMattermostPost(client, postId);
      const projection = post.props?.openclaw_work_projection as Record<string, unknown> | undefined;
      const work = post.props?.openclaw_work_details as Record<string, unknown> | undefined;
      const projectedWork = presentation === "work" && post.message === "Work details" &&
          projection?.version === 1 && work?.version === 1 &&
          projection.source_message === message && work.source_message === message;
      const matchesPresentation = !presentation || (
        isDeepStrictEqual(work, props?.openclaw_work_details) &&
        (projectedWork || post.props?.openclaw_work_projection === undefined) &&
        (!removedProjection || presentation === "work" ||
          (post.props?.mm_blocks === undefined && post.props?.attachments === undefined))
      );
      if ((post.message === message || projectedWork) && matchesPresentation) {
        return projectedWork ? { ...post, message } : post;
      }
    } catch {
      // Preserve the original edit error; read-back is only reconciliation evidence.
    }
    throw error;
  }
}

export async function deleteMattermostPost(
  client: MattermostClient,
  postId: string,
): Promise<void> {
  await client.request<void>(`/posts/${postId}`, {
    method: "DELETE",
    discardResponse: true,
  });
}

/** Only for a transient post whose identity is held by the preview owner. */
export async function deleteMattermostPreview(
  client: MattermostClient,
  postId: string,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = performance.now() + 10_000;
  const cleanupSignal = AbortSignal.any([
    AbortSignal.timeout(10_000),
    ...(signal ? [signal] : []),
  ]);
  const remaining = () => {
    cleanupSignal.throwIfAborted();
    client.assertRequestCurrent?.();
    return Math.max(1, Math.ceil(deadline - performance.now()));
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await client.request<void>(`/posts/${postId}`, {
        method: "DELETE",
        discardResponse: true,
        signal: cleanupSignal,
        timeoutMs: remaining(),
      });
      return;
    } catch (error: unknown) {
      cleanupSignal.throwIfAborted();
      if (!(error instanceof Error) || !isRetryableError(error)) {
        throw error;
      }
      // A lost response can follow a committed soft delete. A first DELETE 404,
      // or an unreadable/forbidden readback, is never evidence of cleanup success.
      try {
        const post = MattermostPostSchema.parse(await client.request<unknown>(`/posts/${postId}`, {
          signal: cleanupSignal,
          timeoutMs: remaining(),
        }));
        if (post.id !== postId) throw error;
        if (post.delete_at && post.delete_at > 0) return;
      } catch (readError: unknown) {
        cleanupSignal.throwIfAborted();
        if (parseMattermostApiStatus(readError) === 404) return;
        throw error;
      }
      if (attempt === 1) throw error;
      const delay = error instanceof MattermostApiError && error.status === 429
        ? error.retryAfterMs ?? 1000
        : 250;
      if (delay >= remaining()) throw error;
      await waitForRateLimit(delay, cleanupSignal);
    }
  }
}

export async function fetchMattermostPostReactions(
  client: MattermostClient,
  postId: string,
): Promise<MattermostReaction[]> {
  const response = await client.request<unknown>(
    `/posts/${encodeURIComponent(postId)}/reactions`,
  );
  const parsed = z.array(MattermostReactionSchema).safeParse(response);
  if (!parsed.success) {
    throw new Error("Unexpected Mattermost post reactions response.");
  }
  return parsed.data;
}

export async function downloadMattermostFile(
  client: MattermostClient,
  params: { fileId: string; maxBytes: number },
): Promise<{ info: MattermostFileInfo; buffer: Buffer; contentType?: string }> {
  const fileId = normalizeOptionalString(params.fileId);
  if (!fileId) {
    throw new Error("Mattermost file download requires a file id.");
  }
  if (!Number.isSafeInteger(params.maxBytes) || params.maxBytes <= 0) {
    throw new Error("Mattermost file download limit must be a positive integer.");
  }
  const info = await fetchMattermostFileInfo(client, fileId);
  if (typeof info.size === "number" && info.size > params.maxBytes) {
    throw new Error(
      `Mattermost file ${fileId} exceeds the ${params.maxBytes}-byte move limit.`,
    );
  }
  const headers = { Authorization: `Bearer ${client.token}` };
  const res = await client.fetchImpl(buildMattermostApiUrl(client.baseUrl, `/files/${fileId}`), {
    headers,
  });
  if (!res.ok) {
    const detail = await readMattermostError(res, headers);
    throw new Error(
      `Mattermost API ${res.status} ${res.statusText}: ${detail || "unknown error"}`,
    );
  }
  const buffer = await readResponseWithLimit(res, params.maxBytes, {
    onOverflow: ({ maxBytes }) =>
      new Error(`Mattermost file ${fileId} exceeds the ${maxBytes}-byte move limit.`),
  });
  return {
    info,
    buffer,
    ...(info.mime_type?.trim() || res.headers.get("content-type")?.trim()
      ? { contentType: info.mime_type?.trim() || res.headers.get("content-type")?.trim() }
      : {}),
  };
}

export async function setMattermostPostPinned(
  client: MattermostClient,
  postId: string,
  pinned: boolean,
): Promise<void> {
  await client.request<Record<string, unknown>>(
    `/posts/${encodeURIComponent(postId)}/${pinned ? "pin" : "unpin"}`,
    { method: "POST" },
  );
}

export async function fetchMattermostPinnedPosts(
  client: MattermostClient,
  channelId: string,
): Promise<MattermostPost[]> {
  const response = await client.request<unknown>(
    `/channels/${encodeURIComponent(channelId)}/pinned`,
  );
  const parsed = MattermostPostListSchema.safeParse(response);
  if (!parsed.success || parsed.data.order.some((postId) => !parsed.data.posts[postId])) {
    throw new Error("Unexpected Mattermost pinned posts response.");
  }
  return parsed.data.order.map((postId) => parsed.data.posts[postId] as MattermostPost);
}

export async function uploadMattermostFile(
  client: MattermostClient,
  params: {
    channelId: string;
    buffer: Buffer;
    fileName: string;
    contentType?: string;
    signal?: AbortSignal;
  },
): Promise<MattermostFileInfo> {
  const form = new FormData();
  const fileName = normalizeOptionalString(params.fileName) ?? "upload";
  const blob = new Blob([bufferToBlobPart(params.buffer)], { type: params.contentType });
  form.append("files", blob, fileName);
  form.append("channel_id", params.channelId);

  const headers = { Authorization: `Bearer ${client.token}` };
  const res = await client.fetchImpl(`${client.apiBaseUrl}/files`, {
    method: "POST",
    signal: params.signal,
    headers,
    body: form,
  });

  if (!res.ok) {
    const detail = await readMattermostError(res, headers);
    throw new Error(`Mattermost API ${res.status} ${res.statusText}: ${detail || "unknown error"}`);
  }
  const data = await readProviderJsonResponse<{ file_infos?: MattermostFileInfo[] }>(
    res,
    "Mattermost API /files",
  );
  const info = data.file_infos?.[0];
  if (!info?.id) {
    throw new Error("Mattermost file upload failed");
  }
  return info;
}

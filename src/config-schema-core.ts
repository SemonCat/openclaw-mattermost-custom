// Mattermost helper module supports config schema core behavior.
import {
  BlockStreamingCoalesceSchema,
  ChannelImplicitMentionsSchema,
  ContextVisibilityModeSchema,
  DmPolicySchema,
  GroupPolicySchema,
  MarkdownConfigSchema,
  buildGroupEntrySchema,
  buildMultiAccountChannelSchema,
  requireOpenAllowFrom,
} from "openclaw/plugin-sdk/channel-config-schema";
import { z } from "zod";
import { buildSecretInputSchema } from "./secret-input.js";

const MattermostGroupSchema = buildGroupEntrySchema({
  requireMentionInBotThreads: z.boolean().optional(),
}).omit({
  enabled: true,
  allowFrom: true,
});

function requireMattermostOpenAllowFrom(params: {
  policy?: string;
  allowFrom?: Array<string | number>;
  ctx: z.RefinementCtx;
}) {
  requireOpenAllowFrom({
    policy: params.policy,
    allowFrom: params.allowFrom,
    ctx: params.ctx,
    path: ["allowFrom"],
    message:
      'channels.mattermost.dmPolicy="open" requires channels.mattermost.allowFrom to include "*"',
  });
}

const DmChannelRetrySchema = z
  .object({
    /** Maximum number of retry attempts for DM channel creation (default: 3) */
    maxRetries: z.number().int().min(0).max(10).optional(),
    /** Initial delay in milliseconds before first retry (default: 1000) */
    initialDelayMs: z.number().int().min(100).max(60000).optional(),
    /** Maximum delay in milliseconds between retries (default: 10000) */
    maxDelayMs: z.number().int().min(1000).max(60000).optional(),
    /** Timeout for each individual DM channel creation request in milliseconds (default: 30000) */
    timeoutMs: z.number().int().min(5000).max(120000).optional(),
  })
  .strict()
  .refine(
    (data) => {
      if (data.initialDelayMs !== undefined && data.maxDelayMs !== undefined) {
        return data.initialDelayMs <= data.maxDelayMs;
      }
      return true;
    },
    {
      message: "initialDelayMs must be less than or equal to maxDelayMs",
      path: ["initialDelayMs"],
    },
  )
  .optional();

const MattermostSlashCommandsSchema = z
  .object({
    /** Enable native slash commands. "auto" resolves to false (opt-in). */
    native: z.union([z.boolean(), z.literal("auto")]).optional(),
    /** Also register skill-based commands. */
    nativeSkills: z.union([z.boolean(), z.literal("auto")]).optional(),
    /** Path for the callback endpoint on the gateway HTTP server. */
    callbackPath: z.string().optional(),
    /** Explicit callback URL (e.g. behind reverse proxy). */
    callbackUrl: z.string().optional(),
  })
  .strict()
  .optional();

const MattermostNetworkSchema = z
  .object({
    /** Dangerous opt-in for self-hosted Mattermost on trusted private/internal hosts. */
    dangerouslyAllowPrivateNetwork: z.boolean().optional(),
  })
  .strict()
  .optional();

const MattermostExecApprovalsSchema = z
  .object({
    enabled: z.union([z.boolean(), z.literal("auto")]).optional(),
    approvers: z.array(z.union([z.string(), z.number()])).optional(),
    agentFilter: z.array(z.string()).optional(),
    sessionFilter: z.array(z.string()).optional(),
    target: z.enum(["dm", "channel", "both"]).optional(),
  })
  .strict()
  .optional();

const MattermostPermalinkOriginSchema = z.string().refine(
  (value) => {
    try {
      const url = new URL(value.trim());
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  },
  { message: "expected an HTTP(S) origin without path, credentials, query, or fragment" },
);

const MattermostPermalinkHydrationSchema = z
  .object({
    enabled: z.boolean().optional(),
    maxLinks: z.number().int().min(1).max(5).optional(),
    maxPosts: z.number().int().min(1).max(100).optional(),
    maxChars: z.number().int().min(1000).max(60000).optional(),
    /** Public reverse-proxy origins accepted as aliases for this Mattermost instance. */
    allowedOrigins: z.array(MattermostPermalinkOriginSchema).max(10).optional(),
  })
  .strict()
  .optional();

const MattermostStreamingModeSchema = z.enum(["off", "partial", "block", "progress"]);
const MattermostStreamingProgressSchema = z
  .object({
    label: z.union([z.string(), z.literal(false)]).optional(),
    labels: z.array(z.string()).optional(),
    maxLines: z.number().int().positive().optional(),
    maxLineChars: z.number().int().positive().optional(),
    toolProgress: z.boolean().optional(),
    commentary: z.boolean().optional(),
    commandText: z.enum(["raw", "status"]).optional(),
  })
  .strict();
const MattermostStreamingPreviewSchema = z
  .object({
    toolProgress: z.boolean().optional(),
    commandText: z.enum(["raw", "status"]).optional(),
  })
  .strict();
const MattermostStreamingBlockSchema = z
  .object({
    enabled: z.boolean().optional(),
    coalesce: BlockStreamingCoalesceSchema.optional(),
  })
  .strict();
const MattermostStreamingSchema = z
  .object({
    mode: MattermostStreamingModeSchema.optional(),
    transport: z.enum(["rest", "companion"]).optional(),
    chunkMode: z.enum(["length", "newline"]).optional(),
    preview: MattermostStreamingPreviewSchema.optional(),
    progress: MattermostStreamingProgressSchema.optional(),
    block: MattermostStreamingBlockSchema.optional(),
  })
  .strict();

const MattermostReplyToModeSchema = z.enum(["off", "first", "all", "batched"]);
const MattermostReplyToModeByChatTypeSchema = z
  .object({
    direct: MattermostReplyToModeSchema.optional(),
    group: MattermostReplyToModeSchema.optional(),
    channel: MattermostReplyToModeSchema.optional(),
  })
  .strict();

export const MattermostAccountSchemaBase = z
  .object({
    name: z.string().optional(),
    capabilities: z.array(z.string()).optional(),
    dangerouslyAllowNameMatching: z.boolean().optional(),
    markdown: MarkdownConfigSchema,
    enabled: z.boolean().optional(),
    configWrites: z.boolean().optional(),
    contextVisibility: ContextVisibilityModeSchema.optional(),
    botToken: buildSecretInputSchema().optional(),
    baseUrl: z.string().optional(),
    chatmode: z.enum(["oncall", "onmessage", "onchar"]).optional(),
    oncharPrefixes: z.array(z.string()).optional(),
    requireMention: z.boolean().optional(),
    requireMentionInBotThreads: z.boolean().optional(),
    implicitMentions: ChannelImplicitMentionsSchema.optional(),
    dmPolicy: DmPolicySchema.optional().default("pairing"),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    groupAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    groupPolicy: GroupPolicySchema.optional().default("allowlist"),
    textChunkLimit: z.number().int().positive().optional(),
    historyLimit: z.number().int().min(0).optional(),
    mediaMaxMb: z.number().positive().optional(),
    /** Materialize one authorized referenced post/root lazily; enabled unless explicitly disabled. */
    referenceMedia: z.object({ enabled: z.boolean().optional() }).strict().optional(),
    streaming: MattermostStreamingSchema.optional(),
    replyToMode: MattermostReplyToModeSchema.optional(),
    replyToModeByChatType: MattermostReplyToModeByChatTypeSchema.optional(),
    responsePrefix: z.string().optional(),
    actions: z
      .object({
        messages: z.boolean().optional(),
        downloadFiles: z.boolean().optional(),
        search: z.boolean().optional(),
        reactions: z.boolean().optional(),
        edit: z.boolean().optional(),
        delete: z.boolean().optional(),
        pins: z.boolean().optional(),
      })
      .optional(),
    commands: MattermostSlashCommandsSchema,
    interactions: z
      .object({
        callbackBaseUrl: z.string().optional(),
        allowedSourceIps: z.array(z.string()).optional(),
        blocks: z.boolean().optional(),
      })
      .optional(),
    execApprovals: MattermostExecApprovalsSchema,
    /** Per-group configuration (keyed by Mattermost channel ID or "*" for default). */
    groups: z.record(z.string(), MattermostGroupSchema.optional()).optional(),
    /** Same-instance permalink expansion before model dispatch. */
    permalinkHydration: MattermostPermalinkHydrationSchema,
    /** Network policy overrides for self-hosted Mattermost on trusted private/internal hosts. */
    network: MattermostNetworkSchema,
    /** Retry configuration for DM channel creation */
    dmChannelRetry: DmChannelRetrySchema,
  })
  .strict();

export const MattermostConfigSchema = buildMultiAccountChannelSchema(MattermostAccountSchemaBase, {
  optionalAccount: true,
  refine: (value, ctx) => {
    requireMattermostOpenAllowFrom({
      policy: value.dmPolicy,
      allowFrom: value.allowFrom,
      ctx,
    });
  },
});

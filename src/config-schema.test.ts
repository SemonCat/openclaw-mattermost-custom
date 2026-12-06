// Mattermost tests cover config schema plugin behavior.
import { describe, expect, it } from "vitest";
import { MattermostConfigSchema } from "./config-schema-core.js";

describe("MattermostConfigSchema", () => {
  it.each([undefined, "rest", "companion"])("accepts preview transport %s without inserting a default", (transport) => {
    const input = transport === undefined ? {} : { transport };
    const result = MattermostConfigSchema.parse({
      streaming: input,
      accounts: { work: { streaming: input } },
    });
    expect(result.streaming).toEqual(input);
    expect(result.accounts?.work?.streaming).toEqual(input);
  });

  it.each([null, true, "native", "websocket"])("rejects invalid preview transport %s", (transport) => {
    expect(MattermostConfigSchema.safeParse({ streaming: { transport } }).success).toBe(false);
    expect(MattermostConfigSchema.safeParse({
      accounts: { work: { streaming: { transport } } },
    }).success).toBe(false);
  });
  it("accepts SecretRef botToken at top-level", () => {
    const result = MattermostConfigSchema.safeParse({
      botToken: { source: "env", provider: "default", id: "MATTERMOST_BOT_TOKEN" },
      baseUrl: "https://chat.example.com",
    });
    expect(result.success).toBe(true);
  });

  it("accepts SecretRef botToken on account", () => {
    const result = MattermostConfigSchema.safeParse({
      accounts: {
        main: {
          botToken: { source: "env", provider: "default", id: "MATTERMOST_BOT_TOKEN_MAIN" },
          baseUrl: "https://chat.example.com",
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("accepts replyToMode", () => {
    const result = MattermostConfigSchema.safeParse({
      replyToMode: "all",
    });
    expect(result.success).toBe(true);
  });

  it("accepts per-chat-type reply threading", () => {
    const result = MattermostConfigSchema.safeParse({
      replyToModeByChatType: {
        direct: "first",
        group: "all",
        channel: "off",
      },
    });
    expect(result.success).toBe(true);
  });

  it('rejects dmPolicy="open" without wildcard allowFrom', () => {
    const result = MattermostConfigSchema.safeParse({
      dmPolicy: "open",
    });
    expect(result.success).toBe(false);
  });

  it('accepts dmPolicy="open" with wildcard allowFrom', () => {
    const result = MattermostConfigSchema.safeParse({
      dmPolicy: "open",
      allowFrom: ["*"],
    });
    expect(result.success).toBe(true);
  });

  it("accepts documented streaming modes and progress config", () => {
    const result = MattermostConfigSchema.safeParse({
      streaming: {
        mode: "progress",
        progress: {
          label: "Shelling",
          maxLines: 4,
          toolProgress: false,
          commentary: true,
          commandText: "status",
        },
        preview: { commandText: "raw" },
      },
      accounts: {
        quiet: {
          streaming: { mode: "off", progress: { commentary: false } },
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("rejects retired scalar streaming and flat delivery keys", () => {
    // Scalar/boolean streaming and the flat delivery keys are doctor-migrated
    // legacy input; the runtime schema accepts the nested shape only.
    expect(MattermostConfigSchema.safeParse({ streaming: "partial" }).success).toBe(false);
    expect(MattermostConfigSchema.safeParse({ streaming: false }).success).toBe(false);
    expect(MattermostConfigSchema.safeParse({ blockStreaming: true }).success).toBe(false);
    expect(MattermostConfigSchema.safeParse({ chunkMode: "newline" }).success).toBe(false);
  });

  it("preserves root, account, and group thread mention overrides without defaults", () => {
    const result = MattermostConfigSchema.safeParse({
      requireMentionInBotThreads: false,
      groups: {
        "*": { requireMention: true, requireMentionInBotThreads: false },
        "channel-123": { requireMention: false, requireMentionInBotThreads: true },
      },
      accounts: { work: { requireMentionInBotThreads: true }, inherited: {} },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toMatchObject({
        requireMentionInBotThreads: false,
        groups: {
          "*": { requireMention: true, requireMentionInBotThreads: false },
          "channel-123": { requireMention: false, requireMentionInBotThreads: true },
        },
        accounts: { work: { requireMentionInBotThreads: true } },
      });
      expect(result.data.accounts?.inherited).not.toHaveProperty("requireMentionInBotThreads");
    }
  });

  it("accepts groups on account", () => {
    const result = MattermostConfigSchema.safeParse({
      accounts: {
        main: {
          baseUrl: "https://chat.example.com",
          groups: {
            "*": { requireMention: true },
          },
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("accepts account-scoped message and file action toggles", () => {
    const result = MattermostConfigSchema.safeParse({
      actions: { messages: false, downloadFiles: false, edit: false, delete: false, pins: false },
      accounts: {
        reader: {
          actions: { messages: true, downloadFiles: true, edit: true, delete: true, pins: true },
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("keeps omitted downloadFiles unset for runtime defaulting and account inheritance", () => {
    const parsed = MattermostConfigSchema.parse({
      accounts: {
        inherited: {},
        partial: { actions: { messages: false } },
        disabled: { actions: { downloadFiles: false } },
      },
    });

    expect(parsed).not.toHaveProperty("actions");
    expect(parsed.accounts?.inherited).not.toHaveProperty("actions");
    expect(parsed.accounts?.partial?.actions).toEqual({ messages: false });
    expect(parsed.accounts?.disabled?.actions).toEqual({ downloadFiles: false });
  });

  it("preserves omitted search and reference media fields for runtime inheritance", () => {
    const omitted = MattermostConfigSchema.parse({});
    expect(omitted).not.toHaveProperty("actions");
    expect(omitted).not.toHaveProperty("referenceMedia");
    const parsed = MattermostConfigSchema.parse({
      actions: { search: false },
      referenceMedia: { enabled: false },
      accounts: {
        inherited: {},
        empty: { actions: {}, referenceMedia: {} },
        partial: { actions: { messages: false } },
        on: { actions: { search: true }, referenceMedia: { enabled: true } },
      },
    });
    expect(parsed.actions).toEqual({ search: false });
    expect(parsed.referenceMedia).toEqual({ enabled: false });
    expect(parsed.accounts?.inherited).not.toHaveProperty("actions");
    expect(parsed.accounts?.inherited).not.toHaveProperty("referenceMedia");
    expect(parsed.accounts?.empty).toMatchObject({ actions: {}, referenceMedia: {} });
    expect(parsed.accounts?.empty?.actions).not.toHaveProperty("search");
    expect(parsed.accounts?.empty?.referenceMedia).not.toHaveProperty("enabled");
    expect(parsed.accounts?.partial?.actions).toEqual({ messages: false });
    expect(parsed.accounts?.on).toMatchObject({ actions: { search: true }, referenceMedia: { enabled: true } });
  });

  it("accepts explicitly enabled or disabled native Mattermost Blocks rendering", () => {
    expect(
      MattermostConfigSchema.safeParse({ interactions: { blocks: true } }).success,
    ).toBe(true);
    expect(
      MattermostConfigSchema.safeParse({ interactions: { blocks: false } }).success,
    ).toBe(true);
  });

  it("accepts account-scoped native approval routing and rejects unknown fields", () => {
    expect(
      MattermostConfigSchema.safeParse({
        execApprovals: {
          enabled: "auto",
          approvers: ["abcdefghijklmnopqrstuvwxyz"],
          target: "channel",
          agentFilter: ["main"],
          sessionFilter: ["mattermost"],
        },
      }).success,
    ).toBe(true);
    expect(
      MattermostConfigSchema.safeParse({ execApprovals: { enabled: true, surprise: true } })
        .success,
    ).toBe(false);
  });

  it("accepts bounded permalink hydration settings and rejects unsafe limits", () => {
    expect(
      MattermostConfigSchema.safeParse({
        permalinkHydration: {
          enabled: true,
          maxLinks: 3,
          maxPosts: 50,
          maxChars: 20000,
          allowedOrigins: ["https://mattermost.example.com"],
        },
      }).success,
    ).toBe(true);
    expect(
      MattermostConfigSchema.safeParse({ permalinkHydration: { maxLinks: 6 } }).success,
    ).toBe(false);
    expect(
      MattermostConfigSchema.safeParse({ permalinkHydration: { maxChars: 999 } }).success,
    ).toBe(false);
    expect(
      MattermostConfigSchema.safeParse({
        permalinkHydration: { allowedOrigins: ["https://mattermost.example.com/path"] },
      }).success,
    ).toBe(false);
  });

  it("accepts implicit mention policy at root and account scope", () => {
    const result = MattermostConfigSchema.safeParse({
      implicitMentions: { threadParticipation: false },
      accounts: {
        main: {
          implicitMentions: { replyToBot: false },
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("rejects unknown properties inside groups entry", () => {
    const result = MattermostConfigSchema.safeParse({
      groups: {
        "*": { requireMention: true, unknownProp: "bad" },
      },
    });
    expect(result.success).toBe(false);
  });

  it("rejects unsupported direct-message reply threading config", () => {
    const result = MattermostConfigSchema.safeParse({
      dm: {
        replyToMode: "all",
      },
    });
    expect(result.success).toBe(false);
  });

  it("rejects unknown per-chat-type reply threading keys", () => {
    const result = MattermostConfigSchema.safeParse({
      replyToModeByChatType: {
        forum: "all",
      },
    });
    expect(result.success).toBe(false);
  });
});

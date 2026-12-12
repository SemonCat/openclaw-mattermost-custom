import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createOpenClawCodingToolsAsync, type AnyAgentTool } from "openclaw/plugin-sdk/agent-harness";
import { resolveChannelGroupToolsPolicy } from "openclaw/plugin-sdk/channel-policy";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "./runtime-api.js";
import { MattermostConfigSchema } from "./config-schema-core.js";
import { MattermostChannelConfigSchema } from "./config-surface.js";
import { mattermostPlugin } from "./channel.js";
import { resolveMattermostGroupContext } from "./group-context.js";

const room = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
const sender = "bbbbbbbbbbbbbbbbbbbbbbbbbb";
const rootPolicy = { allow: ["read", "write"] };
const senderPolicy = { allow: ["read"] };
const cfg = {
  channels: { mattermost: { groups: {
    "*": { tools: rootPolicy, skills: ["review"] },
    [room]: { toolsBySender: {
      [`id:${sender}`]: senderPolicy,
      "username:renamed": { deny: ["read"] },
      "*": { deny: ["write"] },
    } },
  }, accounts: {
    inherited: {},
    own: { groups: { "*": { tools: { deny: ["read"] } } } },
    empty: { groups: {} },
  } } },
} as OpenClawConfig;

function resolve(overrides: Partial<Parameters<typeof resolveChannelGroupToolsPolicy>[0]> = {}) {
  return resolveChannelGroupToolsPolicy({
    cfg, channel: "mattermost", groupId: room, accountId: "inherited", ...overrides,
  });
}

describe("Mattermost public group tool policy", () => {
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "mattermost-policy-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", directory);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(directory, "missing.json"));
    vi.stubEnv("OPENCLAW_AGENT_DIR", path.join(directory, "agent"));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it("exposes SDK policy fields in the public schema without changing skills", () => {
    const parsed = MattermostConfigSchema.parse(cfg.channels!.mattermost);
    expect(parsed.groups![room]!.toolsBySender![`id:${sender}`]).toEqual(senderPolicy);
    const schema = MattermostChannelConfigSchema.schema as { properties: Record<string, unknown> };
    expect(JSON.stringify(schema.properties.groups)).toContain('"toolsBySender"');
    expect(JSON.stringify(schema.properties.groups)).toContain('"tools"');
    expect(resolveMattermostGroupContext({ cfg, accountId: "inherited", channelId: room, kind: "channel" }).skillFilter).toEqual(["review"]);
    // The host's flat-group fallback owns selection; no competing local resolver.
    expect(mattermostPlugin.groups?.resolveToolPolicy).toBeUndefined();
  });

  it("resolves exact, wildcard, account inheritance and account map replacement", () => {
    expect(resolve({ groupId: "other" })).toEqual(rootPolicy);
    expect(resolve({ senderId: sender })).toEqual(senderPolicy);
    expect(resolve({ accountId: "own", senderId: sender })).toEqual({ deny: ["read"] });
    expect(resolve({ accountId: "empty", senderId: sender })).toBeUndefined();
    expect(resolve({ cfg: { channels: { mattermost: { groups: {
      "*": { tools: rootPolicy }, [room]: { tools: {} },
    } } } } })).toEqual({});
    expect(resolve({ cfg: { channels: { mattermost: { groups: {
      "*": { tools: rootPolicy }, [room]: { tools: { allow: [] } },
    } } } } })).toEqual({ allow: [] });
  });

  it("prioritizes stable sender identity and respects senderPolicyMode", () => {
    expect(resolve({ senderId: sender, senderUsername: "renamed", senderPolicyMode: "always" })).toEqual(senderPolicy);
    expect(resolve({ senderId: sender, senderUsername: "renamed", senderPolicyMode: "never" })).toEqual(rootPolicy);
    expect(resolve({ senderId: "other", senderUsername: "renamed" })).toEqual({ deny: ["read"] });
    expect(resolve({ senderId: "other" })).toEqual({ deny: ["write"] });
    expect(resolve({ cfg: { channels: { mattermost: { groups: {
      [room]: { toolsBySender: {
        [`channel:mattermost:${sender}`]: { deny: ["edit"] },
        [`id:${sender}`]: senderPolicy,
      } },
    } } } }, senderId: sender })).toEqual({ deny: ["edit"] });
  });

  it.each([undefined, {}, { tools: {} }, { tools: { allow: [], deny: [] } }, { toolsBySender: {} }])("accepts omitted and empty policy %j", (group) => {
    expect(MattermostConfigSchema.safeParse({ groups: { [room]: group } }).success).toBe(true);
  });

  it.each([null, { tools: null }, { tools: [] }, { tools: { allow: "read" } },
    { tools: { unsupported: true } }, { toolsBySender: null },
    { toolsBySender: { [`id:${sender}`]: null } }])("rejects invalid policy %j", (group) => {
    expect(MattermostConfigSchema.safeParse({ groups: { [room]: group } }).success).toBe(false);
  });

  it("retains the SDK legacy-key schema while requiring typed keys at resolution", () => {
    const legacy = { groups: { [room]: { toolsBySender: { [sender]: rootPolicy } } } };
    expect(MattermostConfigSchema.safeParse(legacy).success).toBe(true);
    expect(() => resolve({ cfg: { channels: { mattermost: legacy } }, senderId: sender }))
      .toThrow("Untyped toolsBySender keys are retired");
  });

  it("uses the published host tool builder to intersect channel/sender policy with global deny", async () => {
    await writeFile(path.join(directory, "policy-input.txt"), "Mattermost policy fixture");
    const buildTools = (config: OpenClawConfig, senderId?: string) =>
      createOpenClawCodingToolsAsync({
        config, workspaceDir: directory,
        sessionKey: `agent:main:mattermost:channel:${room}`,
        messageProvider: "mattermost", groupId: room, agentAccountId: "inherited", senderId,
        toolConstructionPlan: {
          includeBaseCodingTools: true, includeShellTools: false,
          includeChannelTools: false, includeOpenClawTools: false, includePluginTools: false,
        },
      });
    const readFixture = { path: "policy-input.txt" };
    const permittedArgs = { read: readFixture, write: { path: "policy-output.txt", content: "fixture" } };
    const expectGated = async (tool: AnyAgentTool) => {
      // A per-turn refusal precedes argument validation and never touches the workspace.
      await expect(tool.execute(`deny-${tool.name}`, {})).resolves.toMatchObject({
        details: { gated: true },
      });
    };
    const expectCallable = async (
      tools: AnyAgentTool[],
      allowed: readonly (keyof typeof permittedArgs)[],
    ) => {
      for (const tool of tools) {
        const permitted = allowed.find((name) => name === tool.name);
        if (permitted) {
          const result = await tool.execute(`allow-${tool.name}`, permittedArgs[permitted]);
          expect(result.details).not.toMatchObject({ gated: true });
        } else {
          await expectGated(tool);
        }
      }
      expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(allowed));
    };

    await expectCallable(await buildTools(cfg, sender), ["read"]);
    await expectGated((await buildTools(cfg, "other")).find((tool) => tool.name === "write")!);
    const exactAllow = { channels: { mattermost: { groups: { [room]: { tools: rootPolicy } } } } };
    await expectCallable(await buildTools(exactAllow), ["read", "write"]);
    await expectCallable(await buildTools({ ...exactAllow, tools: { deny: ["read"] } }), ["write"]);
    await expectCallable(await buildTools({ ...cfg, tools: { deny: ["read"] } }, sender), []);
    const emptyPolicy = { channels: { mattermost: { groups: { [room]: { tools: {} } } } } };
    const read = (await buildTools(emptyPolicy)).find((tool) => tool.name === "read")!;
    await expect(read.execute("allow-empty-policy-read", readFixture)).resolves.toMatchObject({
      content: [{ type: "text", text: "Mattermost policy fixture" }],
    });
  });
});

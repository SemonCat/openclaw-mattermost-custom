// Mattermost tests cover model picker plugin behavior.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeSessionDeliveryState,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../runtime-api.js";
import {
  buildMattermostAllowedModelRefs,
  parseMattermostModelPickerContext,
  renderMattermostModelSummaryView,
  renderMattermostModelsPickerView,
  renderMattermostProviderPickerView,
  renderMattermostRuntimePickerView,
  resolveMattermostModelPickerCurrentModel,
  resolveMattermostModelPickerEntry,
} from "./model-picker.js";

const data = {
  byProvider: new Map<string, Set<string>>([
    ["anthropic", new Set(["claude-opus-4-5", "claude-sonnet-4-5"])],
    ["openai", new Set(["gpt-4.1", "gpt-5"])],
  ]),
  providers: ["anthropic", "openai"],
  resolvedDefault: {
    provider: "anthropic",
    model: "claude-opus-4-5",
  },
  modelNames: new Map<string, string>(),
};

describe("Mattermost model picker", () => {
  it("resolves bare /model and /models entry points", () => {
    expect(resolveMattermostModelPickerEntry("/model")).toEqual({ kind: "summary" });
    expect(resolveMattermostModelPickerEntry("/models")).toEqual({ kind: "providers" });
    expect(resolveMattermostModelPickerEntry("/models OpenAI")).toEqual({
      kind: "models",
      provider: "openai",
    });
    expect(resolveMattermostModelPickerEntry("/model openai/gpt-5")).toBeNull();
  });

  it("builds the allowed model refs set", () => {
    expect(buildMattermostAllowedModelRefs(data)).toEqual(
      new Set([
        "anthropic/claude-opus-4-5",
        "anthropic/claude-sonnet-4-5",
        "openai/gpt-4.1",
        "openai/gpt-5",
      ]),
    );
  });

  it("renders the summary view with a browse button", () => {
    const view = renderMattermostModelSummaryView({
      ownerUserId: "user-1",
      currentModel: "openai/gpt-5",
    });

    expect(view.text).toContain("Current: openai/gpt-5");
    expect(view.text).toContain("Tap below to browse models");
    expect(view.text).toContain("/oc_model <provider/model> to switch");
    expect(view.text).toContain("Choose a model, then confirm how to run it");
    expect(view.text).toContain("/oc_model <provider/model> --runtime <runtime>");
    const firstRow = view.buttons[0];
    if (!firstRow) {
      throw new Error("expected Mattermost model picker button row");
    }
    const browseButton = firstRow[0];
    if (!browseButton) {
      throw new Error("expected Mattermost browse providers button");
    }
    expect(browseButton.text).toBe("Browse providers");
  });

  it("trims accidental model spacing in Mattermost current-model text", () => {
    const view = renderMattermostModelSummaryView({
      ownerUserId: "user-1",
      currentModel: " OpenAI/ gpt-5 ",
    });

    expect(view.text).toContain("Current: openai/gpt-5");
  });

  it("renders providers and models with Telegram-style navigation", () => {
    const providersView = renderMattermostProviderPickerView({
      ownerUserId: "user-1",
      data,
      currentModel: "openai/gpt-5",
    });
    const providerTexts = providersView.buttons.flat().map((button) => button.text);
    expect(providerTexts).toContain("anthropic (2)");
    expect(providerTexts).toContain("openai (2)");

    const modelsView = renderMattermostModelsPickerView({
      ownerUserId: "user-1",
      data,
      provider: "openai",
      page: 1,
      currentModel: "openai/gpt-5",
    });
    const modelTexts = modelsView.buttons.flat().map((button) => button.text);
    expect(modelsView.text).toContain("Models (openai) - 2 available");
    expect(modelTexts).toContain("gpt-5 [current]");
    expect(modelTexts).toContain("Back to providers");
  });

  it("renders unique alphanumeric action ids per button", () => {
    const modelsView = renderMattermostModelsPickerView({
      ownerUserId: "user-1",
      data,
      provider: "openai",
      page: 1,
      currentModel: "openai/gpt-5",
    });

    const ids = modelsView.buttons.flat().map((button) => button.id);
    expect(ids.every((id) => typeof id === "string" && /^[a-z0-9]+$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("displays catalog provider names while keeping the provider ID in callbacks", () => {
    const labeled = { ...data, providerNames: new Map([["openai", "OpenAI"]]) };
    const providers = renderMattermostProviderPickerView({ ownerUserId: "user-1", data: labeled });
    expect(providers.buttons.flat()).toContainEqual(expect.objectContaining({
      text: "OpenAI (2)", context: expect.objectContaining({ provider: "openai" }),
    }));
    expect(renderMattermostModelsPickerView({
      ownerUserId: "user-1", data: labeled, provider: "openai",
    }).text).toContain("Models (OpenAI) - 2 available");
  });

  it("keeps full model and runtime identities in confirmation callbacks", () => {
    const model = `gpt-${"long-model/".repeat(20)}`;
    const runtimeData = {
      ...data,
      runtimeChoicesByModel: new Map([
        [`openai/${model}`, [
          { id: "openclaw", label: "OpenClaw", description: "Built-in tools" },
          { id: "codex", label: "Codex", description: "Codex runtime" },
        ]],
      ]),
    };
    const view = renderMattermostRuntimePickerView({
      ownerUserId: "user-1",
      data: runtimeData,
      provider: "openai",
      model,
      page: 2,
      currentRuntime: "codex",
    });
    expect(view.text).toContain(`Selected model: openai/${model}`);
    const buttons = view.buttons.flat();
    expect(buttons.map((button) => button.text)).toContain("Use Codex [current]");
    expect(parseMattermostModelPickerContext(buttons[1]!.context!)).toEqual({
      action: "apply",
      ownerUserId: "user-1",
      provider: "openai",
      model,
      page: 2,
      runtime: "codex",
    });
    expect(buttons.every((button) => /^[a-z0-9]+$/.test(button.id!))).toBe(true);
    expect(new Set(buttons.map((button) => button.id)).size).toBe(buttons.length);
  });

  it("distinguishes unknown runtime choices from an authoritative empty list", () => {
    const params = {
      ownerUserId: "user-1",
      provider: "openai",
      model: "gpt-5",
      page: 1,
      currentRuntime: "codex",
    };
    const unknown = renderMattermostRuntimePickerView({ ...params, data });
    expect(unknown.buttons.flat().map((button) => button.text))
      .toContain("Apply model (keep runtime)");
    const unavailable = renderMattermostRuntimePickerView({
      ...params,
      data: { ...data, runtimeChoicesByModel: new Map([["openai/gpt-5", []]]) },
    });
    expect(unavailable.text).toContain("No runtime is currently available");
    expect(unavailable.buttons.flat().map((button) => button.context?.action)).toEqual(["list"]);
  });

  it("parses signed picker contexts", () => {
    expect(
      parseMattermostModelPickerContext({
        oc_model_picker: true,
        action: "select",
        ownerUserId: "user-1",
        provider: "openai",
        page: 2,
        model: "gpt-5",
      }),
    ).toEqual({
      action: "select",
      ownerUserId: "user-1",
      provider: "openai",
      page: 2,
      model: "gpt-5",
    });
    expect(parseMattermostModelPickerContext({ action: "select" })).toBeNull();
  });

  it("does not coerce partial page strings in signed picker contexts", () => {
    expect(
      parseMattermostModelPickerContext({
        oc_model_picker: true,
        action: "list",
        ownerUserId: "user-1",
        provider: "openai",
        page: "+02",
      }),
    ).toEqual({
      action: "list",
      ownerUserId: "user-1",
      provider: "openai",
      page: 2,
    });
    expect(
      parseMattermostModelPickerContext({
        oc_model_picker: true,
        action: "list",
        ownerUserId: "user-1",
        provider: "openai",
        page: "2next",
      }),
    ).toEqual({
      action: "list",
      ownerUserId: "user-1",
      provider: "openai",
      page: 1,
    });
  });

  it.each([true, false])("resolves the current model with configured default=%s and no override", async (hasDefault) => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-model-picker-"));
    try {
      const cfg: OpenClawConfig = {
        session: {
          store: path.join(testDir, "{agentId}.json"),
        },
        agents: {
          defaults: {
            model: "anthropic/claude-opus-4-5",
          },
          list: [
            {
              id: "support",
              model: "openai/gpt-5",
            },
          ],
        },
      };
      const providerData = {
        byProvider: new Map<string, Set<string>>([
          ["anthropic", new Set(["claude-opus-4-5"])],
          ["openai", new Set(["gpt-5"])],
        ]),
        providers: ["anthropic", "openai"],
        resolvedDefault: hasDefault ? {
          provider: "openai",
          model: "gpt-5",
        } : undefined,
        modelNames: new Map<string, string>(),
      };

      expect(
        await resolveMattermostModelPickerCurrentModel({
          cfg,
          route: {
            agentId: "support",
            sessionKey: "agent:support:main",
          },
          data: providerData,
        }),
      ).toBe(hasDefault ? "openai/gpt-5" : undefined);
    } finally {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("resolves current and parent model overrides from targeted session entries", async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-model-picker-"));
    const previousStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = testDir;
    try {
      const storePath = path.join(testDir, "agents", "{agentId}", "sessions", "sessions.json");
      const supportStorePath = path.join(testDir, "agents", "support", "sessions", "sessions.json");
      const parentSessionKey = "agent:support:mattermost:default:channel-1";
      const childSessionKey = "agent:support:mattermost:default:child-with-explicit-parent";
      const directSessionKey = "agent:support:mattermost:default:direct-1";
      await upsertSessionEntry({
        agentId: "support",
        storePath: supportStorePath,
        sessionKey: parentSessionKey,
        entry: {
          providerOverride: "anthropic",
          modelOverride: "claude-sonnet-4-5",
          chatType: "channel",
          delivery: normalizeSessionDeliveryState({ context: { channel: "channel-1" } }),
          sessionId: "parent-session",
          updatedAt: 1,
        },
      });
      await upsertSessionEntry({
        agentId: "support",
        storePath: supportStorePath,
        sessionKey: childSessionKey,
        entry: {
          parentSessionKey,
          chatType: "channel",
          delivery: normalizeSessionDeliveryState({
            context: { channel: "child-with-explicit-parent" },
          }),
          sessionId: "child-session",
          updatedAt: 2,
        },
      });
      await upsertSessionEntry({
        agentId: "support",
        storePath: supportStorePath,
        sessionKey: directSessionKey,
        entry: {
          providerOverride: "openai",
          modelOverride: "gpt-5",
          chatType: "channel",
          delivery: normalizeSessionDeliveryState({ context: { channel: "direct-1" } }),
          sessionId: "direct-session",
          updatedAt: 3,
        },
      });
      const cfg: OpenClawConfig = {
        session: {
          store: storePath,
        },
      };

      expect(
        await resolveMattermostModelPickerCurrentModel({
          cfg,
          route: {
            agentId: "support",
            sessionKey: directSessionKey,
          },
          data,
          readConsistency: "latest",
        }),
      ).toBe("openai/gpt-5");
      expect(
        await resolveMattermostModelPickerCurrentModel({
          cfg,
          route: {
            agentId: "support",
            sessionKey: childSessionKey,
          },
          data,
          readConsistency: "latest",
        }),
      ).toBe("anthropic/claude-sonnet-4-5");
    } finally {
      if (previousStateDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = previousStateDir;
      }
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import type { MattermostClient } from "./client.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { createMattermostTaskProgressCard } from "./task-progress-card.js";
import { createMattermostTaskCardContinuation } from "./task-card-continuation.js";

type Events = MattermostMonitorContext["core"]["events"];
type Update = Parameters<Parameters<Events["onSessionTranscriptUpdate"]>[0]>[0];
const target = { agentId: "main", sessionId: "incarnation-1", sessionKey: "parent" };
const steps = ["Collect sources", "Validate report"];
const drain = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

const yieldedEnd = { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" };

async function fixture(options: { noPlan?: boolean; noChildren?: boolean; missingId?: boolean; yielded?: boolean; allCompleted?: boolean; childRunning?: boolean;
  progress?: { explanation?: string; markdown?: string }; adopted?: boolean;
  execRunId?: string;
  execReceipt?: Promise<"completed" | "failed" | "cancelled" | "skipped">;
  initialExecReceipt?: Promise<"completed"> } = {}) {
  const request = vi.fn<MattermostClient["request"]>(async () => (options.missingId ? { message: "accepted" } : { id: "original-card" }) as never);
  const client: MattermostClient = {
    baseUrl: "https://mattermost.example.com", apiBaseUrl: "https://mattermost.example.com/api/v4",
    token: "test-token", request, fetchImpl: vi.fn(),
  };
  const card = createMattermostTaskProgressCard({ client, channelId: "channel", log: vi.fn() });
  const listeners = new Set<(update: Update) => void>();
  const agentListeners = new Set<Parameters<Events["onAgentEvent"]>[0]>();
  const events = {
    getPendingExecContinuations: ({ runId }: { runId: string }) =>
      options.initialExecReceipt && runId === "original-run" ? [options.initialExecReceipt]
        : options.execReceipt && (!options.execRunId || options.execRunId === runId)
        ? [options.execReceipt] : [],
    onSessionTranscriptUpdate: (listener: (update: Update) => void) => {
      listeners.add(listener); return () => { listeners.delete(listener); };
    },
    onAgentEvent: (listener: Parameters<Events["onAgentEvent"]>[0]) => {
      agentListeners.add(listener); return () => { agentListeners.delete(listener); };
    },
  } as Events;
  const bridge = createMattermostTaskCardContinuation({ events, log: vi.fn() });
  card.noteRunStart("original-run");
  if (options.progress?.markdown) card.noteToolStart({ name: "progress_card", phase: "start",
    toolCallId: "initial-card", args: options.progress });
  if (!options.noPlan) await card.updatePlan({ source: "openclaw", ...(options.progress ??
    { steps: steps.map(step => ({ step, status: options.allCompleted ? "completed" : "pending" })) }) });
  if (!options.noChildren) await card.noteVisibleWorkSessions([{ sessionKey: "child-1", status: options.childRunning ? "running" : "done" }]);
  const draft = { retire: vi.fn() };
  const releaseDraft = options.adopted ? bridge.retainProgressDraft({ ...target, draft }) : undefined;
  const owner = bridge.register({ ...target, initialRunId: "original-run", card,
    adoptedDraft: options.adopted ? draft : undefined })!;
  let seq = 0;
  const emit = (message: unknown, runId?: string, route = target) => {
    for (const listener of listeners) listener({ target: route, message, messageSeq: ++seq, runId });
  };
  const end = (runId: string, data: Record<string, unknown> = { phase: "end" }) => {
    for (const listener of agentListeners) listener({ runId, sessionKey: target.sessionKey, stream: "lifecycle", data });
  };
  const complete = (options: { runId?: string; partial?: boolean; outerError?: boolean;
    innerError?: boolean; wrongCall?: boolean; wrongWrapper?: boolean; terminal?: "stop" | "error" | "aborted";
    yielded?: boolean; lifecycleFirst?: boolean; skipLifecycle?: boolean;
    progress?: Record<string, unknown>; nested?: boolean; yieldToolOnly?: boolean;
    syntheticYieldAbort?: boolean; lifecycleData?: Record<string, unknown> } = {}) => {
    const runId = options.runId ?? "successor-run";
    emit({ role: "user", provenance: { kind: "inter_session", sourceChannel: "internal",
      sourceTool: "subagent_settle", sourceSessionKey: "child-1" }, content: [] });
    const terminalData = options.lifecycleData ?? (options.yielded ? yieldedEnd : {
      phase: options.terminal === "error" ? "error" : "end", aborted: options.terminal === "aborted",
    });
    if (options.lifecycleFirst) end(runId, terminalData);
    const args = options.progress ?? {
      plan: steps.map((step, index) => ({ step, status: options.partial && index === 1 ? "pending" : "completed" })),
    };
    if (options.nested) emit({ role: "custom", customType: "openclaw.nested-tool.v1",
      details: { runId, toolName: "progress_card", input: args, isError: options.outerError ?? false,
        result: { isError: options.innerError ?? false } } });
    else {
    emit({ role: "assistant", __openclaw: { runId }, stopReason: "toolUse",
      content: [{ type: "toolCall", id: "call-1", name: "tool_call", arguments: {
        id: "openclaw:core:progress_card", args,
      } }] });
    emit({ role: "toolResult", __openclaw: { runId },
      toolName: "tool_call", toolCallId: options.wrongCall ? "foreign-call" : "call-1", isError: options.outerError ?? false,
      content: [{ type: "text", text: JSON.stringify({
        tool: { id: options.wrongWrapper ? "other-tool" : "openclaw:core:progress_card", name: "progress_card", source: "openclaw" },
        result: { isError: options.innerError ?? false, content: [], details: { revision: 2, steps: { completed: 2, total: 2 } } },
      }) }] });
    }
    if (options.yieldToolOnly) {
      if (options.syntheticYieldAbort) {
        emit({ role: "assistant", __openclaw: { runId }, stopReason: "toolUse",
          content: [{ type: "toolCall", id: `${runId}-yield`, name: "sessions_yield", arguments: {} }] });
      }
      emit({ role: "toolResult", __openclaw: { runId }, toolName: "sessions_yield",
        toolCallId: `${runId}-yield`, isError: false, details: { status: "yielded" }, content: [] });
      if (options.syntheticYieldAbort) {
        emit({ role: "assistant", __openclaw: { runId }, stopReason: "aborted",
          content: [{ type: "text", text: "" }] }, runId);
      }
    } else {
      emit({ role: "assistant", __openclaw: { runId },
        stopReason: options.terminal ?? "stop", content: [{ type: "text", text: "Result delivered separately" }] }, runId);
    }
    if (!options.skipLifecycle && !options.lifecycleFirst) end(runId, terminalData);
  };
  const finish = async () => {
    if (options.yielded) card.noteAgentEvent({ runId: "original-run", stream: "lifecycle", data: yieldedEnd });
    await card.finish({ outcome: "completed", execContinuationPending: owner.prepareInitialFinish() });
    owner.finishInitial();
  };
  const assertCompleted = () => {
    expect(request.mock.calls.filter(([path]) => path === "/posts?silent=true")).toHaveLength(1);
    expect(request.mock.calls.slice(1).every(([path]) => path === "/posts/original-card/patch")).toBe(true);
    const body = JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body));
    expect(body.message).toContain("Task progress · Completed");
    for (const step of steps) expect(body.message).toContain(`- [x] ${step}`);
    expect(body.message).not.toContain("Result delivered separately");
  };
  const message = () => JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body)).message as string;
  return { request, bridge, listeners, agentListeners, emit, complete, end, finish, assertCompleted, message, card, draft, releaseDraft };
}

afterEach(() => vi.useRealTimers());

const notifierInput = { role: "user", provenance: {
  kind: "inter_session", sourceTool: "sessions_send", sourceSessionKey: "notifier",
}, content: [] };
const notifierPlan = [
  { step: "Product checks", status: "completed" },
  { step: "Tool review", status: "completed" },
  { step: "Wait for notifier", status: "in_progress" },
  { step: "Activation verification", status: "pending" },
] as const;
function nativeSave(runId: string, completed = true) {
  const plan = notifierPlan.map(step => ({ ...step,
    step: !completed && step.step === "Wait for notifier" ? "Check fresh handoff" : step.step,
    status: completed ? "completed" : step.status }));
  return { role: "custom", customType: "openclaw.nested-tool.v1", details: {
    runId, toolName: "progress_card", isError: false, input: { plan },
    result: { content: [], details: { revision: completed ? 12 : 9, steps: {
      completed: completed ? 4 : 2, total: 4,
    } } },
  } };
}

describe("native session-card projection after automatic input", () => {
  it.each([undefined, { kind: "internal_system", sourceTool: "unknown" }])(
    "suspends original callbacks on adopted human/unknown input before initial finish: %j", async provenance => {
      const f = await fixture({ yielded: true, adopted: true });
      try {
        const count = f.request.mock.calls.length;
        f.emit({ role: "user", provenance, content: [] });
        await f.card.updatePlan({ source: "openclaw", steps: [
          { step: "Stale original callback", status: "completed" },
        ] });
        await drain();
        expect(f.request.mock.calls).toHaveLength(count);
        expect(f.message()).not.toContain("Stale original callback");
      } finally { f.bridge.stop(); }
    },
  );

  it.each([
    { sourceTool: "sessions_send", order: "before" },
    { sourceTool: "sessions_send", order: "after" },
    { sourceTool: "subagent_settle", order: "before" },
  ])("matches $sourceTool via a live save $order the direct call", async ({ sourceTool, order }) => {
    const f = await fixture({ yielded: true });
    const runId = "notifier-run";
    const save = (source: string) => {
      for (const listener of f.agentListeners) listener({ ...target, runId: source, stream: "tool",
        data: { phase: "result", name: "progress_card", toolCallId: "save", isError: false,
          result: { details: { revision: 12 } } } });
    };
    try {
      await f.finish();
      f.emit(sourceTool === "sessions_send" ? notifierInput : {
        role: "user", provenance: { kind: "inter_session", sourceChannel: "internal",
          sourceTool, sourceSessionKey: "child-1" },
      });
      if (order === "before") save(runId);
      f.emit({ role: "assistant", __openclaw: { runId }, content: [
        { type: "toolCall", id: "save", name: "progress_card", arguments: nativeSave(runId).details.input },
      ] });
      if (order === "after") {
        save("foreign");
        await drain();
        expect(f.message()).not.toContain("Product checks");
        save(runId);
      }
      f.emit({ role: "assistant", __openclaw: { runId }, stopReason: "stop", content: [] }, runId);
      f.end(runId);
      await drain();
      expect(f.message()).toContain("Task progress · Completed");
      expect(f.message()).toContain("Product checks");
    } finally { f.bridge.stop(); }
  });

  it.each([false, true])("preserves early native lifecycle across automatic input, before initial finish=%s", async before => {
    const f = await fixture({ yielded: true });
    try {
      if (!before) await f.finish();
      f.emit(notifierInput);
      f.end("notifier-run");
      f.emit(nativeSave("notifier-run"));
      f.emit({ role: "assistant", __openclaw: { runId: "notifier-run" },
        stopReason: "stop", content: [] }, "notifier-run");
      if (before) await f.finish();
      await drain();
      expect(f.message()).toContain("Task progress · Completed");
    } finally { f.bridge.stop(); }
  });

  it.each([
    { before: false, adopted: false }, { before: true, adopted: false },
    { before: false, adopted: true }, { before: true, adopted: true },
  ])("projects notifier 2/4 then 4/4 onto the original card, before=$before adopted=$adopted", async ({ before, adopted }) => {
    const f = await fixture({ yielded: true, adopted });
    try {
      await f.card.updatePlan({ source: "openclaw", steps: [...notifierPlan] });
      if (!before) await f.finish();
      f.emit(notifierInput);
      f.emit({ role: "assistant", __openclaw: { runId: "notifier-run" }, stopReason: "toolUse",
        content: [{ type: "toolCall", id: "dispatch", name: "dispatch_action", arguments: {} }] });
      f.emit(nativeSave("notifier-run", false));
      if (before) await f.finish();
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      expect(f.message()).toContain("Check fresh handoff");
      expect(f.message()).not.toContain("Wait for notifier");
      f.emit({ role: "assistant", __openclaw: { runId: "notifier-run" },
        stopReason: "stop", content: [] }, "notifier-run");
      f.end("notifier-run");
      await drain();
      expect(f.message()).toContain("Task progress · Incomplete");
      f.emit(notifierInput);
      f.emit(nativeSave("completed-run"));
      f.emit({ role: "assistant", __openclaw: { runId: "completed-run" },
        stopReason: "stop", content: [] }, "completed-run");
      f.end("completed-run");
      await drain();
      expect(f.message()).toContain("Task progress · Completed");
      for (const step of notifierPlan) expect(f.message()).toContain(`- [x] ${step.step}`);
      expect(f.request.mock.calls.filter(([path]) => path === "/posts?silent=true")).toHaveLength(1);
      expect(f.request.mock.calls.slice(1).every(([path]) => path === "/posts/original-card/patch")).toBe(true);
    } finally { f.bridge.stop(); }
  });

  it.each([undefined, "exec"])("preserves the initial callback across runtime input sourceTool=%s", async sourceTool => {
    const f = await fixture({ yielded: true });
    try {
      f.emit({ role: "user", provenance: { kind: "internal_system", sourceTool }, content: [] });
      await f.card.updatePlan({ source: "openclaw", steps: [...notifierPlan] });
      await f.finish();
      f.emit(notifierInput);
      f.emit(nativeSave("notifier-run"));
      f.emit({ role: "assistant", __openclaw: { runId: "notifier-run" },
        stopReason: "stop", content: [] }, "notifier-run");
      f.end("notifier-run");
      await drain();
      expect(f.message()).toContain("Task progress · Completed");
    } finally { f.bridge.stop(); }
  });

  it.each(["notification", "prose", "lifecycle", "outer-error", "inner-error", "missing-revision", "cleared", "wrong-tool"])(
    "does not reopen or finalize without a successful save: %s", async cause => {
      const f = await fixture({ yielded: true });
      try {
        await f.finish();
        const count = f.request.mock.calls.length;
        f.emit(notifierInput);
        if (cause === "prose") f.emit({ role: "assistant", __openclaw: { runId: "unproven" },
          stopReason: "stop", content: [{ type: "text", text: "All four completed" }] }, "unproven");
        if (cause !== "notification" && cause !== "prose" && cause !== "lifecycle") {
          const event = nativeSave("unproven");
          if (cause === "outer-error") event.details.isError = true;
          if (cause === "inner-error") Object.assign(event.details.result, { isError: true });
          if (cause === "missing-revision") event.details.result.details.revision = 0;
          if (cause === "cleared") event.details.input.plan = [];
          if (cause === "wrong-tool") event.details.toolName = "other_tool";
          f.emit(event);
          f.emit({ role: "assistant", __openclaw: { runId: "unproven" }, stopReason: "stop", content: [] }, "unproven");
        }
        f.end("unproven", { phase: "end" });
        await drain();
        expect(f.request.mock.calls).toHaveLength(count);
        // Unproven lifecycle cannot poison the retained owner.
        f.emit(notifierInput);
        f.emit(nativeSave("verified"));
        await drain();
        expect(f.request.mock.calls.length).toBeGreaterThan(count);
      } finally { f.bridge.stop(); }
    },
  );

  it.each(["human", "new-inbound", "incarnation", "unknown-runtime", "foreign-child"])(
    "prevents notifier resurrection after %s, even with host custody", async cause => {
      const f = await fixture({ yielded: true, adopted: true });
      try {
        await f.finish();
        if (cause === "human") f.emit({ role: "user", content: [] });
        if (cause === "new-inbound") f.bridge.retireSession(target.sessionKey);
        if (cause === "incarnation") f.emit({ role: "user" }, undefined, { ...target, sessionId: "new" });
        if (cause === "unknown-runtime") f.emit({ role: "user", provenance: { kind: "internal_system", sourceTool: "unknown" } });
        if (cause === "foreign-child") f.emit({ role: "user", provenance: {
          kind: "inter_session", sourceTool: "subagent_settle", sourceChannel: "internal", sourceSessionKey: "unrelated",
        } });
        const count = f.request.mock.calls.length;
        f.emit(notifierInput);
        f.emit(nativeSave("notifier-run"));
        f.emit({ role: "assistant", __openclaw: { runId: "notifier-run" }, stopReason: "stop", content: [] }, "notifier-run");
        f.end("notifier-run");
        await drain();
        expect(f.request.mock.calls).toHaveLength(count);
      } finally { f.bridge.stop(); }
    },
  );

  it("requires a fresh native save after a ready-phase exec wake and fences queued previous writes", async () => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      const count = f.request.mock.calls.length;
      f.emit(notifierInput);
      f.emit(nativeSave("before-exec"));
      f.emit({ role: "user", provenance: { kind: "internal_system", sourceTool: "exec" } });
      f.emit({ role: "assistant", __openclaw: { runId: "exec-run" }, stopReason: "stop", content: [] }, "exec-run");
      f.end("exec-run");
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
      f.emit({ role: "user", provenance: { kind: "internal_system", sourceTool: "exec" } });
      f.emit(nativeSave("next-exec-run"));
      f.emit({ role: "assistant", __openclaw: { runId: "next-exec-run" }, stopReason: "stop", content: [] }, "next-exec-run");
      f.end("next-exec-run");
      await drain();
      expect(f.request.mock.calls.length).toBeGreaterThan(count);
    } finally { f.bridge.stop(); }
  });

  it.each(["foreign exec", "human input", "missing receipt"] as const)(
    "keeps the retained card fenced against %s during an exec handoff",
    async (boundary) => {
      const receipt = Promise.withResolvers<"completed">();
      const initial = Promise.withResolvers<"completed">();
      const f = await fixture({ yielded: true, noChildren: true, execRunId: "first-wake",
        execReceipt: boundary === "missing receipt" ? undefined : receipt.promise,
        initialExecReceipt: initial.promise });
      const wake = (runId: string) => f.emit({
        role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId },
      });
      const saveAndEnd = (runId: string) => {
        f.emit(nativeSave(runId));
        f.emit({ role: "assistant", __openclaw: { runId }, stopReason: "stop", content: [] }, runId);
        f.end(runId);
      };
      try {
        await f.finish();
        wake("original-run");
        f.emit(nativeSave("first-wake", false));
        f.emit({ role: "toolResult", __openclaw: { runId: "first-wake" },
          toolName: "sessions_yield", isError: false, details: { status: "yielded" } });
        f.end("first-wake", yieldedEnd);
        initial.resolve("completed");
        await drain();
        const writes = f.request.mock.calls.length;
        if (boundary === "foreign exec") {
          wake("first-wake");
          wake("unrelated-run");
          saveAndEnd("unrelated-wake");
        } else if (boundary === "human input") {
          wake("first-wake");
          f.emit({ role: "user", content: [] });
          saveAndEnd("human-run");
        } else {
          f.emit({ role: "user", provenance: { kind: "inter_session", sourceChannel: "internal",
            sourceTool: "subagent_settle", sourceSessionKey: "untracked-child" } });
        }
        await drain();
        expect(f.request.mock.calls).toHaveLength(writes);

        wake("first-wake");
        saveAndEnd("second-wake");
        receipt.resolve("completed");
        await drain();
        if (boundary !== "missing receipt") {
          expect(f.message()).toContain("Task progress · Completed");
        } else {
          expect(f.request.mock.calls).toHaveLength(writes);
          expect(f.message()).toContain("Task progress · In progress");
        }
      } finally { f.bridge.stop(); }
    },
  );

  it.each(["empty", "visible"] as const)("settles an admitted exec wake on an exact %s final message receipt", async (disposition) => {
    const initial = Promise.withResolvers<"completed">();
    const f = await fixture({ yielded: true, noChildren: true, initialExecReceipt: initial.promise });
    const runId = "exec-wake";
    const terminalReceipt = { runId, sessionId: target.sessionId, sourceReplyDelivered: true,
      terminalDisposition: disposition === "visible" ? "visible" : "not-visible",
      successfulToolNames: ["progress_card", "message"] };
    const lifecycle = { phase: "end", stopReason: "toolUse", aborted: false, executionSettled: true,
      terminalReply: { disposition }, terminalReceipt };
    try {
      await f.finish();
      f.emit({ role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId: "original-run" } });
      f.emit(nativeSave(runId));
      await drain();
      const writes = f.request.mock.calls.length;
      const noteLifecycle = vi.spyOn(f.card, "noteAgentEvent");
      for (const unproven of [
        { executionSettled: false },
        { terminalReply: { disposition: "visible" },
          terminalReceipt: { ...terminalReceipt, terminalDisposition: "not-visible" } },
        { terminalReceipt: { ...terminalReceipt, sourceReplyDelivered: false } },
        { terminalReceipt: { ...terminalReceipt, successfulToolNames: ["progress_card"] } },
        { terminalReceipt: { ...terminalReceipt, runId: "different-run" } },
        { terminalReceipt: { ...terminalReceipt, sessionId: "different-incarnation" } },
      ]) {
        f.end(runId, { ...lifecycle, ...unproven });
        await drain();
        expect(f.message()).toContain("Task progress · In progress");
        expect(f.request.mock.calls).toHaveLength(writes);
        expect(noteLifecycle).not.toHaveBeenCalled();
      }
      f.end(runId, lifecycle);
      await drain();
      expect(noteLifecycle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId, data: lifecycle }));
      initial.resolve("completed");
      await drain();
      expect(f.message()).toContain("Task progress · Completed");
      expect(f.request.mock.calls.at(-1)?.[0]).toBe("/posts/original-card/patch");
    } finally { f.bridge.stop(); }
  });

  it("retains the exact wake when its receipt settles before initial presentation finishes", async () => {
    const receipt = Promise.withResolvers<"completed">();
    const f = await fixture({ yielded: true, noChildren: true, execRunId: "original-run", execReceipt: receipt.promise });
    try {
      f.emit({ role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId: "original-run" } });
      f.emit(nativeSave("early-wake"));
      receipt.resolve("completed");
      await drain();
      expect(f.message()).not.toContain("Product checks");

      await f.finish();
      await drain();
      expect(f.message()).toContain("Task progress · Completed");
      expect(f.message()).toContain("- [x] Product checks");
      expect(f.request.mock.calls.at(-1)?.[0]).toBe("/posts/original-card/patch");
    } finally { f.bridge.stop(); }
  });

  it.each(["before", "after"])("tracks parallel wakes with a live save %s the committed call", async (order) => {
    const original = Promise.withResolvers<"completed">();
    const branch = Promise.withResolvers<"completed">();
    const f = await fixture({ yielded: true, noChildren: true, initialExecReceipt: original.promise,
      execRunId: "branch", execReceipt: branch.promise });
    const wake = (runId: string) => f.emit({
      role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId },
    });
    const yieldRun = (runId: string) => f.emit({ role: "toolResult", __openclaw: { runId },
      toolName: "sessions_yield", isError: false, details: { status: "yielded" } });
    try {
      await f.finish();
      wake("original-run");
      const tool = (runId: string, data: Record<string, unknown>) => {
        for (const listener of f.agentListeners) listener({ ...target, runId, stream: "tool", data });
      };
      for (const runId of ["foreign", "branch"]) {
        tool(runId, { phase: "start", name: "exec", toolCallId: "build",
          args: { title: `${runId} verification` } });
        tool(runId, { phase: "result", name: "exec", toolCallId: "build", isError: false,
          result: { details: { status: "running", sessionId: runId } } });
      }
      tool("branch", { phase: "result", name: "sessions_yield", toolCallId: "pause", isError: false,
        result: { details: { status: "yielded" } } });
      f.emit({ role: "assistant", __openclaw: { runId: "branch" }, content: [
        { type: "toolCall", id: "build", name: "exec" },
        { type: "toolCall", id: "pause", name: "sessions_yield" },
      ] });
      await drain();
      expect(f.message()).toContain("branch verification");
      expect(f.message()).not.toContain("foreign verification");
      // Another command from the initial run wakes before the branch lifecycle.
      wake("original-run");
      yieldRun("sibling");
      f.end("sibling", yieldedEnd);
      f.end("branch", yieldedEnd);
      await drain();
      wake("branch");
      const run = { runId: "resumed" };
      const plan = Array.from({ length: 5 }, (_, index) => ({
        step: `Step ${index + 1}`, status: index < 2 ? "completed" : "pending",
      }));
      const save = (revision: number, route = target, toolCallId = "progress") => {
        for (const listener of f.agentListeners) listener({ ...route, ...run, stream: "tool",
          data: { phase: "result", name: "progress_card", toolCallId, isError: false, result: { details: { revision } } } });
      };
      save(174, { ...target, sessionId: "foreign" });
      save(174, { ...target, agentId: "other" });
      save(174, target, "different-call");
      save(0);
      if (order === "before") save(174);
      f.emit({ role: "assistant", __openclaw: run, content: [
        { type: "toolCall", id: "progress", name: "progress_card", arguments: { plan, markdown: "Reviewing builds" } },
        { type: "toolCall", id: "build", name: "exec", arguments: {} },
      ] });
      await drain();
      if (order === "after") {
        expect(f.message()).not.toContain("Reviewing builds");
        save(174);
        await drain();
      }
      expect(f.message()).toContain("Reviewing builds");
      const writes = f.request.mock.calls.length;
      f.emit({ role: "toolResult", __openclaw: run, toolName: "progress_card", toolCallId: "progress",
        isError: false, details: { revision: 174 } });
      await drain();
      expect(f.message()).toContain("Reviewing builds");
      expect(f.request.mock.calls).toHaveLength(writes);
      expect(f.message().match(/- \[x\]/g)).toHaveLength(2);
      expect(f.request.mock.calls.at(-1)?.[0]).toBe("/posts/original-card/patch");
    } finally { f.bridge.stop(); }
  });

  it("matches a buffered second wake after replay discovers its pending receipt", async () => {
    const initial = Promise.withResolvers<"completed">();
    const second = Promise.withResolvers<"completed">();
    const f = await fixture({ yielded: true, noChildren: true, initialExecReceipt: initial.promise,
      execRunId: "first-wake", execReceipt: second.promise });
    const wake = (runId: string) => f.emit({
      role: "user", provenance: { kind: "internal_system", sourceTool: "exec", runId },
    });
    try {
      wake("original-run");
      f.emit(nativeSave("first-wake", false));
      f.emit({ role: "toolResult", __openclaw: { runId: "first-wake" },
        toolName: "sessions_yield", isError: false, details: { status: "yielded" } });
      f.end("first-wake", yieldedEnd);
      wake("first-wake");
      f.emit(nativeSave("second-wake"));
      initial.resolve("completed");
      await drain();
      expect(f.message()).not.toContain("Product checks");

      await f.finish();
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      expect(f.message()).toContain("- [x] Wait for notifier");
      expect(f.message()).not.toContain("Check fresh handoff");
      second.resolve("completed");
      await drain();
      expect(f.message()).toContain("Task progress · Completed");
      expect(f.request.mock.calls.at(-1)?.[0]).toBe("/posts/original-card/patch");
    } finally { f.bridge.stop(); }
  });

  it.each([["skipped", "Incomplete"], ["failed", "Failed"], ["cancelled", "Cancelled"]] as const)(
    "ends an unadopted card on a %s exec receipt after a card-free turn", async (outcome, status) => {
      const receipt = Promise.withResolvers<typeof outcome>();
      const f = await fixture({ yielded: true, noChildren: true, execRunId: "original-run", execReceipt: receipt.promise });
      try {
        await f.finish();
        f.bridge.retireSession(target.sessionKey)?.("card-free-run");
        f.emit({ role: "user", content: [] });
        expect(f.message()).toContain("Task progress · In progress");
        receipt.resolve(outcome);
        await drain();
        expect(f.message()).toContain(`Task progress · ${status}`);
        expect(f.request.mock.calls.at(-1)?.[0]).toBe("/posts/original-card/patch");
      } finally { f.bridge.stop(); }
    },
  );

  it("fences a pending exec card on human input without releasing a retained draft", async () => {
    const receipt = Promise.withResolvers<"failed">();
    const f = await fixture({ adopted: true, execReceipt: receipt.promise });
    try {
      await f.finish();
      expect(f.message()).toContain("Task progress · In progress");
      const writes = f.request.mock.calls.length;
      f.emit({ role: "user", content: [] });
      receipt.resolve("failed");
      await drain();
      expect(f.request.mock.calls).toHaveLength(writes);
      expect(f.draft.retire).not.toHaveBeenCalled();
      f.complete({});
      await drain();
      f.assertCompleted();
    } finally { f.bridge.stop(); }
  });

  it.each(["error", "aborted"] as const)("does not revive a notifier card after terminal %s", async terminal => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.emit(notifierInput);
      f.emit(nativeSave("failed-run"));
      f.emit({ role: "assistant", __openclaw: { runId: "failed-run" },
        stopReason: terminal, content: [] }, "failed-run");
      f.end("failed-run", terminal === "error" ? { phase: "error" } : { phase: "end", aborted: true });
      await drain();
      expect(f.message()).toContain(terminal === "error" ? "Task progress · Failed" : "Task progress · Cancelled");
      const count = f.request.mock.calls.length;
      f.emit(notifierInput);
      f.emit(nativeSave("revival"));
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });
});

describe("committed native task-card continuation retention", () => {
  it("continues an admitted child-only card and upgrades it through proven native progress", async () => {
    const f = await fixture({ noPlan: true, yielded: true });
    try {
      await f.finish();
      expect(f.card.canContinue()).toBe(true);
      f.complete({ lifecycleFirst: true });
      await drain();
      f.assertCompleted();
    } finally { f.bridge.stop(); }
  });
  it.each(["explanation", "markdown"] as const)(
    "continues a native %s-only card through repeated yields on the original identity", async (field) => {
      const f = await fixture({ yielded: true, progress: { [field]: "Initial structured progress" } });
      try {
        await f.finish();
        expect(f.message()).toContain("Task progress · In progress");
        f.complete({ yielded: true, lifecycleFirst: true,
          progress: { [field]: "Validating the collected evidence" } });
        await drain();
        expect(f.message()).toContain("Validating the collected evidence");
        expect(f.message()).toContain("Task progress · In progress");
        f.complete({ runId: "second-yield", yielded: true, nested: true,
          progress: { [field]: "Checking the final candidate" } });
        await drain();
        expect(f.message()).toContain("Checking the final candidate");
        expect(f.card.canContinue()).toBe(true);
        f.complete({ runId: "final-success", lifecycleFirst: true, nested: true,
          progress: { [field]: "Candidate verified" } });
        await drain();
        expect(f.message()).toContain("Candidate verified");
        expect(f.message()).toContain("Task progress · Completed");
        expect(f.card.canContinue()).toBe(false);
        expect(f.request.mock.calls.filter(([path]) => path === "/posts?silent=true")).toHaveLength(1);
        expect(f.request.mock.calls.slice(1).every(([path]) => path === "/posts/original-card/patch")).toBe(true);
        expect(f.message()).not.toContain("Result delivered separately");
      } finally { f.bridge.stop(); }
    },
  );

  it("replaces structured progress when a proven native continuation revises the checklist", async () => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.complete({ progress: { markdown: '<progress aria-label="Verified"></progress>\nReady for review',
        plan: [{ step: "Review revised candidate", status: "pending" }] } });
      await drain();
      expect(f.message()).toContain("**Verified**");
      expect(f.message()).toContain("Ready for review");
      expect(f.message()).toContain("- [ ] Review revised candidate");
      expect(f.message()).not.toContain(steps[0]);
      expect(f.message()).toContain("Task progress · Incomplete");
    } finally { f.bridge.stop(); }
  });

  it.each([false, true])("preserves repeated yields, native lifecycle before committed rows=%s", async (lifecycleFirst) => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      expect(f.message()).toContain("Task progress · In progress");
      f.complete({ yielded: true, partial: true, lifecycleFirst });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      f.complete({ runId: "second-yield", yielded: true, lifecycleFirst });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      expect(f.card.canContinue()).toBe(true);
      f.complete({ runId: "final-success", lifecycleFirst });
      await drain();
      f.assertCompleted();
    } finally { f.bridge.stop(); }
  });

  it.each([false, true])("buffers lifecycle before original return=%s", async (beforeReturn) => {
    const f = await fixture({ yielded: true, allCompleted: true });
    try {
      if (beforeReturn) f.complete({ lifecycleFirst: true });
      await f.finish();
      if (!beforeReturn) f.complete({ lifecycleFirst: true });
      await drain();
      f.assertCompleted();
    } finally { f.bridge.stop(); }
  });

  it("does not infer a successful terminal from assistant prose or stop alone", async () => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.complete({ skipLifecycle: true });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      f.end("unproven-run", { phase: "end" });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      f.end("successor-run", { phase: "end" });
      await drain();
      f.assertCompleted();
    } finally { f.bridge.stop(); }
  });

  it("updates the original card after 36 minutes within the absolute 24-hour cap", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    try {
      await f.finish();
      await vi.advanceTimersByTimeAsync(36 * 60 * 1_000);
      f.complete();
      await drain();
      f.assertCompleted();
    } finally { f.bridge.stop(); }
    expect(f.listeners.size).toBe(0);
    expect(f.agentListeners.size).toBe(0);
  });

  it.each([false, true])("ignores 80 original rows before a genuine continuation, successor before return=%s", async (beforeReturn) => {
    const f = await fixture();
    try {
      for (let i = 0; i < 80; i++) f.emit({ role: "toolResult", __openclaw: { runId: "original-run" },
        toolName: "read", toolCallId: `original-${i}`, isError: false, content: [] });
      if (beforeReturn) f.complete();
      await f.finish();
      if (!beforeReturn) f.complete();
      await drain();
      f.assertCompleted();
    } finally { f.bridge.stop(); }
  });

  it("expires after 24 hours and creates no successor card", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    try {
      await f.finish();
      const count = f.request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000 + 1);
      f.complete();
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });
});


describe("continuation ownership and terminal fences", () => {
  it("finishes previous tracking after the original presentation returns", async () => {
    const f = await fixture({ yielded: true, noChildren: true });
    try {
      const finishPreviousTracking = f.bridge.retireSession(target.sessionKey);
      expect(finishPreviousTracking).toBeTypeOf("function");
      finishPreviousTracking?.("fresh-run");
      await drain();
      expect(f.message()).toContain("Task progress · In progress");

      await f.finish();
      f.complete({});
      await drain();
      expect(f.message()).toContain("Task progress · Incomplete");
      expect(f.message()).toContain("Progress tracking ended when a new turn started in this thread.");
      expect(f.request.mock.calls.map(([path]) => path)).toEqual([
        "/posts?silent=true",
        "/posts/original-card/patch",
      ]);
    } finally { f.bridge.stop(); }
  });

  it.each([
    { phase: "end", expected: "Completed" },
    { phase: "error", expected: "Failed" },
    { phase: "end", aborted: true, expected: "Cancelled" },
    { phase: "end", stopReason: "timeout", aborted: true, expected: "Failed" },
    { ...yieldedEnd, expected: "In progress" },
  ])("joins only the committed terminal's late native receipt after draft retirement: %j", async ({ expected, ...data }) => {
    const f = await fixture({ yielded: true, adopted: true });
    try {
      await f.finish();
      f.complete({ skipLifecycle: true });
      f.releaseDraft?.();
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      f.end("foreign-run", data);
      for (const listener of f.agentListeners) listener({
        runId: "successor-run", sessionKey: "foreign-parent", stream: "lifecycle", data,
      });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      f.end("successor-run", data);
      await drain();
      expect(f.message()).toContain(`Task progress · ${expected}`);
      const count = f.request.mock.calls.length;
      f.complete({ runId: "after-release" });
      f.end("successor-run");
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });

  it.each(["human", "replacement", "stop", "expiry"] as const)(
    "fences a late native terminal receipt after draft retirement and %s", async (cause) => {
      vi.useFakeTimers();
      const f = await fixture({ yielded: true, adopted: true, allCompleted: true });
      try {
        await f.finish();
        const count = f.request.mock.calls.length;
        f.complete({ skipLifecycle: true });
        f.releaseDraft?.();
        if (cause === "human") f.emit({ role: "user", content: [] });
        if (cause === "replacement") f.emit({ role: "user" }, undefined, { ...target, sessionId: "replacement" });
        if (cause === "stop") f.bridge.stop();
        if (cause === "expiry") await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000 + 1);
        f.end("successor-run");
        await drain();
        expect(f.request.mock.calls).toHaveLength(count);
      } finally { f.bridge.stop(); }
    },
  );

  it.each(["completed", "partial", "error", "aborted"] as const)(
    "drains a proven %s terminal when host custody retires in the same tick", async (outcome) => {
      const f = await fixture({ yielded: true, adopted: true });
      try {
        await f.finish();
        f.complete({ partial: outcome === "partial",
          terminal: outcome === "error" || outcome === "aborted" ? outcome : "stop" });
        f.releaseDraft?.();
        f.complete({ runId: "after-retirement" });
        await drain();
        expect(f.message()).toContain(`Task progress · ${
          outcome === "error" ? "Failed" : outcome === "aborted" ? "Cancelled" :
          outcome === "partial" ? "Incomplete" : "Completed"}`);
        const count = f.request.mock.calls.length;
        f.complete({ runId: "later-run" });
        await drain();
        expect(f.request.mock.calls).toHaveLength(count);
      } finally { f.bridge.stop(); }
    },
  );

  it("joins an accepted edit before publishing a proven terminal during custody retirement", async () => {
    const f = await fixture({ yielded: true, adopted: true });
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    try {
      await f.finish();
      f.request.mockImplementationOnce(async () => {
        started.resolve();
        await pending.promise;
        return { id: "original-card" } as never;
      });
      f.complete();
      await started.promise;
      f.releaseDraft?.();
      pending.resolve();
      await drain();
      f.assertCompleted();
    } finally { pending.resolve(); f.bridge.stop(); }
  });

  it.each(["human", "replacement", "stop"] as const)(
    "fences a draining terminal after %s", async (cause) => {
      const f = await fixture({ yielded: true, adopted: true });
      try {
        await f.finish();
        const count = f.request.mock.calls.length;
        f.complete();
        f.releaseDraft?.();
        if (cause === "human") f.emit({ role: "user", content: [] });
        if (cause === "replacement") f.emit({ role: "user" }, undefined, { ...target, sessionId: "replacement" });
        if (cause === "stop") f.bridge.stop();
        await drain();
        expect(f.request.mock.calls).toHaveLength(count);
      } finally { f.bridge.stop(); }
    },
  );

  it("clears adopted run/call correlation on human input and requires fresh known-child settle provenance", async () => {
    const f = await fixture({ yielded: true, adopted: true });
    try {
      await f.finish();
      f.complete({ runId: "pre-steer-run", skipLifecycle: true });
      await drain();
      f.emit({ role: "user", content: [] });
      const count = f.request.mock.calls.length;
      f.emit({ role: "assistant", __openclaw: { runId: "pre-steer-run" }, content: [], stopReason: "stop" }, "pre-steer-run");
      f.end("pre-steer-run");
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
      f.complete({ runId: "fresh-settle-run", lifecycleFirst: true });
      await drain();
      f.assertCompleted();
    } finally { f.bridge.stop(); }
  });

  it("fences queued adopted writes and retires card authority when host custody ends", async () => {
    const f = await fixture({ yielded: true, adopted: true });
    try {
      await f.finish();
      const count = f.request.mock.calls.length;
      f.complete({ runId: "before-steer" });
      f.emit({ role: "user", content: [] });
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
      f.releaseDraft?.();
      f.complete({ runId: "after-host-retire" });
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });

  it("keeps host draft custody across new input, but revokes it on incarnation replacement", async () => {
    const f = await fixture({ yielded: true });
    const draft = { retire: vi.fn() };
    try {
      await f.finish();
      f.bridge.retainProgressDraft({ ...target, draft });
      f.bridge.retireSession(target.sessionKey);
      f.emit({ role: "user", content: [] });
      expect(draft.retire).not.toHaveBeenCalled();
      f.emit({ role: "user" }, undefined, { ...target, sessionId: "replacement" });
      expect(draft.retire).toHaveBeenCalledOnce();
      f.bridge.stop();
      expect(draft.retire).toHaveBeenCalledOnce();
    } finally { f.bridge.stop(); }
  });

  it.each(["foreign-child", "foreign-session", "foreign-agent", "replaced-incarnation", "web-ui-user", "new-inbound", "stop"])(
    "prevents edits after %s", async (cause) => {
      const f = await fixture();
      try {
        await f.finish();
        const count = f.request.mock.calls.length;
        if (cause === "foreign-child") f.emit({ role: "user", provenance: {
          kind: "inter_session", sourceChannel: "internal", sourceTool: "subagent_settle", sourceSessionKey: "unrelated-child",
        } });
        if (cause === "foreign-session") {
          for (const listener of f.listeners) listener({ target: { ...target, sessionKey: "other-account-parent" },
            messageSeq: 1, message: { role: "user" } });
          expect(f.request.mock.calls).toHaveLength(count);
          // A foreign session is ignored; ordinary input in the exact session retires.
          f.emit({ role: "user", content: [] });
        }
        if (cause === "foreign-agent") f.emit({ role: "user" }, undefined, { ...target, agentId: "foreign" });
        if (cause === "replaced-incarnation") f.emit({ role: "user" }, undefined, { ...target, sessionId: "reset-session" });
        if (cause === "web-ui-user") f.emit({ role: "user", content: [{ type: "text", text: "New independent work" }] });
        if (cause === "new-inbound") f.bridge.retireSession(target.sessionKey);
        if (cause === "stop") f.bridge.stop();
        f.complete();
        await drain();
        expect(f.request.mock.calls).toHaveLength(count);
      } finally { f.bridge.stop(); }
    },
  );

  it.each(["outer-error", "inner-error", "wrong-call", "wrong-wrapper"])("requires matching wrapped tool success: %s", async (cause) => {
    const f = await fixture();
    try {
      await f.finish();
      f.complete({ outerError: cause === "outer-error", innerError: cause === "inner-error",
        wrongCall: cause === "wrong-call", wrongWrapper: cause === "wrong-wrapper" });
      await drain();
      expect(f.message()).toContain("Task progress · Incomplete");
      for (const step of steps) expect(f.message()).not.toContain(`- [x] ${step}`);
    } finally { f.bridge.stop(); }
  });

  it("keeps a partial successful parent incomplete, and rejects stale earlier run updates", async () => {
    const f = await fixture();
    try {
      await f.finish();
      f.complete({ partial: true });
      await drain();
      expect(f.message()).toContain("Task progress · Incomplete");
      expect(f.message()).toContain(`- [x] ${steps[0]}`);
      expect(f.message()).toContain(`- [ ] ${steps[1]}`);
      const count = f.request.mock.calls.length;
      f.complete({ runId: "original-run" });
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
      f.complete({ runId: "successor-run" }); // Already used run cannot claim a new input.
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
      f.complete({ runId: "next-successor" });
      await drain();
      f.assertCompleted();
    } finally { f.bridge.stop(); }
  });

  it.each(["error", "aborted"] as const)("preserves terminal %s even with an explicit completed plan", async (terminal) => {
    const f = await fixture();
    try {
      await f.finish();
      f.complete({ terminal });
      await drain();
      expect(f.message()).toContain(`Task progress · ${terminal === "error" ? "Failed" : "Cancelled"}`);
      const count = f.request.mock.calls.length;
      f.complete({ runId: "later-run" });
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });

  it("preserves an early native cancellation reason through committed assistant settlement", async () => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.emit({ role: "user", provenance: { kind: "inter_session", sourceChannel: "internal",
        sourceTool: "subagent_settle", sourceSessionKey: "child-1" } });
      f.end("successor-run", { phase: "end", aborted: true, stopReason: "restart" });
      f.emit({ role: "assistant", __openclaw: { runId: "successor-run" },
        stopReason: "aborted", content: [] }, "successor-run");
      await drain();
      expect(f.message()).toContain("Task progress · Cancelled");
      expect(f.message()).toContain("Task cancelled: Gateway restart.");
      expect(f.request.mock.calls.slice(1).every(([path]) => path === "/posts/original-card/patch")).toBe(true);
      const count = f.request.mock.calls.length;
      f.complete({ runId: "later-run" });
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });

  it.each([false, true])("retains a tool-only clean yield until genuine successor completion (lifecycle first=%s)", async (lifecycleFirst) => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.complete({ yielded: true, yieldToolOnly: true, lifecycleFirst, partial: true });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      expect(f.message()).not.toContain("Task cancelled");
      f.complete({ runId: "second-yield", yielded: true, yieldToolOnly: true, lifecycleFirst });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      f.complete({ runId: "retry-successor", lifecycleFirst });
      await drain();
      f.assertCompleted();
    } finally { f.bridge.stop(); }
  });

  it.each([false, true])("keeps the card through synthetic yield aborts and child completion (lifecycle first=%s)", async (lifecycleFirst) => {
    const f = await fixture({ yielded: true, childRunning: true });
    const bodies = () => f.request.mock.calls.map(([, options]) => JSON.parse(String(options?.body)));
    try {
      await f.finish();
      for (const runId of ["yield-1", "yield-2"]) {
        f.complete({ runId, yielded: true, yieldToolOnly: true,
          syntheticYieldAbort: true, lifecycleFirst, partial: true });
        await drain();
        expect(f.message()).toContain("Task progress · In progress");
        expect(f.card.canContinue()).toBe(true);
        expect(bodies().at(-1).props.openclaw_task_progress.work_session_counts).toMatchObject({
          running: 1, completed: 0,
        });
      }
      for (const listener of f.agentListeners) listener({
        runId: "child-run", sessionKey: "child-1", stream: "lifecycle",
        data: { phase: "end", aborted: false, stopReason: "end_turn" },
      });
      await drain();
      expect(bodies().at(-1).props.openclaw_task_progress.work_session_counts).toMatchObject({
        running: 0, completed: 1,
      });
      f.complete({ runId: "final-success", lifecycleFirst });
      await drain();
      f.assertCompleted();
      expect(bodies().every(body => !body.message.includes("Cancelled"))).toBe(true);
      expect(bodies().at(-1).props.openclaw_task_progress.work_session_counts).toMatchObject({
        running: 0, completed: 1,
      });
      expect(f.card.canContinue()).toBe(false);
    } finally { f.bridge.stop(); }
  });

  it("waits for native pause evidence after a yield result and empty aborted transcript", async () => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.complete({ yielded: true, yieldToolOnly: true, syntheticYieldAbort: true,
        skipLifecycle: true, partial: true });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      const count = f.request.mock.calls.length;
      f.end("foreign-run", yieldedEnd);
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
      f.end("successor-run", yieldedEnd);
      await drain();
      f.complete({ runId: "final-success" });
      await drain();
      f.assertCompleted();
      expect(f.request.mock.calls.every(([, options]) => !String(options?.body).includes("Cancelled"))).toBe(true);
    } finally { f.bridge.stop(); }
  });

  describe.each([false, true])("deferred yield receipt after adopted draft release (drained=%s)", (beforeRelease) => {
    it.each([
      { data: yieldedEnd, expected: "In progress" },
      { data: { phase: "end", aborted: true }, expected: "Cancelled" },
      { data: { phase: "end", aborted: true, stopReason: "restart" }, expected: "Cancelled",
        note: "Task cancelled: Gateway restart." },
      { data: { phase: "end", aborted: true, stopReason: "superseded" }, expected: "Cancelled",
        note: "Task cancelled: replaced by a newer session writer." },
      { data: { phase: "error" }, expected: "Failed" },
      { data: { phase: "end", aborted: true, stopReason: "timeout" }, expected: "Failed",
        note: "Task failed: the run timed out." },
    ])("joins only the native terminal after synthetic abort: $data", async ({ data, expected, note }) => {
      const f = await fixture({ yielded: true, adopted: true });
      try {
        await f.finish();
        f.complete({ yielded: true, yieldToolOnly: true, syntheticYieldAbort: true,
          skipLifecycle: true, partial: true });
        if (beforeRelease) await drain();
        f.releaseDraft?.();
        await drain();
        expect(f.message()).toContain("Task progress · In progress");
        const pending = f.request.mock.calls.length;
        f.end("foreign-run", data);
        await drain();
        expect(f.request.mock.calls).toHaveLength(pending);
        f.end("successor-run", data);
        await drain();
        expect(f.message()).toContain(`Task progress · ${expected}`);
        if (note) expect(f.message()).toContain(note);
        const count = f.request.mock.calls.length;
        f.complete({ runId: "after-host-release" });
        await drain();
        expect(f.request.mock.calls).toHaveLength(count);
        expect(f.request.mock.calls.filter(([path]) => path === "/posts?silent=true")).toHaveLength(1);
        expect(f.request.mock.calls.slice(1).every(([path]) => path === "/posts/original-card/patch")).toBe(true);
      } finally { f.bridge.stop(); }
    });
  });

  it.each([false, true])("retires a settled synthetic yield with host custody (drained=%s)", async (beforeRelease) => {
    const f = await fixture({ yielded: true, adopted: true });
    try {
      await f.finish();
      f.complete({ yielded: true, yieldToolOnly: true, syntheticYieldAbort: true,
        lifecycleFirst: true, partial: true });
      if (beforeRelease) await drain();
      f.releaseDraft?.();
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      const count = f.request.mock.calls.length;
      f.end("successor-run", { phase: "error" });
      f.complete({ runId: "after-host-release" });
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });

  describe.each([false, true])("native failure precedence (lifecycle first=%s)", (lifecycleFirst) => {
    it.each([
      { data: { phase: "end", aborted: true }, expected: "Cancelled" },
      { data: { phase: "end", status: "cancelled" }, expected: "Cancelled" },
      { data: { phase: "end", aborted: true, stopReason: "restart" }, expected: "Cancelled",
        note: "Task cancelled: Gateway restart." },
      { data: { phase: "end", aborted: true, stopReason: "superseded" }, expected: "Cancelled",
        note: "Task cancelled: replaced by a newer session writer." },
      { data: { phase: "error" }, expected: "Failed" },
      { data: { phase: "end", error: "execution failed" }, expected: "Failed" },
      { data: { phase: "end", aborted: true, stopReason: "timeout" }, expected: "Failed",
        note: "Task failed: the run timed out." },
      { data: { phase: "end", status: "timed_out" }, expected: "Failed" },
      { data: { phase: "end", timeoutPhase: "provider", aborted: true }, expected: "Failed" },
    ])("preserves true outcomes with a successful yield and synthetic abort: $data", async ({ data, expected, note }) => {
      const f = await fixture({ yielded: true });
      try {
        await f.finish();
        f.complete({ yieldToolOnly: true, syntheticYieldAbort: true, lifecycleFirst,
          lifecycleData: { ...yieldedEnd, ...data } });
        await drain();
        expect(f.message()).toContain(`Task progress · ${expected}`);
        if (note) expect(f.message()).toContain(note);
        expect(f.card.canContinue()).toBe(false);
        const count = f.request.mock.calls.length;
        f.complete({ runId: "later-run" });
        await drain();
        expect(f.request.mock.calls).toHaveLength(count);
      } finally { f.bridge.stop(); }
    });
  });

  it.each([
    { data: { phase: "end", aborted: true, stopReason: "restart" }, expected: "Cancelled" },
    { data: { phase: "end", aborted: true, stopReason: "superseded" }, expected: "Cancelled" },
    { data: { phase: "error" }, expected: "Failed" },
    { data: { phase: "end", aborted: true, stopReason: "timeout" }, expected: "Failed" },
  ])("honours a native failure after the clean yield has finished: $data", async ({ data, expected }) => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.complete({ yielded: true, yieldToolOnly: true, syntheticYieldAbort: true });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      f.end("successor-run", data);
      await drain();
      expect(f.message()).toContain(`Task progress · ${expected}`);
      expect(f.card.canContinue()).toBe(false);
    } finally { f.bridge.stop(); }
  });

  it.each([
    { content: [{ type: "text", text: "Actual interrupted output" }] },
    { content: [{ type: "text", text: "" }], errorMessage: "Actual interruption" },
    { content: [{ type: "toolCall", id: "another-call", name: "read", arguments: {} }] },
  ])("does not hide a non-synthetic aborted assistant after a yield result: %j", async (message) => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.complete({ yielded: true, yieldToolOnly: true, skipLifecycle: true });
      f.emit({ role: "assistant", __openclaw: { runId: "successor-run" },
        stopReason: "aborted", ...message }, "successor-run");
      await drain();
      expect(f.message()).toContain("Task progress · Cancelled");
      expect(f.card.canContinue()).toBe(false);
    } finally { f.bridge.stop(); }
  });

  it.each([
    { aborted: true, expected: "Cancelled" },
    { status: "cancelled", expected: "Cancelled" },
    { stopReason: "timeout", aborted: true, expected: "Failed" },
    { stopReason: "timeout", expected: "Failed" },
    { timeoutPhase: "provider", aborted: true, expected: "Failed" },
    { phase: "error", expected: "Failed" },
  ])("does not let a successful yield result suppress terminal failure: %j", async ({ expected, ...data }) => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.complete({ yielded: true, yieldToolOnly: true, skipLifecycle: true });
      f.end("successor-run", { ...yieldedEnd, ...data });
      await drain();
      expect(f.message()).toContain(`Task progress · ${expected}`);
      const count = f.request.mock.calls.length;
      f.complete({ runId: "later-run" });
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });

  it.each([
    { yielded: false }, { livenessState: "running" }, { stopReason: "stop" },
  ])("requires strict native pause facts for a tool-only yield: %j", async (data) => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.complete({ yielded: true, yieldToolOnly: true, skipLifecycle: true, partial: true });
      f.end("successor-run", { ...yieldedEnd, ...data });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      const count = f.request.mock.calls.length;
      f.complete({ runId: "unproven-successor" });
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });

  it.each(["planless", "accepted-without-id"])("does not create or adopt a card for %s", async (cause) => {
    const f = await fixture({ noPlan: cause === "planless", noChildren: cause === "planless",
      missingId: cause === "accepted-without-id" });
    try {
      await f.finish();
      const count = f.request.mock.calls.length;
      f.complete();
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
      expect(f.card.postId()).toBeUndefined();
      expect(f.request.mock.calls.filter(([path]) => path === "/posts?silent=true")).toHaveLength(cause === "planless" ? 0 : 1);
    } finally { f.bridge.stop(); }
  });

  it("fences queued continuation writes on immediate new input", async () => {
    const f = await fixture();
    try {
      await f.finish();
      const count = f.request.mock.calls.length;
      f.complete();
      f.emit({ role: "user", content: [] });
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });

  it.each([false, true])("preserves the unprovenanced human correction fence, before initial finish=%s", async (beforeFinish) => {
    const f = await fixture({ yielded: true });
    try {
      if (!beforeFinish) await f.finish();
      f.emit({ role: "user", provenance: null, content: [{ type: "text", text: "Correct output folder" }] });
      // Later original-run tools do not prove this user row's adoption authority.
      f.emit({ role: "assistant", __openclaw: { runId: "original-run" }, content: [] });
      if (beforeFinish) await f.finish();
      const count = f.request.mock.calls.length;
      f.complete();
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
      expect(f.message()).toContain("Task progress · In progress");
    } finally { f.bridge.stop(); }
  });

  it("correlates a failure received before successor rows without waiting for a final assistant", async () => {
    const f = await fixture({ yielded: true });
    try {
      await f.finish();
      f.emit({ role: "user", provenance: { kind: "inter_session", sourceChannel: "internal",
        sourceTool: "subagent_settle", sourceSessionKey: "child-1" } });
      f.end("successor-run", { phase: "error" });
      await drain();
      expect(f.message()).toContain("Task progress · In progress");
      f.emit({ role: "assistant", __openclaw: { runId: "successor-run" }, stopReason: "toolUse", content: [] });
      await drain();
      expect(f.message()).toContain("Task progress · Failed");
      const count = f.request.mock.calls.length;
      f.complete({ runId: "later-run" });
      await drain();
      expect(f.request.mock.calls).toHaveLength(count);
    } finally { f.bridge.stop(); }
  });
});

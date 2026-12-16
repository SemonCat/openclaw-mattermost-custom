import { describe, expect, it, vi } from "vitest";
import {
  attachMattermostRestartRecoveryProgress,
  createMattermostRestartRecoveryProgressBridge,
  parseMattermostRestartRecoverySessionKey,
  type MattermostRestartRecoveryEvent,
  type MattermostRestartRecoveryRunUi,
} from "./restart-recovery-progress.js";
import { buildMattermostPostIdentityProps } from "./post-identity.js";
import { createMattermostTaskCardContinuation } from "./task-card-continuation.js";
import type { MattermostMonitorContext } from "./monitor-types.js";

function createHarness() {
  let listener: ((event: MattermostRestartRecoveryEvent) => void) | undefined;
  const runs = new Map<
    string,
    MattermostRestartRecoveryRunUi & {
      event: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }
  >();
  const createRunUi = vi.fn((params: { runId: string }) => {
    const run = { event: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    runs.set(params.runId, run);
    return run;
  });
  const unsubscribe = vi.fn();
  const bridge = createMattermostRestartRecoveryProgressBridge({
    subscribe: (next) => {
      listener = next;
      return unsubscribe;
    },
    createRunUi,
    log: vi.fn(),
  });
  const emit = (event: MattermostRestartRecoveryEvent) => listener?.(event);
  return { bridge, createRunUi, emit, runs, unsubscribe };
}

describe("Mattermost restart recovery progress", () => {
  it.each([
    { status: "cancelled", fence: undefined, tool: "wrapped echo" },
    { status: "in_progress", fence: undefined, tool: "wrapped echo" },
    { status: "in_progress", fence: undefined, tool: "notes echo" },
    { status: "in_progress", fence: undefined, tool: "changed plan" },
    { status: "cancelled", fence: undefined, tool: "native" },
    { status: "in_progress", fence: undefined, tool: "native" },
    { status: "cancelled", fence: undefined, tool: "no plan yet" },
    { status: "in_progress", fence: undefined, tool: "direct save" },
    { status: "in_progress", fence: undefined, tool: "direct save and live echo" },
    { status: "cancelled", fence: undefined, route: "bound" },
    { status: "in_progress", fence: undefined, route: "direct" },
    { status: "in_progress", fence: "direct peer", route: "direct" },
    { status: "cancelled", fence: "account" },
    { status: "cancelled", fence: "thread" },
    { status: "cancelled", fence: "human input" },
    { status: "in_progress", fence: "steer to another run" },
    { status: "in_progress", fence: "different incarnation" },
  ] as const)(
    "reattaches the $status card after restart with route=$route, tool=$tool and fence=$fence",
    async ({ status, fence, route, tool }: { status: string; fence?: string; route?: string; tool?: string }) => {
      type Events = MattermostMonitorContext["core"]["events"];
      const agentListeners = new Set<Parameters<Events["onAgentEvent"]>[0]>();
      const transcriptListeners = new Set<Parameters<Events["onSessionTranscriptUpdate"]>[0]>();
      const events: Events = {
        onAgentEvent: (listener) => { agentListeners.add(listener); return () => { agentListeners.delete(listener); }; },
        onSessionTranscriptUpdate: (listener) => {
          transcriptListeners.add(listener);
          return () => { transcriptListeners.delete(listener); };
        },
      };
      const scope = { agentId: "main", channelId: "chan-1", threadId: "root-1", accountId: "default" };
      const target = { agentId: "main", sessionId: "incarnation",
        sessionKey: route ? "agent:main:bound-session" : "agent:main:mattermost:channel:chan-1:thread:root-1" };
      const requester = { postId: "request", senderId: "requester" };
      const source = { id: requester.postId, user_id: requester.senderId, channel_id: scope.channelId,
        root_id: scope.threadId, create_at: 1 };
      const note = status === "cancelled" ? "Task cancelled: Gateway restart." : undefined;
      const message = `#### Task progress · ${note ? "Cancelled" : "In progress"}\n\n${note ? `${note}\n\n` : ""}##### Plan\n- [ ] Verify`;
      const card = { ...source, id: "original-card", user_id: "bot", create_at: 2, message, props: {
        ...buildMattermostPostIdentityProps("task_progress", scope, requester),
        openclaw_task_progress: { version: 1, source_message: message, status, explanation: note,
          steps: [{ step: "Verify", status: "pending" }] },
      } };
      const decoy = { ...card, id: "unrelated-later-card", create_at: 3, props: { ...card.props,
        ...buildMattermostPostIdentityProps("task_progress", scope, { ...requester, postId: "another-request" }) } };
      const page = Promise.withResolvers<{ order: string[]; posts: Record<string, unknown> }>();
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method === "PUT") return { ...card, ...JSON.parse(String(init.body)) };
        if (path === "/channels/chan-1") {
          return { id: "chan-1", type: "D", name: fence === "direct peer" ? "other__requester" : "bot__requester" };
        }
        return path === "/posts/request" ? source : page.promise;
      });
      const log = vi.fn();
      const continuation = createMattermostTaskCardContinuation({ events, log });
      const monitor = { account: { accountId: "default", config: {}, streamingMode: "off" }, core: { events },
        client: { request }, botUserId: "bot", resources: { sendTypingIndicator: async () => {} },
        taskCardContinuation: continuation, logVerboseMessage: log,
      } as unknown as MattermostMonitorContext;
      const bridge = attachMattermostRestartRecoveryProgress(monitor);
      const runId = "recovery-run";
      const lifecycle = (data: Record<string, unknown>, extra = {}) => {
        for (const listener of agentListeners) listener({ ...target, runId, stream: "lifecycle",
          seq: 1, ts: 1, data, ...extra });
      };
      const transcript = (messageSeq: number, value: unknown, terminalRunId?: string, route = target) => {
        for (const listener of transcriptListeners) listener({ target: route, messageSeq, message: value, runId: terminalRunId });
      };
      try {
        const restartChannelSource = { channel: "mattermost",
          accountId: fence === "account" ? "elsewhere" : "default",
          to: route === "direct" ? `user:${requester.senderId}` : "channel:chan-1",
          threadId: fence === "thread" ? "elsewhere" : "root-1", messageId: requester.postId,
          senderId: requester.senderId };
        lifecycle({ phase: "start" }, { restartChannelSource });
        transcript(10, { role: "user", provenance: { kind: "internal_system", sourceTool: "restart" } });
        const patches = () => request.mock.calls.filter(([, init]) => init?.method === "PUT");
        if (tool === "no plan yet") {
          page.resolve({ order: [card.id], posts: { [card.id]: card } });
          await vi.waitFor(() => {
            expect(patches().map(([path]) => path)).toEqual(["/posts/original-card/patch"]);
            expect(JSON.parse(String(patches()[0]?.[1]?.body)).props.openclaw_task_progress).toMatchObject({
              status: "in_progress",
              steps: [{ step: "Verify", status: "pending" }],
            });
          });
          return;
        }
        transcript(11, { role: "custom", customType: "openclaw.nested-tool.v1", details: {
          runId: "foreign-run", toolName: "progress_card", input: { plan: [{ step: "Foreign", status: "completed" }] },
          isError: false, result: { details: { revision: 2 } },
        } });
        const notesOnly = tool === "notes echo";
        const steps = notesOnly ? [] : [{ step: "Verify", status: "completed" }];
        const plan = { phase: "update", title: "Plan updated", source: "openclaw",
          explanation: notesOnly ? "Verified release" : "1/1 complete", steps };
        const planEvent = { stream: "plan", seq: 3, restartChannelSource,
          sessionKey: undefined, sessionId: undefined, deliverySessionKey: target.sessionKey };
        if (tool === "native") {
          lifecycle(plan, { ...planEvent, runId: "unrelated-run" });
          lifecycle(plan, { ...planEvent, sessionId: "unrelated-incarnation" });
          lifecycle(plan, { ...planEvent, deliverySessionKey: "unrelated-session" });
          lifecycle(plan, planEvent);
          lifecycle({ ...plan, steps: [{ step: "Duplicate event", status: "pending" }] }, planEvent);
        } else if (tool?.startsWith("direct save")) {
          const provenance = { kind: "internal_system", sourceTool: "restart" };
          transcript(12, { role: "user", provenance, __openclaw: { steerTargetRunId: runId } });
          transcript(13, { role: "assistant", __openclaw: { runId }, content: [
            { type: "toolCall", id: "failed", name: "progress_card",
              arguments: { plan: [{ step: "Failed save", status: "completed" }] } },
            { type: "toolCall", id: "save", name: "progress_card", arguments: { plan: steps } },
          ] });
          transcript(14, { role: "toolResult", __openclaw: { runId }, toolCallId: "failed",
            toolName: "progress_card", isError: true, details: { revision: 2 } });
          transcript(15, { role: "toolResult", __openclaw: { runId }, toolCallId: "save",
            toolName: "progress_card", isError: false, details: { revision: 3 } });
          if (tool === "direct save and live echo") lifecycle(plan, planEvent);
        } else {
          transcript(12, { role: "custom", customType: "openclaw.nested-tool.v1", details: {
            runId, toolName: "progress_card", input: notesOnly ? { markdown: "**Verified release**" } : { plan: steps },
            isError: false, result: { details: { revision: 3 } },
          } });
          if (tool) lifecycle(plan, planEvent);
          if (tool === "changed plan") {
            lifecycle({ ...plan, steps: [{ step: "Verify follow-up", status: "completed" }] }, { ...planEvent, seq: 4 });
          }
        }
        transcript(16, { role: "assistant", __openclaw: { runId }, stopReason: "stop", content: [] }, runId);
        lifecycle({ phase: "end", stopReason: "stop", executionSettled: true });
        expect(patches()).toHaveLength(0);
        if (fence === "human input") transcript(17, { role: "user", content: "A new request" });
        if (fence === "steer to another run") {
          transcript(17, { role: "user", provenance: { kind: "internal_system", sourceTool: "restart" },
            __openclaw: { steerTargetRunId: "another-run" } });
        }
        if (fence === "different incarnation") {
          transcript(17, { role: "user", __openclaw: { steerTargetRunId: runId } },
            undefined, { ...target, sessionId: "new-incarnation" });
        }
        page.resolve({ order: [decoy.id, card.id], posts: { [decoy.id]: decoy, [card.id]: card } });
        if (fence) {
          await new Promise((resolve) => setImmediate(resolve));
          expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(0);
          if (fence === "account") expect(request).not.toHaveBeenCalled();
          if (fence === "thread" || fence === "direct peer") {
            expect(request.mock.calls.map(([path]) => path)).toEqual(
              fence === "thread" ? ["/posts/request"] : ["/posts/request", "/channels/chan-1"],
            );
          }
          return;
        }
        await vi.waitFor(() => {
          const patches = request.mock.calls.filter(([, init]) => init?.method === "PUT");
          const planWrites = tool === "changed plan" ? 2 : 1;
          expect(patches).toHaveLength(planWrites + 1 + Number(status === "cancelled"));
          expect(patches.every(([path]) => path === "/posts/original-card/patch")).toBe(true);
          const final = JSON.parse(String(patches.at(-1)?.[1]?.body));
          expect(final.props.openclaw_task_progress).toMatchObject({
            status: "completed",
            steps: tool === "changed plan" ? [{ step: "Verify follow-up", status: "completed" }] : steps,
          });
          if (notesOnly) expect(final.props.openclaw_task_progress.explanation).toBe("**Verified release**");
          expect(final.props.openclaw_mattermost.requester).toEqual(requester);
        });
      } finally {
        await bridge.stop();
        continuation.stop();
      }
    },
  );

  it("does not patch a child card from a route-only restart marker", async () => {
    let listener: ((event: MattermostRestartRecoveryEvent) => void) | undefined;
    const post = {
      id: "child-card", user_id: "bot", channel_id: "chan-1", root_id: "root-1", create_at: 1,
      message: "#### Task progress · In progress\n\n##### Subagents\n- [ ] Reviewer · Running",
      props: buildMattermostPostIdentityProps("subagent_progress", {
        accountId: "default", agentId: "main", channelId: "chan-1", threadId: "root-1",
      }),
    };
    const request = vi.fn(async (path: string, init?: RequestInit) =>
      init?.method === "PUT" ? { ...post, ...JSON.parse(String(init.body)) } :
        { order: [post.id], posts: { [post.id]: post } });
    const monitor = {
      account: { accountId: "default", config: {}, streamingMode: "off" },
      core: { events: { onAgentEvent: (next: typeof listener) => {
        listener = next; return () => { listener = undefined; };
      } } },
      client: { request }, botUserId: "bot", resources: { sendTypingIndicator: async () => {} },
      logVerboseMessage: vi.fn(),
    } as unknown as MattermostMonitorContext;
    const bridge = attachMattermostRestartRecoveryProgress(monitor);
    listener?.({ runId: "recover", sessionKey: "agent:main:mattermost:channel:chan-1:thread:root-1",
      mainSessionRestartRecovery: true, stream: "lifecycle", data: { phase: "start" } });
    listener?.({ runId: "recover", mainSessionRestartRecovery: true, stream: "lifecycle", data: { phase: "end" } });
    await bridge.stop();
    expect(request).not.toHaveBeenCalled();
  });

  it("parses only canonical Mattermost channel and group routes", () => {
    expect(
      parseMattermostRestartRecoverySessionKey(
        "agent:main:mattermost:channel:chan-1:thread:root-1",
      ),
    ).toEqual({
      agentId: "main",
      kind: "channel",
      channelId: "chan-1",
      threadId: "root-1",
    });
    expect(
      parseMattermostRestartRecoverySessionKey("agent:support:mattermost:group:group-1"),
    ).toEqual({
      agentId: "support",
      kind: "group",
      channelId: "group-1",
      threadId: undefined,
    });
    expect(
      parseMattermostRestartRecoverySessionKey(
        "agent:main:other:channel:chan-1:thread:root-1",
      ),
    ).toBeNull();
    expect(
      parseMattermostRestartRecoverySessionKey(
        "agent:main:mattermost:direct:user-1:thread:root-1",
      ),
    ).toBeNull();
  });

  it("ignores ordinary agent runs", () => {
    const harness = createHarness();
    harness.emit({
      runId: "normal-run",
      sessionKey: "agent:main:mattermost:channel:chan-1:thread:root-1",
      stream: "lifecycle",
      data: { phase: "start" },
    });
    harness.emit({
      runId: "normal-run",
      stream: "tool",
      data: { phase: "start", name: "read", toolCallId: "tool-1" },
    });
    expect(harness.createRunUi).not.toHaveBeenCalled();
  });

  it("reattaches tool progress to the original thread and stops at terminal", async () => {
    const harness = createHarness();
    harness.emit({
      runId: "recovery-run",
      sessionKey: "agent:main:mattermost:channel:chan-1:thread:root-1",
      mainSessionRestartRecovery: true,
      stream: "lifecycle",
      data: { phase: "start" },
    });
    harness.emit({
      runId: "recovery-run",
      mainSessionRestartRecovery: true,
      stream: "tool",
      data: { phase: "start", name: "read", toolCallId: "tool-1" },
    });
    harness.emit({
      runId: "recovery-run",
      mainSessionRestartRecovery: true,
      stream: "item",
      data: { phase: "update", kind: "tool", itemId: "tool-1", progressText: "50%" },
    });
    harness.emit({
      runId: "recovery-run",
      sessionKey: "agent:main:mattermost:channel:chan-1:thread:root-1",
      mainSessionRestartRecovery: true,
      stream: "lifecycle",
      data: { phase: "end" },
    });
    await vi.waitFor(() => expect(harness.runs.get("recovery-run")?.stop).toHaveBeenCalledOnce());

    expect(harness.createRunUi).toHaveBeenCalledWith({
      runId: "recovery-run",
      route: {
        agentId: "main",
        kind: "channel",
        channelId: "chan-1",
        threadId: "root-1",
      },
    });
    expect(harness.runs.get("recovery-run")?.event).toHaveBeenCalledTimes(3);
  });

  it("deduplicates starts and ignores late events after terminal", async () => {
    const harness = createHarness();
    const start: MattermostRestartRecoveryEvent = {
      runId: "recovery-run",
      sessionKey: "agent:main:mattermost:group:chan-1:thread:root-1",
      mainSessionRestartRecovery: true,
      stream: "lifecycle",
      data: { phase: "start" },
    };
    harness.emit(start);
    harness.emit(start);
    harness.emit({ ...start, data: { phase: "error" } });
    harness.emit({
      runId: "recovery-run",
      mainSessionRestartRecovery: true,
      stream: "tool",
      data: { phase: "start", name: "exec", toolCallId: "late" },
    });
    await vi.waitFor(() => expect(harness.runs.get("recovery-run")?.stop).toHaveBeenCalledOnce());
    expect(harness.createRunUi).toHaveBeenCalledOnce();
    expect(harness.runs.get("recovery-run")?.event).toHaveBeenCalledOnce();
    expect(harness.runs.get("recovery-run")?.event).toHaveBeenCalledWith(
      expect.objectContaining({ data: { phase: "error" } }),
    );
  });

  it("delivers the terminal lifecycle to the recovered UI before cleanup", async () => {
    const harness = createHarness();
    harness.emit({
      runId: "recovery-run",
      sessionKey: "agent:main:mattermost:channel:chan-1:thread:root-1",
      mainSessionRestartRecovery: true,
      stream: "lifecycle",
      data: { phase: "start" },
    });
    harness.emit({
      runId: "recovery-run",
      mainSessionRestartRecovery: true,
      stream: "lifecycle",
      data: { phase: "error", reason: "cancelled" },
    });

    await vi.waitFor(() => expect(harness.runs.get("recovery-run")?.stop).toHaveBeenCalledOnce());
    expect(harness.runs.get("recovery-run")?.event).toHaveBeenCalledWith(
      expect.objectContaining({ data: { phase: "error", reason: "cancelled" } }),
    );
    expect(
      harness.runs.get("recovery-run")?.event.mock.invocationCallOrder[0],
    ).toBeLessThan(harness.runs.get("recovery-run")?.stop.mock.invocationCallOrder[0] ?? Infinity);
  });

  it("tears down active recovery UIs when the monitor stops", async () => {
    const harness = createHarness();
    for (const runId of ["one", "two"]) {
      harness.emit({
        runId,
        sessionKey: `agent:main:mattermost:channel:${runId}:thread:root-${runId}`,
        mainSessionRestartRecovery: true,
        stream: "lifecycle",
        data: { phase: "start" },
      });
    }
    await harness.bridge.stop();
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
    expect(harness.runs.get("one")?.stop).toHaveBeenCalledOnce();
    expect(harness.runs.get("two")?.stop).toHaveBeenCalledOnce();
  });

  it("waits for terminal cleanup that was already retired when the monitor stops", async () => {
    const harness = createHarness();
    harness.emit({
      runId: "retiring",
      sessionKey: "agent:main:mattermost:channel:chan-1:thread:root-1",
      mainSessionRestartRecovery: true,
      stream: "lifecycle",
      data: { phase: "start" },
    });
    let releaseCleanup: (() => void) | undefined;
    harness.runs.get("retiring")?.stop.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseCleanup = resolve;
        }),
    );
    harness.emit({
      runId: "retiring",
      mainSessionRestartRecovery: true,
      stream: "lifecycle",
      data: { phase: "end" },
    });
    await vi.waitFor(() => expect(harness.runs.get("retiring")?.stop).toHaveBeenCalledOnce());

    let bridgeStopped = false;
    const stopping = harness.bridge.stop().then(() => {
      bridgeStopped = true;
    });
    await Promise.resolve();
    expect(bridgeStopped).toBe(false);
    releaseCleanup?.();
    await stopping;
    expect(bridgeStopped).toBe(true);
  });
});

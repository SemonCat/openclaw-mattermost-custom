// Account-scoped ownership of committed task continuation and verified restart attachment.
import { projectProgressCardChannelUpdate } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createActivityReader, type CardActivity } from "./task-card-activity.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import type { createMattermostTaskProgressCard, MattermostTaskProgressAgentEvent, MattermostTaskProgressPlan } from "./task-progress-card.js";
import { isMattermostTaskProgressYieldedWaiting } from "./task-progress-card.js";

type Events = MattermostMonitorContext["core"]["events"];
type AgentEvent = Parameters<Parameters<Events["onAgentEvent"]>[0]>[0] & {
  deliverySessionKey?: string;
};
type TranscriptUpdate = Parameters<Parameters<Events["onSessionTranscriptUpdate"]>[0]>[0];
type Card = ReturnType<typeof createMattermostTaskProgressCard>;
type LiveReceipt = { runId: string; toolCallId: string; name: "progress_card" | "sessions_yield" };
type PendingObservation = LiveReceipt | { runId: string; activity: CardActivity } | { update: TranscriptUpdate; execInput?: ExecInput } |
  { runId: string; plan: MattermostTaskProgressPlan };
type ExecOutcome = "completed" | "failed" | "cancelled" | "skipped";
type ExecReceipt = Promise<ExecOutcome>;
type ExecContinuationEvents = {
  getPendingExecContinuations?: (
    target: { agentId: string; sessionId: string; sessionKey: string; runId: string },
  ) => readonly ExecReceipt[];
};
type ExecContinuation = {
  observed: Set<ExecReceipt>;
  outcomes: Map<string, ExecOutcome[]>;
  pending: Map<ExecReceipt, string>;
  outcome: ExecOutcome;
  admittedWake?: boolean;
};
type ExecInput = ExecContinuation | { unclaimedOrigin: string } | "foreign";
type MattermostSource = { postId: string; senderId: string };
type InitialSteer = { senderId: string; row?: { id: string; seq: number }; confirmed?: boolean };
const OWNER_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_OWNERS = 100;
const MAX_PENDING = 32;
const PROGRESS_TOOL_ID = "openclaw:core:progress_card";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function committedRunId(update: TranscriptUpdate): string | undefined {
  const message = record(update.message);
  const metadata = record(message?.__openclaw);
  const details = record(message?.details);
  return typeof metadata?.runId === "string" ? metadata.runId
    : message?.customType === "openclaw.nested-tool.v1" && typeof details?.runId === "string"
      ? details.runId : update.runId;
}

function readPlan(value: unknown): MattermostTaskProgressPlan | undefined {
  const args = record(value);
  if (!args) return;
  if (args.plan !== undefined && (!Array.isArray(args.plan) || args.plan.length > 50)) return;
  const steps: NonNullable<MattermostTaskProgressPlan["steps"]> = [];
  for (const value of (args.plan ?? []) as unknown[]) {
    const step = record(value);
    if (typeof step?.step !== "string" ||
        !["pending", "in_progress", "completed"].includes(String(step.status))) return;
    steps.push({ step: step.step, status: step.status as typeof steps[number]["status"] });
  }
  const explanation = typeof args.explanation === "string" ? args.explanation : undefined;
  const markdown = typeof args.markdown === "string" ? args.markdown : undefined;
  if (!steps.length && !explanation?.trim() && !markdown?.trim()) return;
  // Only arguments of a successful native progress tool cross this boundary.
  return { source: "openclaw", steps, explanation, markdown };
}

function savedRevision(result: Record<string, unknown> | undefined): boolean {
  const revision = record(result?.details)?.revision;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0;
}

function planProjectionKey({ steps, explanation }: Pick<MattermostTaskProgressPlan, "steps" | "explanation">) {
  return JSON.stringify([steps ?? [], explanation]);
}

// Automatic inputs preserve observation only. A later native save authorizes projection.
function isAutomaticInput(message: Record<string, unknown>): boolean {
  const provenance = record(message.provenance);
  return provenance?.kind === "inter_session" && provenance.sourceTool === "sessions_send" &&
    typeof provenance.sourceSessionKey === "string" && Boolean(provenance.sourceSessionKey.trim()) ||
    provenance?.kind === "internal_system" &&
    (provenance.sourceTool === undefined || provenance.sourceTool === "exec");
}

function readExecOrigin(message: Record<string, unknown>): string | undefined {
  const provenance = record(message.provenance);
  if (provenance?.kind === "internal_system" && provenance.sourceTool === "exec" &&
      typeof provenance.runId === "string" && provenance.runId.trim()) return provenance.runId;
  return undefined;
}

function hasPendingExecOrigin(exec: ExecContinuation | undefined, runId: string): boolean {
  if (!exec) return false;
  for (const origin of exec.pending.values()) if (origin === runId) return true;
  return false;
}

function successfulWrappedResult(message: Record<string, unknown>, requireSave = false): boolean {
  if (message.isError !== false || !Array.isArray(message.content)) return false;
  for (const value of message.content) {
    const block = record(value);
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    try {
      const payload = record(JSON.parse(block.text));
      const tool = record(payload?.tool);
      const result = record(payload?.result);
      if (tool?.id === PROGRESS_TOOL_ID && tool.name === "progress_card" &&
          tool.source === "openclaw" && result && result.isError !== true &&
          (!requireSave || savedRevision(result))) return true;
    } catch { /* A non-JSON tool result cannot prove progress success. */ }
  }
  return false;
}

type Owner = {
  agentId: string;
  sessionId: string;
  sessionKey: string;
  card: Card;
  initialRunId?: string;
  initialMattermostSource?: MattermostSource;
  initialSteers?: Map<string, InitialSteer>;
  ready: boolean;
  active: boolean;
  seq: number;
  input?: { sourceSessionKey?: string; seq: number; requireSave?: boolean; candidateRunId?: string;
    exec?: boolean; restart?: boolean; restartOriginRunId?: string;
    earlySaves?: Set<string>;
    earlyActivity?: Array<{ runId: string; activity: CardActivity }>;
    earlyYields?: Set<string>;
    pendingSteers?: Map<string, number>; planSeq?: number; transcriptProjections?: string[] };
  exec?: ExecContinuation;
  execClosed?: boolean;
  nativeProjection: boolean;
  runId?: string;
  usedRuns: Set<string>;
  calls: Map<string, { plan: MattermostTaskProgressPlan; direct: boolean }>;
  readActivity: ReturnType<typeof createActivityReader>;
  pending: PendingObservation[];
  bufferingContinuation: boolean;
  replaying?: boolean;
  terminalRunId?: string;
  yieldedRunId?: string;
  lifecycle: Map<string, MattermostTaskProgressAgentEvent>;
  tail: Promise<void>;
  timer: ReturnType<typeof setTimeout>;
  adoptedDraft?: { retire: () => void };
  generation: number;
  finishingGeneration?: number;
  releasing?: boolean;
  trackingEnded?: boolean;
  superseded?: boolean;
  distinctTurnStarted?: boolean;
};

function waitingForInitialSteer(owner: Owner): boolean {
  if (!owner.initialSteers) return false;
  for (const candidate of owner.initialSteers.values()) if (candidate.row && !candidate.confirmed) return true;
  return false;
}

export function createMattermostTaskCardContinuation(params: {
  events: Events & ExecContinuationEvents;
  log: (message: string) => void;
}) {
  const owners = new Set<Owner>();
  const inboundSteers = new Map<string, { sessionKey: string; senderId: string }>();
  type Draft = { retire: () => void };
  const drafts = new Map<Draft, { agentId: string; sessionId: string; sessionKey: string;
    timer: ReturnType<typeof setTimeout> }>();
  const releaseDraft = (draft: Draft, drainTerminal = false) => {
    const entry = drafts.get(draft);
    if (entry) clearTimeout(entry.timer);
    drafts.delete(draft);
    for (const owner of owners) {
      if (owner.adoptedDraft !== draft) continue;
      if (owner.exec) {
        owner.adoptedDraft = undefined;
        continue;
      }
      if (drainTerminal && (owner.finishingGeneration === owner.generation ||
          owner.runId && owner.terminalRunId === owner.runId)) {
        // Draft custody and native lifecycle publication are independent. A
        // committed terminal keeps only its missing receipt, never a new run.
        owner.releasing = true;
        if (owner.finishingGeneration === owner.generation) {
          void owner.tail.then(() => retire(owner));
        }
      } else retire(owner);
    }
  };
  const retireDraft = (draft: Draft) => {
    releaseDraft(draft);
    draft.retire();
  };
  let stopped = false;
  const retire = (owner: Owner, retainForFreshRun = false) => {
    owner.active = false;
    owner.pending.length = 0;
    owner.calls.clear();
    owner.lifecycle.clear();
    owner.exec = undefined;
    if (!retainForFreshRun) {
      clearTimeout(owner.timer);
      owners.delete(owner);
    }
  };
  const endTracking = (owner: Owner) => {
    retire(owner);
    owner.trackingEnded = true;
    if (owner.ready) void owner.card.finishTracking(() => !stopped);
  };
  const createOwner = (input: Pick<Owner, "agentId" | "sessionId" | "sessionKey" | "card" |
    "initialRunId" | "initialMattermostSource" | "adoptedDraft">): Owner | undefined => {
    if (stopped) return undefined;
    if (owners.size >= MAX_OWNERS) retire(owners.values().next().value!);
    const owner: Owner = { ...input, ready: false, active: true, seq: -1, generation: 0, nativeProjection: true,
      usedRuns: new Set(input.initialRunId ? [input.initialRunId] : []), calls: new Map(),
      readActivity: createActivityReader(), pending: [], bufferingContinuation: false, lifecycle: new Map(), tail: Promise.resolve(),
      timer: setTimeout(() => retire(owner), OWNER_TTL_MS) };
    owner.timer.unref?.();
    owners.add(owner);
    return owner;
  };
  const hasHostCustody = (owner: Owner) => {
    const target = owner.adoptedDraft && drafts.get(owner.adoptedDraft);
    return target && target.sessionKey === owner.sessionKey &&
      target.sessionId === owner.sessionId && target.agentId === owner.agentId;
  };
  const resetInput = (owner: Owner, preserveLifecycle = false) => {
    owner.generation += 1;
    owner.input = undefined;
    owner.runId = undefined;
    owner.terminalRunId = undefined;
    owner.yieldedRunId = undefined;
    owner.finishingGeneration = undefined;
    owner.calls.clear();
    if (!preserveLifecycle) owner.lifecycle.clear();
    owner.pending.length = 0;
    owner.bufferingContinuation = false;
    if (owner.ready) owner.card.suspendContinuation();
  };
  const fenceInput = (owner: Owner, retainForFreshRun = false) => {
    owner.nativeProjection = false;
    owner.initialSteers?.clear();
    const hadExec = Boolean(owner.exec);
    owner.exec = undefined;
    if (hadExec) owner.execClosed = true;
    if (!hasHostCustody(owner)) { retire(owner, retainForFreshRun); return; }
    resetInput(owner);
    if (!owner.ready || hadExec) owner.card.suspendContinuation(hadExec);
  };
  const fenceHumanInput = (owner: Owner) => {
    if (!owner.exec && !owner.ready && owner.initialRunId) observeExec(owner, owner.initialRunId);
    if (!owner.exec) { fenceInput(owner, true); return; }
    // A separate human turn cannot claim this card. Its pending, exact exec
    // origins and any already admitted exec wake still own their work.
    owner.nativeProjection = false;
    owner.initialSteers?.clear();
    if ((owner.input || owner.bufferingContinuation) && !(owner.input?.exec && owner.runId)) resetInput(owner);
  };
  const queue = (owner: Owner, operation: (isCurrent: () => boolean) => Promise<void>) => {
    const generation = owner.generation;
    const isCurrent = () => owner.active && owner.generation === generation;
    owner.tail = owner.tail.then(async () => {
      if (isCurrent()) await operation(isCurrent);
    }).catch((error: unknown) => {
      params.log(`mattermost task continuation failed: ${String(error)}`);
      retire(owner);
    });
  };
  const queuePlan = (owner: Owner, runId: string, plan: MattermostTaskProgressPlan) => {
    queue(owner, async (isCurrent) => {
      await owner.card.updateContinuationPlan(runId, plan, isCurrent);
    });
  };
  const consumeNativePlan = (owner: Owner, runId: string, plan: MattermostTaskProgressPlan) => {
    const projections = owner.input?.transcriptProjections;
    const matching = projections?.indexOf(planProjectionKey(plan)) ?? -1;
    if (projections && matching >= 0) {
      projections.splice(matching, 1);
      return;
    }
    queuePlan(owner, runId, plan);
  };
  const bufferObservation = (owner: Owner, observation: PendingObservation) => {
    if (owner.pending.length >= MAX_PENDING) retire(owner);
    else owner.pending.push(observation);
  };
  const finishExec = (owner: Owner, exec: ExecContinuation) => {
    if (!owner.ready || waitingForInitialSteer(owner) || exec.pending.size > 0) return;
    owner.tail = owner.tail.then(async () => {
      const isCurrent = () => owner.active && owner.exec === exec &&
        !waitingForInitialSteer(owner) && exec.pending.size === 0;
      if (!isCurrent()) return;
      if (owner.input?.exec && owner.runId) {
        // The exec receipt settles after its wake. Capture any new execs that
        // wake launched even when it emitted no terminal assistant row.
        observeExec(owner, owner.runId);
        if (exec.pending.size) return;
      }
      const yielded = owner.runId !== undefined && owner.yieldedRunId === owner.runId;
      const trackingReplaced = owner.superseded || (owner.distinctTurnStarted && !hasHostCustody(owner));
      const unsuccessful = exec.outcome === "failed" || exec.outcome === "cancelled";
      if (trackingReplaced && !unsuccessful && (yielded || !exec.admittedWake)) {
        owner.card.suspendContinuation(true);
        await owner.card.finishTracking(isCurrent);
      } else if (yielded && !(trackingReplaced && unsuccessful)) {
        return;
      } else if (!trackingReplaced && !owner.nativeProjection && !exec.admittedWake) {
        owner.exec = undefined;
        owner.execClosed = true;
        owner.card.suspendContinuation(true);
        if (!hasHostCustody(owner)) retire(owner, true);
        return;
      } else {
        await owner.card.finish({
          outcome: exec.outcome === "skipped" ? undefined : exec.outcome,
          execContinuationPending: false,
          isCurrent,
        });
      }
      if (!isCurrent()) return;
      owner.exec = undefined;
      owner.execClosed = true;
      if (!owner.card.canContinue()) retire(owner);
    }).catch((error: unknown) => {
      params.log(`mattermost task continuation failed: ${String(error)}`);
      retire(owner);
    });
  };
  const observeExec = (owner: Owner, runId: string) => {
    if (!owner.active || owner.execClosed || !params.events.getPendingExecContinuations ||
        !owner.nativeProjection && !owner.input?.exec && !(owner.exec && runId === owner.initialRunId)) return;
    try {
      const { agentId, sessionId, sessionKey } = owner;
      const receipts = params.events.getPendingExecContinuations({ agentId, sessionId, sessionKey, runId });
      if (!receipts.length) return;
      const exec = owner.exec ??= { observed: new Set(), pending: new Map(), outcomes: new Map(), outcome: "skipped" };
      const settle = (receipt: ExecReceipt, outcome: ExecOutcome) => {
        if (!owner.active || owner.exec !== exec) return;
        exec.pending.delete(receipt);
        const outcomes = exec.outcomes.get(runId) ?? [];
        outcomes.push(outcome);
        exec.outcomes.set(runId, outcomes);
        if (!hasPendingExecOrigin(exec, runId)) {
          owner.tail = owner.tail.then(() => {
            if (owner.active && owner.exec === exec) owner.card.settleProcesses(runId, outcomes);
          });
        }
        if (outcome === "cancelled" || exec.outcome !== "cancelled" &&
            (outcome === "failed" || exec.outcome === "skipped")) exec.outcome = outcome;
        finishExec(owner, exec);
      };
      for (const receipt of receipts) {
        if (exec.observed.has(receipt)) continue;
        exec.observed.add(receipt);
        exec.pending.set(receipt, runId);
        void receipt.then(outcome => settle(receipt, outcome), () => settle(receipt, "failed"));
      }
    } catch (error: unknown) {
      params.log(`mattermost exec continuation unavailable: ${String(error)}`);
    }
  };
  const finishCommitted = (owner: Owner) => {
    if (owner.replaying) return;
    const runId = owner.runId;
    const event = runId ? owner.lifecycle.get(runId) : undefined;
    if (!runId || !event) return;
    const receipt = record(event.data.terminalReceipt);
    const hostContinuation = owner.input?.exec || owner.input?.restart;
    const successfulTools = hostContinuation && event.data.executionSettled === true &&
      receipt?.runId === runId && receipt.sessionId === owner.sessionId &&
      Array.isArray(receipt.successfulToolNames) ? receipt.successfulToolNames : [];
    const paused = isMattermostTaskProgressYieldedWaiting(event.data) &&
      (owner.yieldedRunId === runId || successfulTools.includes("sessions_yield"));
    const replyDisposition = record(event.data.terminalReply)?.disposition;
    const finalMessageDelivered = event.data.phase === "end" && event.data.stopReason === "toolUse" &&
      (replyDisposition === "empty" ||
        replyDisposition === "visible" && receipt?.terminalDisposition === "visible") &&
      receipt?.sourceReplyDelivered === true && successfulTools.includes("message") && !failedLifecycle(event);
    if (owner.terminalRunId !== runId && !paused && !finalMessageDelivered) return;
    if (paused) owner.yieldedRunId = runId;
    owner.terminalRunId = undefined;
    owner.lifecycle.delete(runId);
    const exec = owner.input?.exec === true;
    if (hostContinuation && !failedLifecycle(event)) observeExec(owner, runId);
    owner.finishingGeneration = owner.generation;
    queue(owner, async (isCurrent) => {
      owner.card.noteAgentEvent(event);
      if (!exec || !failedLifecycle(event)) {
        await owner.card.finish({
          outcome: event.data.phase === "error" ? "failed" : "completed",
          execContinuationPending: owner.exec ? true : undefined,
          isCurrent,
        });
      }
      if (!isCurrent()) return;
      owner.finishingGeneration = undefined;
      if (owner.runId === runId) {
        owner.input = undefined;
        owner.terminalRunId = undefined;
      }
      if (owner.releasing || !owner.card.canContinue()) retire(owner);
      else if (owner.exec) finishExec(owner, owner.exec);
    });
  };
  const failedLifecycle = (event: MattermostTaskProgressAgentEvent) =>
    event.data.phase === "error" || event.data.aborted === true ||
    event.data.status === "cancelled" || event.data.status === "timed_out" ||
    event.data.status === "timeout" || event.data.stopReason === "timeout" ||
    event.data.timeoutPhase != null || event.data.error != null;
  const finishFailure = (owner: Owner, event: MattermostTaskProgressAgentEvent) => {
    if (owner.input?.exec) {
      queue(owner, async () => { owner.card.noteAgentEvent(event); });
      return;
    }
    owner.finishingGeneration = owner.generation;
    queue(owner, async (isCurrent) => {
      owner.card.noteAgentEvent(event);
      await owner.card.finish({ outcome: "failed", isCurrent });
      if (isCurrent()) retire(owner);
    });
  };
  const consumeActivity = (owner: Owner, runId: string, activity: CardActivity) => {
    if (!owner.input) return;
    if (owner.runId === runId) {
      queue(owner, () => owner.card.noteActivity(runId, activity));
    } else if (!owner.runId) {
      const early = owner.input.earlyActivity ??= [];
      if (early.length < MAX_PENDING) early.push({ runId, activity });
    }
  };
  const noteYield = (owner: Owner, runId: string) => {
    owner.yieldedRunId = runId;
    // Capture sibling origins before another wake can replace this input.
    if (owner.input?.exec || owner.input?.restart) observeExec(owner, runId);
  };
  const admitRun = (owner: Owner, runId: string) => {
    if (!owner.input || owner.runId || owner.usedRuns.has(runId)) return false;
    if (owner.usedRuns.size >= MAX_PENDING) { retire(owner); return false; }
    owner.runId = runId;
    owner.usedRuns.add(runId);
    if (owner.input.exec && owner.exec) owner.exec.admittedWake = true;
    queue(owner, async (isCurrent) => {
      if (!await owner.card.beginContinuation(runId, isCurrent) && isCurrent()) retire(owner);
    });
    const receipt = owner.lifecycle.get(runId);
    // Only the admitted run can claim live observations for this input.
    for (const early of owner.input.earlyActivity ?? []) {
      if (early.runId === runId) consumeActivity(owner, runId, early.activity);
    }
    delete owner.input.earlyActivity;
    if (owner.input.earlyYields?.has(runId)) noteYield(owner, runId);
    delete owner.input.earlyYields;
    if (receipt && owner.input.exec && !failedLifecycle(receipt)) observeExec(owner, runId);
    if (receipt && failedLifecycle(receipt)) {
      finishFailure(owner, receipt);
      return false;
    }
    return true;
  };
  const consumeReceipt = (owner: Owner, receipt: LiveReceipt) => {
    const { runId, toolCallId, name } = receipt;
    if (!owner.input || owner.runId && owner.runId !== runId) return;
    if (owner.input.candidateRunId && owner.input.candidateRunId !== runId) return;
    if (name === "progress_card" && !owner.calls.has(toolCallId)) {
      // Live completion can precede the committed assistant broadcast. Only a
      // matching direct call in this wake can consume the saved revision.
      const early = owner.input.earlySaves ??= new Set<string>();
      if (early.size < MAX_PENDING) early.add(JSON.stringify([runId, toolCallId]));
      return;
    }
    if (name === "sessions_yield" && !owner.runId) {
      const early = owner.input.earlyYields ??= new Set();
      if (early.size < MAX_PENDING) early.add(runId);
      return;
    }
    if (name === "sessions_yield") {
      noteYield(owner, runId);
    } else {
      const pending = owner.calls.get(toolCallId);
      if (!pending?.direct) return;
      if (!owner.runId && (owner.input.candidateRunId !== runId || !admitRun(owner, runId))) return;
      owner.calls.delete(toolCallId);
      queuePlan(owner, runId, pending.plan);
    }
    finishCommitted(owner);
  };
  const consume = (owner: Owner, update: TranscriptUpdate, execInput?: ExecInput) => {
    const message = record(update.message);
    if (!message) return;
    // A missing sequence cannot establish that a row follows the correlated input.
    if (typeof update.messageSeq !== "number") {
      if (message.role === "user") fenceInput(owner);
      return;
    }
    if (update.messageSeq <= owner.seq) return;
    const rowRunId = committedRunId(update);
    const terminalAssistant = message.role === "assistant" && rowRunId && update.runId === rowRunId;
    // The host can retract the empty abort emitted during yield and reuse its sequence.
    const provisionalAbort = terminalAssistant && message.stopReason === "aborted" &&
      (message.errorMessage === "Agent run aborted" ||
        message.errorMessage == null && (owner.yieldedRunId === rowRunId || !owner.input)) &&
      Array.isArray(message.content) && message.content.every((value) => {
        const block = record(value);
        return block?.type === "text" && block.text === "";
      });
    if (!provisionalAbort) owner.seq = update.messageSeq;
    if (message.role === "user") {
      const provenance = record(message.provenance);
      // Replay can discover a successor receipt while processing an earlier
      // buffered wake. An origin already owned by another card stays foreign.
      const exec = execInput !== undefined && (execInput === owner.exec ||
        (typeof execInput === "object" && "unclaimedOrigin" in execInput &&
          hasPendingExecOrigin(owner.exec, execInput.unclaimedOrigin)));
      if (!exec && (execInput !== undefined || owner.exec && isAutomaticInput(message))) {
        // An intervening input ends an unbound wake window. A run that already
        // proved its place in this chain keeps its committed writes.
        if (owner.input && !(owner.input.exec && owner.runId)) resetInput(owner);
        return;
      }
      if (exec || owner.nativeProjection && isAutomaticInput(message)) {
        // A native receipt may precede buffered committed rows. It grants no
        // writes until this input's successor proves a successful native save.
        const closedExecInput = owner.execClosed && provenance?.sourceTool === "exec";
        resetInput(owner, !owner.exec || exec);
        if (exec || (!owner.exec && !closedExecInput)) {
          owner.input = { seq: update.messageSeq, requireSave: true, exec };
        }
        return;
      }
      if (!provenance || provenance.kind === "external_user") {
        fenceHumanInput(owner);
        return;
      }
      if (provenance?.kind !== "inter_session" || provenance.sourceChannel !== "internal" ||
          provenance.sourceTool !== "subagent_settle" ||
          typeof provenance.sourceSessionKey !== "string" || !provenance.sourceSessionKey.trim()) {
        fenceInput(owner);
        return;
      }
      if (!owner.card.hasWorkSession(provenance.sourceSessionKey)) {
        if (owner.exec?.pending.size) {
          if (owner.finishingGeneration === owner.generation) owner.input = undefined;
          else resetInput(owner);
        } else fenceInput(owner);
        return;
      }
      owner.input = { sourceSessionKey: provenance.sourceSessionKey, seq: update.messageSeq };
      owner.runId = undefined;
      owner.terminalRunId = undefined;
      owner.yieldedRunId = undefined;
      owner.calls.clear();
      return;
    }
    if (!owner.input || update.messageSeq <= owner.input.seq ||
        !["assistant", "toolResult", "custom"].includes(String(message.role))) return;
    const details = record(message.details);
    if (!rowRunId || rowRunId === owner.initialRunId) return;
    if (owner.runId && rowRunId !== owner.runId ||
        owner.usedRuns.has(rowRunId) && rowRunId !== owner.runId) return;
    if (owner.input.requireSave) {
      owner.input.candidateRunId ??= rowRunId;
      if (rowRunId !== owner.input.candidateRunId) return;
    }
    let plan: MattermostTaskProgressPlan | undefined;
    if (message.role === "custom" && message.customType === "openclaw.nested-tool.v1" &&
        details?.toolName === "progress_card" && details.isError === false &&
        record(details.result) && record(details.result)?.isError !== true &&
        (!owner.input.requireSave || savedRevision(record(details.result)))) {
      plan = readPlan(details.input);
    } else if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const value of message.content) {
        const block = record(value);
        if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
        const direct = block.name === "progress_card";
        if (!direct && block.name !== "tool_call" && block.name !== "dispatch_action") continue;
        const args = record(block.arguments);
        const pendingPlan = readPlan(direct ? args : args?.id === PROGRESS_TOOL_ID ? args.args : undefined);
        if (pendingPlan && owner.calls.size < MAX_PENDING) {
          if (direct && owner.input.earlySaves?.delete(JSON.stringify([rowRunId, block.id]))) {
            plan = pendingPlan;
          } else owner.calls.set(block.id, { plan: pendingPlan, direct });
        }
      }
    } else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const pending = owner.calls.get(message.toolCallId);
      owner.calls.delete(message.toolCallId);
      if (pending?.direct) {
        if (message.toolName === "progress_card" && message.isError === false && savedRevision(message)) {
          plan = pending.plan;
        }
      } else if (pending && (message.toolName === "tool_call" || message.toolName === "dispatch_action") &&
          successfulWrappedResult(message, owner.input.requireSave)) {
        plan = pending.plan;
      }
    }
    if (!owner.runId) {
      if (owner.input.requireSave && !plan && !owner.input.exec) return;
      if (!admitRun(owner, rowRunId)) return;
    }
    if (rowRunId !== owner.runId) return;
    if (plan) {
      if (owner.input.restart) {
        const projection = projectProgressCardChannelUpdate({ plan: plan.steps, markdown: plan.markdown });
        if (projection) {
          const projections = owner.input.transcriptProjections ??= [];
          if (projections.length >= MAX_PENDING) projections.shift();
          projections.push(planProjectionKey(projection));
        }
      }
      queuePlan(owner, rowRunId, plan);
    }
    if (message.role === "toolResult" && message.toolName === "sessions_yield" &&
        message.isError === false && details?.status === "yielded") {
      noteYield(owner, rowRunId);
    }
    // Public top-level runId is emitted only for a committed terminal assistant.
    if (terminalAssistant) {
      const cancelled = message.stopReason === "aborted" && !provisionalAbort;
      const failed = message.stopReason === "error";
      const receipt = owner.lifecycle.get(rowRunId);
      if ((failed || cancelled) && (!receipt || !failedLifecycle(receipt))) {
        owner.lifecycle.set(rowRunId, { runId: rowRunId, stream: "lifecycle",
          data: { phase: failed ? "error" : "end", aborted: cancelled } });
      }
      if (!provisionalAbort || owner.yieldedRunId === rowRunId) owner.terminalRunId = rowRunId;
    }
    finishCommitted(owner);
  };
  const drainObservations = (owner: Owner) => {
    owner.replaying = true;
    for (const observation of owner.pending.splice(0)) {
      if (!owner.active) break;
      if ("plan" in observation) consumeNativePlan(owner, observation.runId, observation.plan);
      else if ("activity" in observation) consumeActivity(owner, observation.runId, observation.activity);
      else if ("toolCallId" in observation) consumeReceipt(owner, observation);
      else consume(owner, observation.update, observation.execInput);
    }
    owner.replaying = false;
    if (owner.active && !owner.input?.restart) finishCommitted(owner);
  };
  const drainInitialObservations = (owner: Owner) => {
    if (!owner.ready || waitingForInitialSteer(owner)) return;
    drainObservations(owner);
    if (owner.exec) finishExec(owner, owner.exec);
  };
  const drainRestartObservations = (owner: Owner) => {
    const runId = owner.runId;
    if (!owner.ready || !runId || owner.input?.pendingSteers?.size) return;
    drainObservations(owner);
    if (!owner.active || owner.finishingGeneration === owner.generation) return;
    const event = owner.lifecycle.get(runId);
    if (event && failedLifecycle(event)) finishFailure(owner, event);
    else finishCommitted(owner);
  };
  const consumeTranscript = (owner: Owner, update: TranscriptUpdate, execInput?: ExecInput) => {
    const message = record(update.message);
    const restart = owner.input;
    if (restart?.restart) {
      if (message?.role === "user") {
        const { messageId, messageSeq } = update;
        const metadata = record(message.__openclaw);
        const steerTargetRunId = metadata?.steerTargetRunId;
        const provenance = record(message.provenance);
        const transport = record(metadata?.transport);
        const mattermostUser = transport?.channel === "mattermost" &&
          typeof metadata?.senderId === "string";
        const restartProvenance = provenance?.kind === "internal_system" && provenance.sourceTool === "restart";
        if (typeof messageSeq !== "number") {
          fenceInput(owner);
          return;
        }
        if (typeof steerTargetRunId === "string" && steerTargetRunId === restart.candidateRunId) {
          if (messageId && restart.pendingSteers?.get(messageId) === messageSeq) {
            restart.pendingSteers.delete(messageId);
            drainRestartObservations(owner);
          }
          return;
        }
        if (steerTargetRunId === undefined && restartProvenance) {
          const origin = typeof provenance.runId === "string" ? provenance.runId : undefined;
          if (!mattermostUser && (restart.seq === -1 || messageSeq === restart.seq)) {
            restart.seq = messageSeq;
            restart.restartOriginRunId = origin;
            return;
          }
          if (mattermostUser && messageId && origin &&
              (!restart.restartOriginRunId || origin === restart.restartOriginRunId)) {
            // Codex commits the inbound row before submitting it, then Core
            // republishes the same row with the accepted target run after steering.
            const pending = restart.pendingSteers ??= new Map();
            if (pending.get(messageId) === messageSeq) return;
            if (!pending.has(messageId) && pending.size < MAX_PENDING) {
              pending.set(messageId, messageSeq);
              return;
            }
          }
        }
        fenceInput(owner);
        return;
      }
      if (!message || committedRunId(update) !== restart.candidateRunId) return;
      if (!owner.ready || restart.pendingSteers?.size) {
        bufferObservation(owner, { update, execInput });
        return;
      }
    }
    if (message?.role === "user" && !restart?.restart) {
      const metadata = record(message.__openclaw);
      const transport = record(metadata?.transport);
      const postId = transport?.channel === "mattermost" && typeof transport.messageId === "string"
        ? transport.messageId : undefined;
      if (postId && postId === owner.initialMattermostSource?.postId &&
          metadata?.senderId === owner.initialMattermostSource.senderId) return;
      let steer = postId ? owner.initialSteers?.get(postId) : undefined;
      const inbound = postId ? inboundSteers.get(postId) : undefined;
      if (!steer && postId && owner.initialRunId && owner.nativeProjection && !owner.ready &&
          inbound?.sessionKey === owner.sessionKey && inbound.senderId === metadata?.senderId &&
          (owner.initialSteers?.size ?? 0) < MAX_PENDING) {
        // The inbound post can arrive before the original run publishes its
        // first plan and registers an owner. The post alone grants no writes.
        const steers = owner.initialSteers ??= new Map();
        steer = { senderId: inbound.senderId };
        steers.set(postId, steer);
      }
      const matchesCandidate = steer && metadata?.senderId === steer.senderId;
      const { messageId, messageSeq } = update;
      const confirmedRun = metadata?.steerTargetRunId;
      if (steer?.confirmed && matchesCandidate && steer.row &&
          steer.row.id === messageId && steer.row.seq === messageSeq) return;
      if (typeof messageSeq === "number" && typeof confirmedRun === "string" &&
          (confirmedRun === owner.initialRunId && (!owner.ready || matchesCandidate) ||
            owner.input && confirmedRun === owner.runId) &&
          (!steer?.row || matchesCandidate && steer.row.id === messageId && steer.row.seq === messageSeq)) {
        if (postId && steer && matchesCandidate) {
          steer.confirmed = true;
          if (messageId) steer.row = { id: messageId, seq: messageSeq };
          inboundSteers.delete(postId);
        }
        drainInitialObservations(owner);
        return;
      }
      if (steer && matchesCandidate && !owner.ready && confirmedRun === undefined &&
          messageId && typeof messageSeq === "number" &&
          (!steer.row || steer.row.id === messageId && steer.row.seq === messageSeq)) {
        // A Mattermost input can be committed before Core accepts its steer.
        // Wait for the matching annotation or a distinct prepared run.
        steer.row = { id: messageId, seq: messageSeq };
        return;
      }
    }
    if (owner.releasing) {
      const provenance = record(message?.provenance);
      if (message?.role === "user" && (provenance?.kind !== "inter_session" ||
          provenance.sourceChannel !== "internal" || provenance.sourceTool !== "subagent_settle" ||
          typeof provenance.sourceSessionKey !== "string" ||
          !owner.card.hasWorkSession(provenance.sourceSessionKey))) retire(owner);
      return;
    }
    if (!owner.ready || waitingForInitialSteer(owner)) {
      if (message?.role === "user") {
        const provenance = record(message.provenance);
        const exec = execInput !== undefined && execInput === owner.exec;
        if (!exec && (execInput !== undefined || owner.exec && isAutomaticInput(message))) {
          if (owner.bufferingContinuation) bufferObservation(owner, { update, execInput });
          return;
        }
        if (exec || owner.nativeProjection && isAutomaticInput(message)) {
          // The original callback remains the writer until finishInitial. Runtime
          // notices must not erase retention or consume its tool-heavy transcript.
          if (!exec && provenance?.kind === "internal_system" && !owner.bufferingContinuation) return;
        } else if (!provenance || provenance.kind === "external_user") {
          fenceHumanInput(owner);
          return;
        } else if (provenance?.kind !== "inter_session" || provenance.sourceTool !== "subagent_settle" ||
            provenance.sourceChannel !== "internal" ||
            typeof provenance.sourceSessionKey !== "string") { fenceInput(owner); return; }
        // Hidden children are discovered by finishPresentation before finishInitial.
        // Retain native candidates now; consume revalidates child ownership once
        // discovery completes, before any continuation can edit the card.
        owner.bufferingContinuation = true;
      } else {
        // Normal tool-heavy initial runs do not consume the continuation buffer.
        // Only committed successor rows after a proven child input may enter it.
        const runId = committedRunId(update);
        if (!owner.bufferingContinuation || !runId || runId === owner.initialRunId) return;
      }
      bufferObservation(owner, { update, execInput });
      return;
    }
    consume(owner, update, execInput);
  };
  const unsubscribeTranscript = params.events.onSessionTranscriptUpdate((update) => {
    // Transport custody is tied to the session incarnation, across human steers.
    const matchesTarget = (target: { agentId: string; sessionId: string }) =>
      target.agentId === update.target.agentId && target.sessionId === update.target.sessionId;
    for (const [draft, target] of drafts) {
      if (update.target.sessionKey === target.sessionKey && !matchesTarget(target)) retireDraft(draft);
    }
    const candidates = [...owners].filter(owner => owner.sessionKey === update.target.sessionKey);
    const message = record(update.message);
    const execOrigin = message?.role === "user" ? readExecOrigin(message) : undefined;
    const execOwner = execOrigin && candidates.find(owner => {
      if (!owner.active || !matchesTarget(owner)) return false;
      if (execOrigin === owner.initialRunId) observeExec(owner, execOrigin);
      return hasPendingExecOrigin(owner.exec, execOrigin);
    });
    for (const owner of candidates) {
      if (!owner.active) continue;
      if (!matchesTarget(owner)) retire(owner);
      else {
        let execInput: ExecInput | undefined;
        if (execOwner) execInput = execOwner === owner ? owner.exec : "foreign";
        else if (execOrigin) execInput = { unclaimedOrigin: execOrigin };
        consumeTranscript(owner, update, execInput);
      }
    }
  });
  const unsubscribeAgent = params.events.onAgentEvent((event: AgentEvent) => {
    // Lifecycle events can finalize only a run already proven by committed rows.
    for (const owner of owners) {
      if (!owner.active) continue;
      const sameParent = event.sessionKey === owner.sessionKey &&
        (!event.sessionId || event.sessionId === owner.sessionId) &&
        (!event.agentId || event.agentId === owner.agentId);
      if (owner.releasing) {
        if (owner.runId && owner.terminalRunId === owner.runId && event.runId === owner.runId &&
            sameParent && event.stream === "lifecycle" &&
            (event.data.phase === "end" || event.data.phase === "error")) {
          owner.lifecycle.set(event.runId, event);
          finishCommitted(owner);
        }
        continue;
      }
      if (owner.ready && event.sessionKey && owner.card.hasWorkSession(event.sessionKey)) {
        owner.card.noteAgentEvent(event);
      }
      const restart = owner.input;
      if (event.stream === "tool" && (event.sessionKey ?? event.deliverySessionKey) === owner.sessionKey &&
          event.agentId === owner.agentId && (!event.sessionId || event.sessionId === owner.sessionId)) {
        const buffering = !owner.ready || waitingForInitialSteer(owner) || restart?.pendingSteers?.size;
        const canBuffer = owner.bufferingContinuation || restart?.candidateRunId === event.runId;
        const canObserve = owner.input && (!owner.runId || owner.runId === event.runId);
        if (event.runId !== owner.initialRunId && (buffering ? canBuffer : canObserve)) {
          const activity = owner.readActivity(event);
          if (activity) {
            if (buffering) bufferObservation(owner, { runId: event.runId, activity });
            else consumeActivity(owner, event.runId, activity);
          }
        }
        const { name, phase, toolCallId, isError } = event.data;
        const result = record(event.data.result);
        if (phase !== "result" || typeof toolCallId !== "string" || !toolCallId || isError !== false ||
            result?.isError === true || !(name === "progress_card" && savedRevision(result) ||
              name === "sessions_yield" && record(result?.details)?.status === "yielded")) continue;
        if (event.runId === owner.initialRunId) {
          if (!owner.ready && name === "sessions_yield") observeExec(owner, event.runId);
          continue;
        }
        const receipt = { runId: event.runId, name, toolCallId } satisfies LiveReceipt;
        if (buffering) {
          if (canBuffer) bufferObservation(owner, receipt);
        } else consumeReceipt(owner, receipt);
        continue;
      }
      if (restart?.restart && (event.sessionKey ?? event.deliverySessionKey) === owner.sessionKey &&
          (event.sessionId === undefined || event.sessionId === owner.sessionId) &&
          event.agentId === owner.agentId && event.runId === restart.candidateRunId &&
          event.stream === "plan" && event.data.phase === "update" && event.data.source === "openclaw" &&
          event.seq > (restart.planSeq ?? 0)) {
        const plan = readPlan({ plan: event.data.steps, explanation: event.data.explanation });
        if (plan) {
          restart.planSeq = event.seq;
          if (!owner.ready || restart.pendingSteers?.size) {
            bufferObservation(owner, { runId: event.runId, plan });
          } else {
            consumeNativePlan(owner, event.runId, plan);
          }
        }
        continue;
      }
      if (!owner.ready && sameParent && event.runId === owner.initialRunId &&
          event.stream === "lifecycle" && event.data.phase === "end") {
        observeExec(owner, owner.initialRunId);
      }
      if (!sameParent || event.stream !== "lifecycle" ||
          !event.runId || event.runId === owner.initialRunId ||
          (event.data.phase !== "end" && event.data.phase !== "error")) continue;
      if (owner.input?.restart && (event.runId !== owner.input.candidateRunId ||
          event.sessionId !== owner.sessionId || event.agentId !== owner.agentId ||
          event.data.executionSettled !== true)) continue;
      // A native end may precede its first transcript broadcast. Receipts alone
      // grant no authority: exact-session input and committed run rows still gate writes.
      const yieldedFailure = event.runId === owner.runId &&
        owner.yieldedRunId === event.runId && failedLifecycle(event);
      if (!owner.input && !owner.bufferingContinuation && !yieldedFailure) continue;
      if (owner.usedRuns.has(event.runId) && event.runId !== owner.runId) continue;
      if (!owner.lifecycle.has(event.runId) && owner.lifecycle.size >= MAX_PENDING) {
        retire(owner);
        continue;
      }
      owner.lifecycle.set(event.runId, event);
      if (!owner.ready || restart?.pendingSteers?.size ||
          event.runId !== owner.runId || !owner.input && !yieldedFailure) continue;
      if (!failedLifecycle(event)) {
        if (owner.input?.exec) observeExec(owner, event.runId);
        finishCommitted(owner);
        continue;
      }
      finishFailure(owner, event);
    }
  });
  return {
    retireSession: (sessionKey: string, source?: MattermostSource) => {
      const inbound = source && { sessionKey, senderId: source.senderId };
      if (source && inbound && !stopped) {
        if (inboundSteers.size >= MAX_OWNERS) inboundSteers.delete(inboundSteers.keys().next().value!);
        inboundSteers.set(source.postId, inbound);
      }
      const candidates = [...owners].filter(owner => owner.sessionKey === sessionKey);
      for (const owner of candidates) {
        if (!owner.active || owner.input?.restart) continue;
        if (!owner.ready && source && owner.initialRunId) continue;
        if (owner.exec) {
          fenceHumanInput(owner);
        } else {
          fenceInput(owner, true);
        }
      }
      return (nextRunId: string) => {
        if (source && inboundSteers.get(source.postId) === inbound) inboundSteers.delete(source.postId);
        for (const owner of owners) {
          if (owner.sessionKey !== sessionKey ||
              (!candidates.includes(owner) && !(source && owner.initialSteers?.has(source.postId)))) continue;
          if (owner.input?.restart && owner.input.candidateRunId === nextRunId) continue;
          if (owner.active && (!owner.ready && owner.initialRunId === nextRunId ||
              owner.input && owner.runId === nextRunId)) continue;
          if (owner.active && !owner.input?.restart) {
            fenceHumanInput(owner);
            if (owner.exec) {
              owner.distinctTurnStarted = true;
              if (owner.usedRuns.size < MAX_PENDING) owner.usedRuns.add(nextRunId);
              finishExec(owner, owner.exec);
              continue;
            }
            if (owner.active && hasHostCustody(owner)) continue;
          }
          endTracking(owner);
        }
      };
    },
    register: (input: { agentId: string; sessionId: string; sessionKey: string;
      initialRunId: string; card: Card; adoptedDraft?: Draft;
      initialMattermostSource?: MattermostSource }) => {
      for (const previous of owners) {
        if (previous.sessionKey !== input.sessionKey) continue;
        const sameIncarnation = previous.sessionId === input.sessionId && previous.agentId === input.agentId;
        if (!sameIncarnation) {
          retire(previous);
        } else if (!previous.superseded) {
          if (previous.card === input.card || previous.initialRunId === input.initialRunId) {
            retire(previous);
            continue;
          }
          if (previous.active && !previous.input?.restart) fenceHumanInput(previous);
          if (previous.active && previous.exec) {
            previous.superseded = true;
            finishExec(previous, previous.exec);
          } else {
            endTracking(previous);
          }
        }
      }
      const owner = createOwner(input);
      if (!owner) return undefined;
      return {
        prepareInitialFinish: () => {
          observeExec(owner, input.initialRunId);
          return owner.exec ? true : undefined;
        },
        adoptDraft: (draft: Draft): boolean => {
          const target = drafts.get(draft);
          if (!owner.active || !target || target.agentId !== owner.agentId ||
              target.sessionId !== owner.sessionId || target.sessionKey !== owner.sessionKey) return false;
          // Attaching host custody must not discard a native continuation
          // already observed while the original presentation was still active.
          owner.adoptedDraft = draft;
          return true;
        },
        finishInitial: () => {
          owner.ready = true;
          if (owner.trackingEnded) void owner.card.finishTracking(() => !stopped);
          if (!owner.active) return;
          if (!owner.card.canContinue()) { retire(owner); return; }
          drainInitialObservations(owner);
        },
      };
    },
    recover: (input: Pick<Owner, "agentId" | "sessionId" | "sessionKey" | "card"> & {
      runId: string;
      load: () => Promise<Parameters<Card["adoptRestartTask"]>[0] | undefined>;
    }) => {
      if ([...owners].some(owner => owner.sessionKey === input.sessionKey && !owner.superseded)) return;
      const { runId, load, ...target } = input;
      const owner = createOwner(target);
      if (!owner) return;
      owner.input = { seq: -1, requireSave: true, candidateRunId: runId, restart: true };
      void load().then((task) => {
        if (!owner.active) return;
        if (!task) { retire(owner); return; }
        owner.card.noteRunStart(runId);
        owner.runId = runId;
        owner.usedRuns.add(runId);
        owner.ready = true;
        queue(owner, async (isCurrent) => { await owner.card.adoptRestartTask(task, isCurrent); });
        drainRestartObservations(owner);
      }).catch((error: unknown) => {
        params.log(`mattermost restart task attachment failed: ${String(error)}`);
        retire(owner);
      });
    },
    retainProgressDraft: (input: { agentId: string; sessionId: string; sessionKey: string; draft: Draft }) => {
      if (stopped) { input.draft.retire(); return () => {}; }
      if (drafts.size >= MAX_OWNERS) retireDraft(drafts.keys().next().value!);
      const timer = setTimeout(() => retireDraft(input.draft), OWNER_TTL_MS);
      timer.unref?.();
      drafts.set(input.draft, { ...input, timer });
      return () => releaseDraft(input.draft, true);
    },
    stop: () => {
      stopped = true;
      inboundSteers.clear();
      for (const owner of owners) retire(owner);
      for (const draft of drafts.keys()) retireDraft(draft);
      unsubscribeTranscript();
      unsubscribeAgent();
    },
  };
}

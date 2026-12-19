// One durable progress owner: a real plan or admitted children, never a synthetic plan.
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import type { AgentPlanStep } from "openclaw/plugin-sdk/channel-outbound";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { CardActivity, ProcessRow } from "./task-card-activity.js";
import {
  createMattermostPost,
  updateMattermostPost,
  type MattermostClient,
  type MattermostPost,
} from "./client.js";

const MAX_CREATE_ATTEMPTS = 2;
const MAX_DIAGNOSTIC_LOGS = 3;
const MAX_PLAN_STEPS = 50;
const MAX_STEP_CHARS = 240;
const MAX_RENDERED_WORK_SESSIONS = 5;
const MAX_WORK_LABEL_CHARS = 120;
const MAX_WORK_PROGRESS_CHARS = 240;
const RUN_TIMEOUT_NOTE = "Task failed: the run timed out.";
const SUBTASK_FAILURE_NOTE = "Task failed: a subagent run failed.";
const RESTART_CANCELLATION_NOTE = "Task cancelled: Gateway restart.";
const PROVIDER_ERROR_NOTES = new Map<unknown, string>([
  ["PROVIDER_POST_DISPATCH_AMBIGUITY", "the AI request was sent, but its outcome is unknown. Check for completed work before retrying."],
  ["api_key_expired", "the AI service API key has expired."],
  ["item_conflict", "the AI service could not recover saved conversation state."],
]);
const PROVIDER_RUNTIME_FAILURE_NOTES = new Map<unknown, string>([
  ["auth_refresh", "OpenClaw could not refresh the AI service credentials."],
  ["auth_scope", "the AI service credentials lack the required permissions."],
  ["dns", "OpenClaw could not resolve the AI service address."],
  ["proxy", "OpenClaw could not reach the AI service through its proxy."],
  ["schema", "the AI service rejected the request format."],
  ["upstream_html", "an upstream gateway returned an unexpected web page."],
]);
const PROVIDER_FAILOVER_NOTES = new Map<unknown, string>([
  ["auth", "the AI service rejected authentication."],
  ["auth_permanent", "the AI service rejected authentication."],
  ["billing", "the AI service reported a billing problem."],
  ["context_overflow", "the conversation exceeded the model's context limit."],
  ["empty_response", "the AI service returned an empty response."],
  ["format", "the AI service rejected the request format."],
  ["model_not_found", "the AI service could not find the selected model."],
  ["overloaded", "the AI service is overloaded."],
  ["rate_limit", "the AI service rate-limited the request."],
  ["route_unavailable", "the provider could not serve the selected model."],
  ["server_error", "the AI service returned a server error."],
  ["session_expired", "the AI service session expired."],
  ["timeout", "the AI service request timed out."],
  ["tls_certificate", "OpenClaw could not verify the AI service's TLS certificate."],
]);

export type MattermostTaskProgressPlan = {
  phase?: string;
  title?: string;
  explanation?: string;
  markdown?: string;
  steps?: AgentPlanStep[];
  source?: string;
};

export type MattermostTaskProgressAgentEvent = {
  runId?: string;
  sessionKey?: string;
  sessionId?: string;
  seq?: number;
  ts?: number;
  stream: string;
  data: Record<string, unknown>;
};

export type MattermostVisibleWorkSession = {
  sessionKey: string;
  url?: string;
  label?: string;
  runId?: string;
  sessionId?: string;
  publicRead?: boolean;
  status?: "queued" | "running" | "done" | "failed" | "interrupted" | "killed" | "timeout";
};

type MattermostTaskProgressStatus =
  | "in_progress"
  | "completed"
  | "incomplete"
  | "failed"
  | "cancelled";

type MattermostTaskProgressSnapshot = {
  revision: number;
  hasPlan?: boolean;
  title?: string;
  explanation?: string;
  steps: AgentPlanStep[];
  workSessions?: MattermostTaskProgressWorkSession[];
  processes?: ProcessRow[];
  status: MattermostTaskProgressStatus;
  terminalNote?: string;
};

type RestartTask = {
  postId: string;
  status: "cancelled" | "in_progress";
  plan: Pick<MattermostTaskProgressSnapshot, "hasPlan" | "steps" | "title" | "explanation">;
  postProps?: Record<string, unknown>;
};

type MattermostTaskProgressWorkSessionStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

type MattermostTaskProgressWorkSession = {
  sessionKey: string;
  url?: string;
  label: string;
  runId?: string;
  sessionId?: string;
  publicRead?: boolean;
  lastEventSeq?: number;
  lastEventTs?: number;
  retiredRuns?: Set<string>;
  progress?: string;
  status: MattermostTaskProgressWorkSessionStatus;
};

type PendingNativeProgressCard = {
  toolCallId: string;
  markdown?: string;
};

// Mirrors core's strict parent-waiting classification; not exported by this SDK.
export function isMattermostTaskProgressYieldedWaiting(data: Record<string, unknown>): boolean {
  return data.phase === "end" && data.yielded === true &&
    data.livenessState === "paused" && data.stopReason === "end_turn" &&
    data.aborted !== true && data.status !== "cancelled" && data.status !== "timed_out" &&
    data.status !== "timeout" &&
    data.timeoutPhase == null && data.error == null;
}

function isLifecycleTimeout(data: Record<string, unknown>): boolean {
  return data.stopReason === "timeout" || data.status === "timed_out" ||
    data.status === "timeout" || data.timeoutPhase != null;
}

function readLifecycleTerminal(data: Record<string, unknown>) {
  // A watchdog can abort execution mechanically. Its explicit timeout fact
  // must survive that flag rather than being presented as a cancellation.
  return isLifecycleTimeout(data) ? "failed" as const
    : data.aborted === true || data.stopReason === "restart" || data.stopReason === "superseded"
      ? "cancelled" as const
      : data.phase === "error" || data.error != null ? "failed" as const
        : data.status === "cancelled" ? "cancelled" as const
          : isMattermostTaskProgressYieldedWaiting(data) ? "yielded" as const : "completed" as const;
}

function cancellationNote(stopReason: unknown): string {
  // Only host-owned stable codes cross into the card, never exception text,
  // signal.reason, arbitrary reason strings, or a guessed user intention.
  if (stopReason === "restart") return RESTART_CANCELLATION_NOTE;
  if (stopReason === "superseded") return "Task cancelled: replaced by a newer session writer.";
  return "Task cancelled; reason unavailable.";
}

function providerFailureNote(observation: unknown): string | undefined {
  if (!observation || typeof observation !== "object" || Array.isArray(observation)) {
    return undefined;
  }
  const facts = observation as Record<string, unknown>;
  const note = PROVIDER_ERROR_NOTES.get(facts.providerErrorCode) ??
    PROVIDER_RUNTIME_FAILURE_NOTES.get(facts.providerRuntimeFailureKind) ??
    PROVIDER_FAILOVER_NOTES.get(facts.failoverReason);
  return note ? `Task failed: ${note}` : undefined;
}

function renderExplanation(snapshot: Pick<MattermostTaskProgressSnapshot, "explanation" | "terminalNote">) {
  return [normalizeExplanation(snapshot.explanation), snapshot.terminalNote].filter(Boolean).join("\n\n") || undefined;
}

function normalizeSingleLine(value?: string): string | undefined {
  const normalized = value?.replace(/\s+/g, " ").trim();
  return normalized || undefined;
}

function normalizeBoundedSingleLine(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = normalizeSingleLine(value);
  if (!normalized) {
    return undefined;
  }
  return normalized.length > maxChars
    ? `${sliceUtf16Safe(normalized, 0, maxChars - 1).trimEnd()}…`
    : normalized;
}

function normalizeTitle(value?: string, source?: string): string | undefined {
  const normalized = normalizeSingleLine(value);
  if (source === "openclaw" && /^plan updated[.!]?$/i.test(normalized ?? "")) {
    return undefined;
  }
  return normalized;
}

function normalizeExplanation(value?: string): string | undefined {
  const normalized = value?.trim();
  if (!normalized || /^plan updated[.!]?$/i.test(normalized)) {
    return undefined;
  }
  return normalized.length > 1_500 ? `${normalized.slice(0, 1_497)}…` : normalized;
}

function normalizePlanExplanation(value?: string, source?: string): string | undefined {
  const normalized = normalizeExplanation(value);
  if (source === "openclaw" && /^progress updated[.!]?$/i.test(normalized ?? "")) {
    return undefined;
  }
  return normalized;
}

function renderNativeProgressMarkdownForMattermost(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const markdown = value.trim();
  if (!markdown) {
    return undefined;
  }
  const progress = markdown.match(/^<progress\b([^>]*)><\/progress>\s*/iu);
  if (!progress) {
    return markdown;
  }
  const attributes = progress[1] ?? "";
  const ariaLabel = attributes.match(/\baria-label\s*=\s*(?:"([^"]*)"|'([^']*)')/iu);
  const label = (ariaLabel?.[1] ?? ariaLabel?.[2] ?? "").trim();
  const remainder = markdown.slice(progress[0].length).trim();
  return [label ? `**${label}**` : undefined, remainder].filter(Boolean).join("\n\n") || undefined;
}

function normalizeSteps(steps?: AgentPlanStep[]): AgentPlanStep[] {
  return (steps ?? [])
    .map((entry) => ({
      step: (() => {
        const normalized = entry.step.replace(/\s+/g, " ").trim();
        return normalized.length > MAX_STEP_CHARS
          ? `${sliceUtf16Safe(normalized, 0, MAX_STEP_CHARS - 1).trimEnd()}…`
          : normalized;
      })(),
      status: entry.status,
    }))
    .filter((entry) => entry.step)
    .slice(0, MAX_PLAN_STEPS);
}

function renderStatus(status: MattermostTaskProgressStatus): string {
  switch (status) {
    case "completed":
      return "Completed";
    case "incomplete":
      return "Incomplete";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "in_progress":
      return "In progress";
  }
}

function renderChecklistLine(step: AgentPlanStep): string {
  if (step.status === "completed") {
    return `- [x] ${step.step}`;
  }
  if (step.status === "in_progress") {
    return `- [ ] **${step.step}**`;
  }
  return `- [ ] ${step.step}`;
}

function normalizeWorkSessionUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.href.replace(/\(/gu, "%28").replace(/\)/gu, "%29");
  } catch {
    return undefined;
  }
}

function normalizeWorkSessionStatus(
  status: MattermostVisibleWorkSession["status"],
): MattermostTaskProgressWorkSessionStatus {
  switch (status) {
    case "done":
      return "completed";
    case "failed":
    case "timeout":
      return "failed";
    case "interrupted":
    case "killed":
      return "cancelled";
    case "queued":
      return "queued";
    case "running":
    default:
      return "running";
  }
}

function isActiveWorkSession(status: MattermostTaskProgressWorkSessionStatus): boolean {
  return status === "queued" || status === "running";
}

function escapeMarkdownLabel(value: string): string {
  return value.replace(/([\\[\]()*_`~])/gu, "\\$1");
}

function renderWorkSessionLine(session: Pick<MattermostTaskProgressWorkSession, "url" | "label" | "status" | "progress">): string {
  const escapedLabel = escapeMarkdownLabel(session.label);
  const label = session.url ? `[${escapedLabel}](${session.url})` : escapedLabel;
  switch (session.status) {
    case "completed":
      return `- [x] ${label} · Completed`;
    case "failed":
      return `- [ ] ${label} · Failed`;
    case "cancelled":
      return `- [ ] ${label} · Cancelled`;
    case "queued":
      return `- [ ] ${label} · Queued`;
    case "running":
      return `- [ ] **${label} · Running**${session.progress ? ` — ${session.progress}` : ""}`;
  }
}

function readWorkSessionProgress(event: MattermostTaskProgressAgentEvent): string | undefined {
  if (event.stream === "plan") {
    const steps = Array.isArray(event.data.steps) ? event.data.steps : [];
    const currentStep = steps.find(
      (step): step is Record<string, unknown> =>
        Boolean(step) &&
        typeof step === "object" &&
        (step as Record<string, unknown>).status === "in_progress",
    );
    const pendingStep = steps.find(
      (step): step is Record<string, unknown> =>
        Boolean(step) &&
        typeof step === "object" &&
        (step as Record<string, unknown>).status === "pending",
    );
    return (
      normalizeBoundedSingleLine(currentStep?.step, MAX_WORK_PROGRESS_CHARS) ??
      normalizeBoundedSingleLine(pendingStep?.step, MAX_WORK_PROGRESS_CHARS) ??
      normalizeBoundedSingleLine(event.data.explanation, MAX_WORK_PROGRESS_CHARS) ??
      normalizeTitle(
        normalizeBoundedSingleLine(event.data.title, MAX_WORK_PROGRESS_CHARS),
        typeof event.data.source === "string" ? event.data.source : undefined,
      )
    );
  }
  if (event.stream === "item") {
    if (
      event.data.kind !== "tool" ||
      event.data.hideFromChannelProgress === true ||
      event.data.suppressChannelProgress === true
    ) {
      return undefined;
    }
    return (
      normalizeBoundedSingleLine(event.data.progressText, MAX_WORK_PROGRESS_CHARS) ??
      normalizeBoundedSingleLine(event.data.summary, MAX_WORK_PROGRESS_CHARS) ??
      normalizeBoundedSingleLine(event.data.title, MAX_WORK_PROGRESS_CHARS) ??
      normalizeBoundedSingleLine(event.data.name, MAX_WORK_PROGRESS_CHARS)
    );
  }
  if (event.stream === "tool") {
    return (
      normalizeBoundedSingleLine(event.data.progressText, MAX_WORK_PROGRESS_CHARS) ??
      normalizeBoundedSingleLine(event.data.meta, MAX_WORK_PROGRESS_CHARS) ??
      normalizeBoundedSingleLine(event.data.name, MAX_WORK_PROGRESS_CHARS)
    );
  }
  return undefined;
}

export function renderMattermostTaskProgressCard(
  snapshot: Omit<MattermostTaskProgressSnapshot, "revision">,
): string {
  const lines = [`#### Task progress · ${renderStatus(snapshot.status)}`];
  if (snapshot.title) {
    lines.push(snapshot.title);
  }
  const explanation = renderExplanation(snapshot);
  if (explanation) {
    lines.push(explanation);
  }
  const checklist = snapshot.steps.map(renderChecklistLine);
  if (checklist.length > 0) {
    lines.push("", "##### Plan", ...checklist);
  }
  const allWorkSessions = snapshot.workSessions ?? [];
  const workSessions = allWorkSessions.slice(0, MAX_RENDERED_WORK_SESSIONS);
  if (workSessions.length > 0) {
    lines.push("", "##### Subagents", ...workSessions.map(renderWorkSessionLine));
    const hiddenCount = allWorkSessions.length - workSessions.length;
    if (hiddenCount > 0) {
      lines.push(`- _${hiddenCount} additional ${hiddenCount === 1 ? "subtask" : "subtasks"} tracked_`);
    }
  }
  if (snapshot.processes?.length) {
    lines.push("", "##### Processes", ...snapshot.processes.slice(0, 5).map(renderWorkSessionLine));
    if (snapshot.processes.length > 5) lines.push(`- _${snapshot.processes.length - 5} additional processes tracked_`);
  }
  return lines.join("\n");
}

export function readMattermostRestartCancelledTask(
  post: MattermostPost,
  hasPlan: boolean,
): RestartTask | undefined {
  return readMattermostRestartTask(post, hasPlan, "cancelled");
}

export function readMattermostRestartTask(
  post: MattermostPost,
  hasPlan: boolean,
  status: "cancelled" | "in_progress",
): RestartTask | undefined {
  const card = post.props?.openclaw_task_progress as Record<string, unknown> | undefined;
  let explanation = typeof card?.explanation === "string" ? card.explanation : undefined;
  if (card?.version !== 1 || card.status !== status || card.source_message !== post.message ||
      !post.message?.startsWith(`#### Task progress · ${renderStatus(status)}\n`) ||
      !Array.isArray(card.steps) || card.steps.length > MAX_PLAN_STEPS ||
      (!hasPlan && card.steps.length > 0)) return undefined;
  if (status === "cancelled") {
    if (explanation === undefined ||
        (explanation !== RESTART_CANCELLATION_NOTE && !explanation.endsWith(`\n\n${RESTART_CANCELLATION_NOTE}`))) {
      return undefined;
    }
    explanation = explanation.slice(0, -RESTART_CANCELLATION_NOTE.length);
  }
  const steps: AgentPlanStep[] = [];
  for (const entry of card.steps) {
    if (!entry || typeof entry.step !== "string" ||
        (entry.status !== "pending" && entry.status !== "in_progress" && entry.status !== "completed")) {
      return undefined;
    }
    steps.push({ step: entry.step, status: entry.status });
  }
  return {
    postId: post.id,
    status,
    plan: {
      hasPlan,
      title: typeof card.title === "string" ? normalizeTitle(card.title) : undefined,
      explanation: normalizeExplanation(explanation),
      steps: normalizeSteps(steps),
    },
  };
}

export function createMattermostTaskProgressCard(params: {
  client: MattermostClient;
  channelId?: string;
  rootId?: string;
  postProps?: Record<string, unknown>;
  claimResultPost?: () => Promise<string | undefined>;
  onSettled?: () => void;
  resolveChild?: (sessionKey: string, runId: string) => MattermostVisibleWorkSession | undefined;
  log: (message: string) => void;
}) {
  let postProps = params.postProps;
  let activeRunId: string | undefined;
  let createAttempts = 0;
  let createDisabled = false;
  let diagnosticLogs = 0;
  let parentFinished = false;
  let execContinuationPending = false;
  let parentTerminalStatus: Exclude<MattermostTaskProgressStatus, "in_progress"> | undefined;
  let settled = false;
  let latestSnapshot: MattermostTaskProgressSnapshot | undefined;
  let lastNativeProgressMarkdown: string | undefined;
  let lifecycleTerminal: Exclude<MattermostTaskProgressStatus, "in_progress"> | "yielded" | undefined;
  let lifecycleTerminalNote: string | undefined;
  let nextRevision = 0;
  const pendingNativeProgressCards: PendingNativeProgressCard[] = [];
  let publishedMessage: string | undefined;
  let publishedKind: string | undefined;
  let publishedPresentation: string | undefined;
  let childToolProgressSuppressed = false;
  let publishedRevision = 0;
  let resultPostStarted = false;
  let taskPostId: string | undefined;
  let writeTail = Promise.resolve(true);
  const workSessions = new Map<string, MattermostTaskProgressWorkSession>();
  const processes = new Map<string, ProcessRow & { runId: string }>();
  let processNumber = 0;

  const logFailure = (operation: "create" | "handoff" | "update", error: unknown) => {
    if (diagnosticLogs >= MAX_DIAGNOSTIC_LOGS) {
      return;
    }
    diagnosticLogs += 1;
    params.log(`mattermost task progress card ${operation} failed: ${String(error)}`);
  };

  const publishLatest = async (): Promise<boolean> => {
    if (!latestSnapshot || latestSnapshot.revision <= publishedRevision) {
      return Boolean(taskPostId);
    }
    const rows = [...processes.values()].reverse()
      .filter(row => latestSnapshot?.status === "in_progress" || row.status !== "running")
      .sort((a, b) => Number(b.status === "running") - Number(a.status === "running"))
      .map(({ label, status }) => ({ label, status }));
    const snapshot = { ...latestSnapshot, processes: rows };
    const message = renderMattermostTaskProgressCard(snapshot);
    const kind = snapshot.hasPlan === false ? "subagent_progress" : "task_progress";
    const identity = postProps?.openclaw_mattermost;
    const props = {
      ...postProps,
      ...(identity && typeof identity === "object"
        ? { openclaw_mattermost: { ...identity, kind } } : {}),
      openclaw_task_progress: {
        version: 1,
        source_message: message,
        title: snapshot.title,
        explanation: renderExplanation(snapshot),
        status: snapshot.status,
        steps: snapshot.steps,
        ...(rows.length ? { processes: rows.slice(0, 5), hidden_processes: Math.max(0, rows.length - 5) } : {}),
        work_sessions: (snapshot.workSessions ?? [])
          .slice(0, MAX_RENDERED_WORK_SESSIONS)
          .map(({ label, url, status, progress }) => ({ label, url, status, progress })),
        hidden_work_sessions: Math.max(
          0, (snapshot.workSessions?.length ?? 0) - MAX_RENDERED_WORK_SESSIONS,
        ),
        work_session_counts: {
          queued: (snapshot.workSessions ?? []).filter((session) => session.status === "queued").length,
          running: (snapshot.workSessions ?? []).filter((session) => session.status === "running").length,
          completed: (snapshot.workSessions ?? []).filter((session) => session.status === "completed").length,
          failed: (snapshot.workSessions ?? []).filter((session) => session.status === "failed").length,
          cancelled: (snapshot.workSessions ?? []).filter((session) => session.status === "cancelled").length,
        },
      },
    };
    const presentation = JSON.stringify(props.openclaw_task_progress);
    if (taskPostId && message === publishedMessage && kind === publishedKind &&
        presentation === publishedPresentation) {
      publishedRevision = snapshot.revision;
      return true;
    }
    if (!taskPostId && createDisabled) {
      return false;
    }
    if (!taskPostId && resultPostStarted) {
      if (!params.claimResultPost) {
        return false;
      }
      try {
        taskPostId = await params.claimResultPost();
      } catch (error: unknown) {
        logFailure("handoff", error);
        return false;
      }
      if (!taskPostId) {
        return false;
      }
    }
    if (!taskPostId) {
      if (!params.channelId || createDisabled || createAttempts >= MAX_CREATE_ATTEMPTS) {
        return false;
      }
      createAttempts += 1;
      try {
        const post = await createMattermostPost(params.client, {
          channelId: params.channelId,
          message,
          rootId: params.rootId,
          silent: true,
          props,
        });
        taskPostId = post.id;
        publishedMessage = message;
        publishedKind = kind;
        publishedPresentation = presentation;
        publishedRevision = snapshot.revision;
        return true;
      } catch (error: unknown) {
        // A partial create may already be visible but has no safe edit identity. Never
        // retry it: doing so could create duplicate durable cards.
        if (isChannelPartialDeliveryError(error)) {
          createDisabled = true;
        }
        logFailure("create", error);
        return false;
      }
    }
    try {
      await updateMattermostPost(params.client, taskPostId, {
        message,
        props,
      });
      publishedMessage = message;
      publishedKind = kind;
      publishedPresentation = presentation;
      publishedRevision = snapshot.revision;
      return true;
    } catch (error: unknown) {
      logFailure("update", error);
      return false;
    }
  };

  const schedulePublish = (isCurrent?: () => boolean): Promise<boolean> => {
    const publish = () => isCurrent && !isCurrent() ? false : publishLatest();
    const operation = writeTail.then(publish, publish);
    writeTail = operation;
    return operation;
  };

  const settle = () => {
    if (settled) {
      return;
    }
    settled = true;
    try {
      params.onSettled?.();
    } catch (error: unknown) {
      params.log(`mattermost task progress card settle callback failed: ${String(error)}`);
    }
  };

  const listWorkSessions = (): MattermostTaskProgressWorkSession[] =>
    [...workSessions.values()].map((session) => ({ ...session }));

  const hasActiveWorkSessions = (): boolean =>
    [...workSessions.values()].some((session) => isActiveWorkSession(session.status));

  const resolveTerminalStatus = () => {
    if (parentTerminalStatus === "failed" || parentTerminalStatus === "cancelled") {
      return parentTerminalStatus;
    }
    if (execContinuationPending || hasActiveWorkSessions()) {
      return undefined;
    }
    if ([...workSessions.values()].some((session) => session.status === "failed")) {
      return "failed" as const;
    }
    if ([...workSessions.values()].some((session) => session.status === "cancelled")) {
      return "incomplete" as const;
    }
    return parentTerminalStatus;
  };

  const publishWorkSessionChange = () => {
    if (!latestSnapshot) {
      if (parentFinished && !hasActiveWorkSessions()) {
        settle();
      }
      return;
    }
    const terminalStatus = parentFinished ? resolveTerminalStatus() : undefined;
    latestSnapshot = {
      ...latestSnapshot,
      revision: ++nextRevision,
      status: terminalStatus ?? "in_progress",
      terminalNote: terminalStatus === "failed" && parentTerminalStatus !== "failed"
        ? SUBTASK_FAILURE_NOTE
        : terminalStatus && terminalStatus === parentTerminalStatus ? latestSnapshot.terminalNote : undefined,
      workSessions: listWorkSessions(),
    };
    const publication = schedulePublish();
    if (parentFinished && !hasActiveWorkSessions()) {
      void publication.then(settle, settle);
    }
  };

  const settleBeforeResultPost = (
    resultIdentityStarting: boolean,
  ): Promise<void> | undefined => {
    if (resultIdentityStarting && resultPostStarted) {
      // Only the first physical result identity participates in card ordering. Later
      // generations may be needed by a handoff that is already awaiting this callback.
      return undefined;
    }
    if (!latestSnapshot) {
      // Entering core result delivery does not mean a Mattermost post exists yet. Keep
      // the late-plan window open until the draft stream actually starts that create.
      if (resultIdentityStarting) {
        resultPostStarted = true;
      }
      return undefined;
    }
    // Progress bridges preserve callback start order, not callback completion. Snapshot
    // the tail only after the earlier plan callback has synchronously queued its write.
    const pendingPlanWrites = writeTail;
    return pendingPlanWrites.then(() => {
      resultPostStarted = true;
      if (!taskPostId) {
        // A failed initial card must not retry after the result and appear below it.
        createDisabled = true;
      }
    });
  };

  const publishProcesses = () => {
    if (!latestSnapshot || latestSnapshot.revision === 0 || latestSnapshot.status !== "in_progress") return;
    latestSnapshot = { ...latestSnapshot, revision: ++nextRevision };
    void schedulePublish();
  };

  const card = {
    postId: () => taskPostId,
    noteActivity: async (runId: string, activity: CardActivity) => {
      if (activeRunId !== runId || parentFinished) return;
      if (activity.kind === "child") {
        try {
          const session = params.resolveChild?.(activity.sessionKey, activity.runId);
          if (session) await card.noteVisibleWorkSessions([session]);
        } catch (error) {
          params.log(`mattermost child activity unavailable: ${String(error)}`);
        }
        return;
      }
      if (activity.kind === "process") {
        if (processes.has(activity.id)) return;
        if (processes.size >= 64) {
          const oldest = [...processes].find(([, row]) => row.status !== "running");
          if (!oldest) return;
          processes.delete(oldest[0]);
        }
        processNumber++;
        const label = normalizeBoundedSingleLine(activity.title, MAX_WORK_LABEL_CHARS)?.replaceAll("@", "＠") ||
          `Background process ${processNumber}`;
        processes.set(activity.id, { runId, label, status: "running" });
      } else {
        let changed = false;
        for (const exit of activity.exits) {
          const row = processes.get(exit.id);
          if (row?.status !== "running") continue;
          row.status = exit.status;
          changed = true;
        }
        if (!changed) return;
      }
      publishProcesses();
    },
    settleProcesses: (runId: string, outcomes: readonly string[]) => {
      // Host receipts have no process id. Never map parallel exits by order.
      const cohort = [...processes].filter(([, row]) => row.runId === runId);
      if (!cohort.length) return;
      const status = outcomes[0];
      const uniform = cohort.length === outcomes.length && outcomes.every(outcome => outcome === status);
      for (const [id, row] of cohort) {
        if (row.status !== "running") continue;
        if (uniform && (status === "completed" || status === "failed" || status === "cancelled")) row.status = status;
        else processes.delete(id);
      }
      publishProcesses();
    },
    hasProgress: () => Boolean(latestSnapshot),
    hasWorkSession: (sessionKey: string) => workSessions.has(sessionKey),
    ownsChildActivity: (itemId?: string) => Boolean(itemId &&
      [...workSessions.values()].some((session) =>
        session.runId === itemId || session.retiredRuns?.has(itemId))),
    suppressChildToolProgress: () => {
      childToolProgressSuppressed = true;
      for (const session of workSessions.values()) session.progress = undefined;
      if (latestSnapshot) publishWorkSessionChange();
    },
    suspendContinuation: (clearExecContinuation = false) => {
      if (clearExecContinuation) execContinuationPending = false;
      if (parentTerminalStatus === "failed" || parentTerminalStatus === "cancelled") return;
      // Host custody survives steering, but old run correlation does not.
      activeRunId = undefined;
      parentFinished = true;
      if (!execContinuationPending) lifecycleTerminal = "yielded";
      parentTerminalStatus = undefined;
    },
    finishTracking: async (isCurrent: () => boolean): Promise<void> => {
      if (!isCurrent() || !taskPostId || latestSnapshot?.status !== "in_progress" ||
          latestSnapshot.revision === 0 || hasActiveWorkSessions()) return;
      latestSnapshot = {
        ...latestSnapshot,
        revision: ++nextRevision,
        status: "incomplete",
        terminalNote: "Progress tracking ended when a new turn started in this thread.",
      };
      settle();
      await schedulePublish(isCurrent);
    },
    canContinue: () => Boolean(taskPostId && latestSnapshot && latestSnapshot.revision > 0 &&
      parentTerminalStatus !== "failed" && parentTerminalStatus !== "cancelled" &&
      latestSnapshot.status !== "failed" && latestSnapshot.status !== "cancelled" &&
      (execContinuationPending || lifecycleTerminal === "yielded" ||
        latestSnapshot.steps.some((step) => step.status !== "completed"))),
    beginContinuation: async (runId: string, isCurrent: () => boolean): Promise<boolean> => {
      // Only the monitor's proven committed continuation may reopen this card.
      await writeTail;
      if (!isCurrent() || !taskPostId || !latestSnapshot || !parentFinished ||
          latestSnapshot.status === "failed" || latestSnapshot.status === "cancelled" ||
          parentTerminalStatus === "failed" || parentTerminalStatus === "cancelled" ||
          !execContinuationPending && lifecycleTerminal !== "yielded" &&
          !latestSnapshot.steps.some((step) => step.status !== "completed")) return false;
      activeRunId = runId;
      lifecycleTerminal = undefined;
      lifecycleTerminalNote = undefined;
      parentFinished = false;
      parentTerminalStatus = undefined;
      settled = false;
      return true;
    },
    updateContinuationPlan: async (
      runId: string, plan: MattermostTaskProgressPlan, isCurrent: () => boolean,
    ): Promise<boolean> => {
      await writeTail;
      if (!isCurrent() || parentFinished || activeRunId !== runId || !taskPostId || !latestSnapshot) return false;
      const title = normalizeTitle(plan.title, plan.source);
      const markdown = renderNativeProgressMarkdownForMattermost(plan.markdown);
      const explanation = normalizeExplanation(markdown) ??
        normalizePlanExplanation(plan.explanation, plan.source);
      const steps = normalizeSteps(plan.steps);
      if (!title && !explanation && steps.length === 0) return false;
      // A committed native call replaces the card, including a revised or absent checklist.
      lastNativeProgressMarkdown = markdown;
      latestSnapshot = { revision: ++nextRevision, hasPlan: true, title, explanation, steps,
        status: "in_progress", workSessions: listWorkSessions() };
      return await schedulePublish(isCurrent);
    },
    noteToolStart: (payload: {
      toolCallId?: string;
      name?: string;
      phase?: string;
      args?: Record<string, unknown>;
    }) => {
      if (payload.phase !== "start" || payload.name !== "progress_card" || !payload.toolCallId) {
        return;
      }
      pendingNativeProgressCards.push({
        toolCallId: payload.toolCallId,
        markdown: renderNativeProgressMarkdownForMattermost(payload.args?.markdown),
      });
    },
    noteToolEnd: (toolCallId?: string) => {
      if (!toolCallId) {
        return;
      }
      const index = pendingNativeProgressCards.findIndex((entry) => entry.toolCallId === toolCallId);
      if (index >= 0) {
        pendingNativeProgressCards.splice(index, 1);
      }
    },
    noteRunStart: (runId: string) => {
      activeRunId = runId;
      lifecycleTerminal = undefined;
      lifecycleTerminalNote = undefined;
    },
    adoptRestartTask: (task: RestartTask, isCurrent?: () => boolean) => {
      if (taskPostId || latestSnapshot || parentFinished || isCurrent?.() === false) return;
      taskPostId = task.postId;
      postProps = task.postProps ?? postProps;
      // The host-confirmed automatic restart can reopen a cancelled card
      // before a tool saves another plan. Manual adoption still awaits activity.
      const publish = isCurrent !== undefined && task.status === "cancelled";
      latestSnapshot = { ...task.plan, revision: publish ? ++nextRevision : 0, status: "in_progress" };
      if (publish) return schedulePublish(isCurrent);
      return undefined;
    },
    noteAgentEvent: (event: MattermostTaskProgressAgentEvent) => {
      if (
        activeRunId &&
        event.runId === activeRunId &&
        event.stream === "lifecycle"
      ) {
        const phase = event.data.phase;
        if (phase === "end" || phase === "error") {
          const terminal = readLifecycleTerminal(event.data);
          if (lifecycleTerminal !== "failed" && lifecycleTerminal !== "cancelled") {
            lifecycleTerminal = terminal;
            lifecycleTerminalNote = terminal === "cancelled" ? cancellationNote(event.data.stopReason)
              : isLifecycleTimeout(event.data) ? RUN_TIMEOUT_NOTE
                : terminal === "failed" ? providerFailureNote(event.data.errorObservation) : undefined;
          }
        }
      }
      if (settled || !event.sessionKey) {
        return;
      }
      const workSession = workSessions.get(event.sessionKey);
      if (!workSession) {
        return;
      }
      const phase = event.data.phase;
      if (workSession.sessionId && event.sessionId && workSession.sessionId !== event.sessionId) return;
      if (event.runId && workSession.retiredRuns?.has(event.runId)) return;
      const newRun = event.runId && workSession.runId && event.runId !== workSession.runId;
      if (
        workSession.runId &&
        event.runId &&
        event.runId !== workSession.runId &&
        !(event.stream === "lifecycle" && phase === "start")
      ) {
        return;
      }
      if (newRun) {
        if (event.ts !== undefined && workSession.lastEventTs !== undefined &&
            event.ts < workSession.lastEventTs) return;
        (workSession.retiredRuns ??= new Set()).add(workSession.runId!);
        workSession.lastEventSeq = undefined;
      } else if (!isActiveWorkSession(workSession.status)) {
        // A late plan/item/start from the same finished run cannot revive a child.
        return;
      }
      if (event.seq !== undefined && workSession.lastEventSeq !== undefined &&
          event.seq <= workSession.lastEventSeq) return;
      if (event.seq !== undefined) workSession.lastEventSeq = event.seq;
      if (event.ts !== undefined) workSession.lastEventTs = event.ts;
      if (event.runId) {
        workSession.runId = event.runId;
      }
      if (event.stream === "lifecycle") {
        if (phase === "start") {
          workSession.status = "running";
          workSession.progress = undefined;
        } else if (phase === "end" || phase === "error") {
          const terminal = readLifecycleTerminal(event.data);
          workSession.status = terminal === "yielded" ? "running" : terminal;
          workSession.progress = undefined;
        } else {
          return;
        }
      } else if (event.stream === "plan" || event.stream === "item" || event.stream === "tool") {
        // Only publicly readable children may expose authored details. During host
        // adoption its prepared activity lane owns tool summaries, exactly once.
        if (!workSession.publicRead || childToolProgressSuppressed ||
            event.data.hideFromChannelProgress === true ||
            event.data.suppressChannelProgress === true ||
            event.data.suppressDurableProgress === true) return;
        const progress = readWorkSessionProgress(event);
        if (!progress) {
          return;
        }
        workSession.status = "running";
        workSession.progress = progress;
      } else {
        return;
      }
      publishWorkSessionChange();
    },
    noteVisibleWorkSessions: async (
      sessions: readonly MattermostVisibleWorkSession[],
    ): Promise<boolean> => {
      if (settled) {
        return false;
      }
      let changed = false;
      for (const session of sessions) {
        const sessionKey = normalizeSingleLine(session.sessionKey);
        const url = session.url === undefined ? undefined : normalizeWorkSessionUrl(session.url);
        if (!sessionKey || (session.url !== undefined && !url)) {
          continue;
        }
        const existing = workSessions.get(sessionKey);
        if (existing?.sessionId && session.sessionId && existing.sessionId !== session.sessionId) continue;
        if (existing?.runId && session.runId && existing.runId !== session.runId) continue;
        const status = normalizeWorkSessionStatus(session.status);
        const label =
          normalizeBoundedSingleLine(session.label, MAX_WORK_LABEL_CHARS) ??
          existing?.label ??
          `Subtask ${workSessions.size + 1}`;
        if (existing) {
          existing.url = url ?? existing.url;
          existing.label = label;
          // Discovery is a descriptive snapshot, never authority to replace a
          // live run correlation or revive a terminal child.
          existing.runId ??= session.runId;
          existing.sessionId ??= session.sessionId;
          existing.publicRead = session.publicRead ?? existing.publicRead;
          if (!(isActiveWorkSession(status) && !isActiveWorkSession(existing.status))) {
            existing.status = status;
            if (!isActiveWorkSession(status)) {
              existing.progress = undefined;
            }
          }
        } else {
          workSessions.set(sessionKey, {
            sessionKey,
            url,
            label,
            runId: session.runId,
            sessionId: session.sessionId,
            publicRead: session.publicRead,
            status,
          });
        }
        changed = true;
      }
      if (!changed) {
        return false;
      }
      latestSnapshot ??= { revision: ++nextRevision, hasPlan: false, steps: [],
        status: "in_progress", workSessions: listWorkSessions() };
      publishWorkSessionChange();
      return await writeTail;
    },
    updatePlan: async (plan: MattermostTaskProgressPlan): Promise<boolean> => {
      if (parentFinished) {
        return false;
      }
      const nativeProgressCard =
        plan.source === "openclaw" ? pendingNativeProgressCards.shift() : undefined;
      if (nativeProgressCard) {
        // Each native call replaces the whole card. Remember its renderer-owned
        // Markdown across duplicate/late plan projections, but clear it when the
        // next native call intentionally carries only a structured checklist.
        lastNativeProgressMarkdown = nativeProgressCard.markdown;
      }
      const title = normalizeTitle(plan.title, plan.source);
      const explanation =
        (plan.source === "openclaw"
          ? normalizeExplanation(lastNativeProgressMarkdown)
          : undefined) ??
        normalizePlanExplanation(plan.explanation, plan.source);
      const steps = normalizeSteps(plan.steps);
      if (!title && !explanation && steps.length === 0) {
        return false;
      }
      latestSnapshot = {
        revision: ++nextRevision,
        hasPlan: true,
        title,
        explanation,
        steps,
        workSessions: listWorkSessions(),
        status: "in_progress",
      };
      return await schedulePublish();
    },
    settleBeforeResultPost: (): Promise<void> | undefined =>
      settleBeforeResultPost(false),
    settleBeforeResultPostCreate: (): Promise<void> | undefined =>
      settleBeforeResultPost(true),
    finish: async (result: {
      outcome?: "completed" | "failed" | "cancelled";
      dispatchFailure?: "restart" | "dispatch";
      deliveryFailed?: boolean;
      execContinuationPending?: boolean;
      isCurrent?: () => boolean;
    }): Promise<void> => {
      if (result.isCurrent && !result.isCurrent()) return;
      execContinuationPending = result.execContinuationPending ?? execContinuationPending;
      parentFinished = true;
      if (!latestSnapshot) {
        await writeTail;
        settle();
        return;
      }
      if (latestSnapshot.revision === 0 && lifecycleTerminal === "yielded" && !execContinuationPending &&
          !result.dispatchFailure && !result.deliveryFailed && result.outcome !== "failed" &&
          result.outcome !== "cancelled") {
        settle();
        return;
      }
      const nominallyCompleted =
        result.outcome === "completed" || lifecycleTerminal === "completed" ||
        result.execContinuationPending === false &&
        (parentTerminalStatus === "completed" || parentTerminalStatus === "incomplete");
      const cancelledByRestart =
        result.dispatchFailure === "restart" && lifecycleTerminalNote !== RUN_TIMEOUT_NOTE;
      parentTerminalStatus =
        cancelledByRestart || lifecycleTerminal === "cancelled" || result.outcome === "cancelled"
          ? "cancelled"
          : result.dispatchFailure || result.deliveryFailed || result.outcome === "failed" || lifecycleTerminal === "failed"
            ? "failed"
            : lifecycleTerminal === "yielded"
              ? undefined
              : nominallyCompleted
              ? latestSnapshot.steps.some((step) => step.status !== "completed")
                ? "incomplete"
                : "completed"
              : undefined;
      const status = resolveTerminalStatus();
      let terminalNote: string | undefined;
      if (status === "cancelled") {
        terminalNote = cancelledByRestart ? cancellationNote("restart")
          : lifecycleTerminal === "cancelled" ? lifecycleTerminalNote : cancellationNote(undefined);
      } else if (status === "failed") {
        terminalNote = parentTerminalStatus !== "failed" ? SUBTASK_FAILURE_NOTE
          : lifecycleTerminalNote ?? (result.dispatchFailure
            ? "Task failed while OpenClaw was processing the turn."
            : result.outcome === "failed" || lifecycleTerminal === "failed"
              ? "Task failed during the agent run. Further details are unavailable."
              : "Task failed: Mattermost could not publish a reply.");
      }
      latestSnapshot = {
        ...latestSnapshot,
        revision: ++nextRevision,
        status: status ?? "in_progress",
        terminalNote,
        workSessions: listWorkSessions(),
      };
      await schedulePublish(result.isCurrent);
      if (!hasActiveWorkSessions()) settle();
    },
  };
  return card;
}

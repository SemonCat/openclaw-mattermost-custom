import type { MattermostTaskProgressAgentEvent } from "./task-progress-card.js";

export type ProcessRow = {
  label: string;
  status: "running" | "completed" | "failed" | "cancelled";
};
type ProcessExit = { id: string; status: Exclude<ProcessRow["status"], "running"> };
export type CardActivity =
  | { kind: "process"; id: string; title?: string }
  | { kind: "exits"; exits: ProcessExit[] }
  | { kind: "child"; sessionKey: string; runId: string };

function record(value: unknown) {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

// Only retain display titles across tool start/result. Commands, process tails,
// child prompts and tool output must never become part of the post payload.
export function createActivityReader() {
  const titles = new Map<string, string>();
  return (event: MattermostTaskProgressAgentEvent): CardActivity | undefined => {
    const { name, phase, toolCallId, args, hideFromChannelProgress, suppressChannelProgress } = event.data;
    if (event.stream !== "tool" || !event.runId || typeof toolCallId !== "string" || !toolCallId ||
        hideFromChannelProgress || suppressChannelProgress) return;
    const key = JSON.stringify([event.runId, toolCallId]);
    if (phase === "start" && name === "exec") {
      const title = record(args)?.title;
      if (typeof title === "string" && titles.size < 64) titles.set(key, title.slice(0, 512));
      return;
    }
    if (phase !== "result") return;
    const title = titles.get(key);
    titles.delete(key);
    const result = record(event.data.result);
    const details = record(result?.details);
    if (!details || event.data.isError !== false || result?.isError === true) return;
    if (name === "sessions_spawn" && details.status === "accepted" &&
        typeof details.childSessionKey === "string" && details.childSessionKey &&
        typeof details.runId === "string" && details.runId) {
      return { kind: "child", sessionKey: details.childSessionKey, runId: details.runId };
    }
    if (name === "exec" && details.status === "running" &&
        typeof details.sessionId === "string" && details.sessionId) {
      return { kind: "process", id: details.sessionId, title };
    }
    if (name !== "process") return;
    const exits: ProcessExit[] = [];
    for (const item of Array.isArray(details.sessions) ? details.sessions : [details]) {
      const entry = record(item);
      if (typeof entry?.sessionId !== "string" ||
          (entry.status !== "completed" && entry.status !== "failed" && entry.status !== "cancelled")) continue;
      exits.push({ id: entry.sessionId, status: entry.exitReason === "manual-cancel" ? "cancelled" : entry.status });
      if (exits.length >= 64) break;
    }
    return exits.length ? { kind: "exits", exits } : undefined;
  };
}

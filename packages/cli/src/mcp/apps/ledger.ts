/** Reads a task's record into one line of the Work card: its title, how it stands, and since when. */
import type { LedgerMark, LedgerQuestion, LedgerRow } from "./ledger-row.ts";
import { harnessKey, harnessName } from "./ui-kit.ts";

export type LedgerPhase = "queued" | "waking" | "running" | "waiting" | "completed" | "failed" | "cancelled";
export type LedgerStep = { ts?: number; kind?: string; source?: string; summary?: string };
export type LedgerPart = { label: string; phase: LedgerPhase; waitingOn: string | null; since: number | null };

export type LedgerTask = {
  key: string;
  flightId: string | null;
  title: string;
  /** The agent's short name, without its host. */
  name: string | null;
  harness: string | null;
  host: string | null;
  phase: LedgerPhase;
  canCancel: boolean;
  startedAt: number | null;
  completedAt: number | null;
  /** The task itself was put to the operator. */
  operator: boolean;
  /** `text` is what blocks it, `since` when it began to wait. */
  wait: { kind: "permission" | "question" | "review" | null; text: string; since: number | null } | null;
  output: string | null;
  error: string | null;
  parts: LedgerPart[];
  questions: LedgerQuestion[];
  steps: LedgerStep[];
  workUrl: string | null;
  followUrl: string | null;
};

export const LEDGER_ROW_CAP = 5;

export function phaseOf(state: unknown): LedgerPhase {
  const value = String(state ?? "").toLowerCase();
  if (value === "completed" || value === "done" || value === "succeeded") return "completed";
  if (value === "failed" || value === "error" || value === "timed_out") return "failed";
  if (value === "cancelled" || value === "canceled") return "cancelled";
  if (value === "waiting" || value === "blocked" || value === "pending_review" || value === "paused") return "waiting";
  if (value === "running" || value === "active" || value === "in_progress" || value === "working") return "running";
  if (value === "waking" || value === "starting" || value === "dispatching") return "waking";
  return "queued";
}

export function isDone(phase: LedgerPhase): boolean {
  return phase === "completed" || phase === "failed" || phase === "cancelled";
}

function flat(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

const STEER_ACK_RE = /^(?:alias\s+\S+\s*(?:→|->)\s*)?session-[a-z0-9-]+(?:\s*\([^)]*\))?\s*acknowledged(?:\s+via\s+\w+)?\.?$/i;
/** Runtime filler that names no step: the row already shows the state and the agent. */
const FILLER_RE = /^(?:.{1,80} is still working|.{1,80} queued for local execution|.{1,80} replied)\.?$/i;
const MARKER_RE = /^\[[^\]]*\]$|^tokens(?:\s*·|$)|^turn duration\b|^file-history-snapshot\b|^res:|^->/i;
const SESSION_ID_RE = /\bsession-[a-z0-9]+-[a-z0-9]+\b/g;
const NOT_STEPS = new Set(["usage", "user", "tool-result", "system", "other", "dispatch"]);

/** Token counts are not a step anyone follows. */
export function isUsageEvent(event: LedgerStep): boolean {
  return event.kind === "usage" || /^tokens(?:\s*·|$)/i.test(flat(event.summary));
}

export function isFiller(text: string | null | undefined): boolean {
  const line = flat(text);
  return !line || STEER_ACK_RE.test(line) || FILLER_RE.test(line) || MARKER_RE.test(line);
}

export function firstSentence(text: string | null | undefined, max = 160): string | null {
  const line = flat((text ?? "").replace(/^\s*(?:#+|[-*>])\s+/, "").replace(/\*\*|`/g, "").replace(SESSION_ID_RE, "the session"));
  if (!line) return null;
  const sentence = /^.{12,}?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

/** The words for one step, or null when the event is not a step. */
export function stepText(step: LedgerStep): string | null {
  const kind = String(step.kind ?? "").toLowerCase();
  if (kind === "lifecycle") return "Sent";
  if (kind === "session") return "Picked up";
  if (NOT_STEPS.has(kind) || isFiller(step.summary)) return null;
  if (kind === "tool") return firstSentence(flat(step.summary).replace(/^cd \S+\s*(?:&&|;)\s*/, ""));
  return firstSentence(step.summary);
}

/** What the agent last said it was doing, else the last tool it ran. */
export function latestStep(steps: readonly LedgerStep[]): string | null {
  const own = steps.filter((step) => step.kind !== "lifecycle" && step.kind !== "session" && stepText(step));
  const latest = own.filter((step) => step.kind !== "tool").at(-1) ?? own.at(-1);
  return latest ? stepText(latest) : null;
}

export function cleanTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const line = raw.split("\n").map((part) => part.trim()).find(Boolean) ?? "";
  const title = flat(line.replace(/^#+\s*/, "").replace(/\*\*|`/g, "").replace(/^(?:task|title|work)\s*:\s*/i, ""));
  return title ? title.slice(0, 160) : null;
}

const SESSION_NAME_RE = /^session-|[0-9a-f]{8}-[0-9a-f]{4}-/i;

/** `plugins.build-host` is `plugins`. A session id is no name, so its display name stands in. */
export function compactTarget(target: string | null | undefined, displayName?: string | null): string | null {
  const id = flat(target);
  if (id === "operator") return "you";
  if (id && !SESSION_NAME_RE.test(id)) return id.split(".")[0] || null;
  const shown = flat(displayName);
  return shown && !SESSION_NAME_RE.test(shown) ? shown.split(".")[0] || null : null;
}

/** The work record's title, then the task's own, then who has it. */
export function ledgerTitle(work: unknown, task: unknown, name: string | null, harness: string | null): string {
  const key = harnessKey(harness);
  return cleanTitle(work) ?? cleanTitle(task) ?? name ?? (key ? `${harnessName(key)} session` : "Scout task");
}

function stuckParts(task: LedgerTask): LedgerPart[] {
  return isDone(task.phase) ? [] : task.parts.filter((part) => part.phase === "waiting");
}

export function markOf(task: LedgerTask): LedgerMark {
  if (task.phase === "completed") return "done";
  if (task.phase === "failed" || task.phase === "cancelled") return task.phase;
  if (task.phase === "waiting" || task.operator) return "waiting";
  if (stuckParts(task).length || task.questions.length) return "part";
  return task.phase === "running" ? "working" : "starting";
}

function short(text: string | null | undefined, max = 40): string | null {
  const line = flat(text).replace(/[.\s]+$/, "");
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line || null;
}

/** The one line that says how a task stands. */
export function statusOf(task: LedgerTask): { status: string; lead: string | null } {
  const say = (status: string, lead: string | null = null) => ({ status, lead });
  const mark = markOf(task);
  if (mark === "done") return say((isFiller(task.output) ? null : firstSentence(task.output)) ?? "Done");
  if (mark === "failed") return say(firstSentence(task.error) ?? "Failed");
  if (mark === "cancelled") return say("Cancelled");
  const count = task.questions.length;
  if (task.operator || (count && mark === "waiting")) return say("Waiting on you");
  if (count) return say(`${count} question${count === 1 ? "" : "s"} waiting`);
  if (mark === "waiting") {
    const kind = task.wait?.kind;
    if (kind === "permission") return say("Waiting for approval");
    if (kind === "question") return say("1 question waiting");
    if (kind === "review") return say("Waiting for review");
    const on = short(task.wait?.text);
    return say(on ? (/^waiting\b/i.test(on) ? on : `Waiting on ${on}`) : "Waiting");
  }
  if (mark === "part") {
    const stuck = stuckParts(task);
    return say(short(stuck[0]?.waitingOn) ?? "input", `${stuck.length} of ${task.parts.length} waiting on `);
  }
  if (mark === "starting") return say(short(task.wait?.text, 80) ?? (task.phase === "waking" ? "Starting" : "Queued"));
  return say(latestStep(task.steps) ?? "Working");
}

const PART_STATE: Record<LedgerPhase, string> = {
  queued: "Queued", waking: "Starting", running: "Working", waiting: "Waiting", completed: "Done", failed: "Failed", cancelled: "Cancelled",
};

export function toLedgerRow(task: LedgerTask): LedgerRow {
  const { status, lead } = statusOf(task);
  const mark = markOf(task);
  const done = isDone(task.phase);
  return {
    key: task.key,
    flightId: task.flightId,
    title: task.title,
    name: task.name === task.title ? null : task.name,
    harness: task.harness,
    host: task.host,
    mark,
    status,
    lead,
    onYou: task.operator || task.questions.length > 0 || task.wait?.kind === "permission",
    since: (done ? task.completedAt : task.phase === "waiting" ? task.wait?.since : null) ?? task.startedAt,
    canCancel: task.canCancel,
    wait: done || task.questions.length || !task.wait ? null : { text: task.wait.text.slice(0, 500), since: task.wait.since },
    said: done ? (task.phase === "failed" ? task.error ?? task.output : task.output ?? task.error)?.slice(0, 600) ?? null : null,
    parts: task.parts.length < 2 ? [] : task.parts.map(({ label, phase, waitingOn, since }) => ({
      label, state: (phase === "waiting" ? short(waitingOn) : null) ?? PART_STATE[phase], waits: phase === "waiting" && !done, since,
    })),
    questions: task.questions,
    latest: task.steps.flatMap((step) => {
      const text = stepText(step);
      return text ? [{ ts: step.ts ?? null, text }] : [];
    }).slice(-3).reverse(),
    workUrl: task.workUrl,
    followUrl: task.followUrl,
  };
}

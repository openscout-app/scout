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
  /** Optional model identifier used to derive a concise actor label when `name` is a numbered relay slug. */
  model?: string | null;
  harness: string | null;
  host: string | null;
  phase: LedgerPhase;
  canCancel: boolean;
  startedAt: number | null;
  completedAt: number | null;
  /** The task itself was put to the operator. */
  operator: boolean;
  /** `text` is what blocks it, `since` when it began to wait. */
  wait: { kind: "permission" | "question" | "review" | "auth" | null; text: string; since: number | null } | null;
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

const SESSION_NAME_RE = /^session-|^flat-[a-z0-9]+-|[0-9a-f]{8}-[0-9a-f]{4}-/i;
const FLAT_HARNESS_RE = /^flat-([a-z0-9-]+?)-[a-z0-9]/i;
const QUALIFIED_HANDLE_RE = /^[a-z0-9_@-]+\.[a-z0-9_.-]+$/i;
const MACHINE_SLUG_RE = /^(?:scout|project|session|agent)(?:-[a-z0-9]+)+-\d+$/i;
const BLOCK_VERDICT_RE = /^\W*BLOCK(?:\b|:)/;

/** Extracts a known harness key from synthetic flat-dispatch agent IDs (`flat-<harness>-<session>`). */
export function inferTargetHarness(target: string | null | undefined): string | null {
  const id = flat(target);
  const match = FLAT_HARNESS_RE.exec(id);
  return match ? harnessKey(match[1]) : null;
}

/** Short 6-char identifier for a cardless session when no human title or agent handle exists yet. */
export function shortSessionRef(target: string | null | undefined, sessionId?: string | null): string | null {
  for (const raw of [sessionId, target]) {
    const id = flat(raw).split(".")[0] ?? "";
    if (!id) continue;
    const uuid = /([0-9a-f]{6})[0-9a-f]{2}-[0-9a-f]{4}-/i.exec(id);
    if (uuid) return uuid[1]!.toLowerCase();
    const session = /^session-[a-z0-9]+-([a-z0-9]{4,8})$/i.exec(id) ?? /^session-([a-z0-9]{6})/i.exec(id);
    if (session) return session[1]!.toLowerCase();
    const flatMatch = /^flat-[a-z0-9-]+-([a-z0-9]{6})/i.exec(id);
    if (flatMatch) return flatMatch[1]!.toLowerCase();
  }
  return null;
}

/** `plugins.build-host` is `plugins`. A session id is no name, so its display name stands in. */
export function compactTarget(target: string | null | undefined, displayName?: string | null): string | null {
  const id = flat(target);
  if (id === "operator") return "you";
  if (id.startsWith("channel:")) return `#${id.slice("channel:".length).replace(/^#+/, "")}`;
  if (id && !SESSION_NAME_RE.test(id)) return (QUALIFIED_HANDLE_RE.test(id) ? id.split(".")[0] : id) || null;
  const shown = flat(displayName);
  if (!shown || SESSION_NAME_RE.test(shown)) return null;
  return (QUALIFIED_HANDLE_RE.test(shown) ? shown.split(".")[0] : shown) || null;
}

/** Short human actor label for inline display: keeps real names like `builder`, swaps numbered relay slugs for the model family when known. */
export function compactActor(name: string | null, model?: string | null): string | null {
  if (name && !MACHINE_SLUG_RE.test(name)) return name;
  const raw = flat(model);
  if (!raw) return null;
  const base = raw.includes("/") ? raw.split("/").pop() ?? raw : raw;
  const word = base.split(/[-_.\s]+/).find((part) => /^[a-z]{3,}$/i.test(part)
    && !/^(?:claude|gpt|gemini|openai|anthropic|moonshot|xai|google|meta|default|preview|latest)$/i.test(part));
  return word ? word[0]!.toUpperCase() + word.slice(1).toLowerCase() : null;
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
  if (task.phase === "completed") {
    return task.output && BLOCK_VERDICT_RE.test(task.output.trimStart()) ? "blocked" : "done";
  }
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
  if (mark === "done" || mark === "blocked") return say((isFiller(task.output) ? null : firstSentence(task.output)) ?? (mark === "blocked" ? "Blocked" : "Done"));
  if (mark === "failed") return say(firstSentence(task.error) ?? "Failed");
  if (mark === "cancelled") return say("Cancelled");
  const count = task.questions.length;
  if (count && task.questions.every(q => q.permission)) return say("Waiting for approval");
  if (task.operator || (count && mark === "waiting")) return say("Waiting on you");
  if (count) return say(`${count} question${count === 1 ? "" : "s"} waiting`);
  if (mark === "waiting") {
    const kind = task.wait?.kind;
    if (kind === "permission") return say("Waiting for approval");
    if (kind === "auth") return say("Waiting for sign-in");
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
  const actor = compactActor(task.name, task.model);
  return {
    key: task.key,
    flightId: task.flightId,
    ...(task.wait?.kind === "permission" ? { permission: true } : {}),
    title: task.title,
    name: task.name === task.title ? null : task.name,
    actor: actor === task.title ? null : actor,
    harness: task.harness,
    host: task.host,
    mark,
    status,
    lead,
    onYou: task.operator || task.questions.length > 0 || task.wait?.kind === "permission" || task.wait?.kind === "auth",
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

/** Calm summary sentence for the card header: what needs attention or runs now, then what finished. */
export function summarySentence(
  rows: readonly Pick<LedgerRow, "mark" | "onYou" | "actor" | "name" | "kind">[],
  more = 0,
): string {
  const notes = rows.filter((row) => row.kind === "note");
  const tasks = rows.filter((row) => row.kind !== "note");
  if (!tasks.length && notes.length) {
    const total = notes.length + more;
    return `${total} ${total === 1 ? "note" : "notes"} sent`;
  }
  const is = (...marks: LedgerMark[]) => tasks.filter((row) => marks.includes(row.mark));
  const waiting = is("waiting");
  const working = is("working", "part", "starting");
  const blocked = is("blocked");
  const failed = is("failed");
  const done = is("done");
  const cancelled = is("cancelled");
  const noteText = notes.length ? `${notes.length} ${notes.length === 1 ? "note" : "notes"} sent` : null;
  const join = (parts: (string | number | false | null | undefined)[]) => parts.filter(Boolean).join(", ");
  const tail = () => join([
    blocked.length && `${blocked.length} blocked`,
    failed.length && `${failed.length} failed`,
    done.length && `${done.length} done`,
    noteText,
    more > 0 && `${more} more`,
  ]);

  if (waiting.length) {
    const head = waiting.every((row) => row.onYou)
      ? (waiting.length === 1 ? "Waiting on you" : `${waiting.length} waiting on you`)
      : `${waiting.length} waiting`;
    const rest = join([working.length && `${working.length} working`, tail()]);
    return rest ? `${head} — ${rest}` : head;
  }
  if (working.length) {
    const first = working[0]!;
    const who = first.actor ?? (first.name && !MACHINE_SLUG_RE.test(first.name) ? first.name : null);
    const verb = first.mark === "starting" ? "starting" : "working";
    const head = working.length === 1 ? (who ? `${who} is ${verb}` : `1 ${verb}`) : `${working.length} working`;
    const rest = tail();
    return rest ? `${head} — ${rest}` : head;
  }
  if (blocked.length || failed.length) {
    const head = join([blocked.length && `${blocked.length} blocked`, failed.length && `${failed.length} failed`]);
    const rest = join([done.length && `${done.length} done`, cancelled.length && `${cancelled.length} cancelled`, noteText, more > 0 && `${more} more`]);
    return rest ? `${head} — ${rest}` : head;
  }
  if (done.length) {
    if (!cancelled.length && !noteText) return `${done.length + more} finished`;
    const rest = join([cancelled.length && `${cancelled.length} cancelled`, noteText, more > 0 && `${more} more`]);
    return `${done.length} finished — ${rest}`;
  }
  if (cancelled.length) {
    const rest = join([noteText, more > 0 && `${more} more`]);
    return rest ? `${cancelled.length} cancelled — ${rest}` : `${cancelled.length} cancelled`;
  }
  return "";
}

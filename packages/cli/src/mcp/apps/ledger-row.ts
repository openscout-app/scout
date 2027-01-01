/** One line of the Work card, as the server sends it and the card draws it. The server decides every word. */

/** part: the task goes on while a part of it, or a question, waits. waiting: the whole task waits. */
export type LedgerMark = "working" | "part" | "waiting" | "starting" | "done" | "blocked" | "failed" | "cancelled";

export type LedgerRow = {
  /** Stays the same while the row's flight changes, as a run hands on from worker to worker. */
  key: string;
  flightId: string | null;
  permission?: boolean;
  /** Distinguishes flightless messages (FYIs, steers, notifications) from tracked tasks. */
  kind?: "task" | "note";
  title: string;
  /** The agent's short name. Null when the title already is that name. */
  name: string | null;
  /** Concise human-facing actor label shown inline (e.g. Opus, Astra, builder), omitting numbered relay slugs. */
  actor?: string | null;
  /** Optional repository or workspace name shown in row metadata when helpful. */
  project?: string | null;
  harness: string | null;
  host: string | null;
  mark: LedgerMark;
  /** How the task stands, in one line. */
  status: string;
  /** Leading words of the status that a narrow card drops, such as "1 of 4 waiting on ". */
  lead: string | null;
  /** The operator is the one it waits on. */
  onYou: boolean;
  /** What the time column counts from: the finish, the start of the wait, or the ask. */
  since: number | null;
  canCancel: boolean;
  /** What the whole task waits for, in full. */
  wait: { text: string; since: number | null } | null;
  /** The answer, or the error. */
  said: string | null;
  /** `waits` is what a stuck part waits on; the others say their state. */
  parts: { label: string; state: string; waits: boolean; since: number | null }[];
  /** Open questions to the operator that this task's agent asked. */
  questions: LedgerQuestion[];
  /** The last steps, newest first. */
  latest: { ts: number | null; text: string }[];
  workUrl: string | null;
  followUrl: string | null;
};

export type LedgerQuestion = { id: string; permission?: true; text: string; options: string[]; since: number | null };

/** What `scout_flight_tail` returns to a card that says which card it is. */
export type WorkLedger = {
  /** A newer card in the same chat already lists this card's task. */
  superseded: boolean;
  /** Null when only the card's place was asked for. */
  rows: LedgerRow[] | null;
  /** Active or recent tasks of this chat that did not fit. */
  more: number;
  /** Calm summary sentence for the card header, computed server-side. */
  summary?: string;
};

export const isEnded = (mark: LedgerMark) => mark === "done" || mark === "blocked" || mark === "failed" || mark === "cancelled";

export function span(since: number | null | undefined, now = Date.now()): string {
  if (!since || since <= 0) return "";
  const minutes = Math.max(0, Math.round((now - since) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  return minutes < 2_880 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1_440)}d`;
}

/** The time column: "20m" for a task that goes on, "3m ago" for one that ended. */
export function timeOf(row: Pick<LedgerRow, "mark" | "since">, now = Date.now()): string {
  const time = span(row.since, now);
  return time && time !== "now" && isEnded(row.mark) ? `${time} ago` : time;
}

export function countWords(rows: readonly Pick<LedgerRow, "mark" | "onYou">[]): string {
  const is = (...marks: LedgerMark[]) => rows.filter((row) => marks.includes(row.mark));
  const waiting = is("waiting");
  const counts: [number, string][] = [
    [waiting.length, waiting.every((row) => row.onYou) ? "waiting on you" : "waiting"],
    [is("working", "part", "starting").length, "working"],
    [is("blocked").length, "blocked"],
    [is("done").length, "done"],
    [is("failed", "cancelled").length, "stopped"],
  ];
  return counts.filter(([count]) => count).map(([count, word]) => `${count} ${word}`).join(" · ");
}

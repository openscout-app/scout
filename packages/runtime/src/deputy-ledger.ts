import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { resolveOpenScoutHome } from "./support-paths.js";

/**
 * "Decided without you": an append-only record of what Scout decided in the
 * operator's place. It records the deputizations the runtime already performs;
 * it grants nothing and acts on nothing.
 *
 * Entries are never edited. A review is a second line that names the entry;
 * reads fold it into `reviewedAt`. The file is local to this host and is not
 * shared with peers.
 */
export const DEPUTY_LEDGER_KINDS = ["permission_deputy", "default_action"] as const;
export type DeputyLedgerKind = (typeof DEPUTY_LEDGER_KINDS)[number];

export type DeputyLedgerEntry = Readonly<{
  id: string;
  at: number;
  kind: DeputyLedgerKind;
  /** Who decided in the operator's place: the swarm lead, or the agent whose ask carried the default. */
  actorId: string;
  /** The record the decision settled: a permission request or an operator ask's invocation. */
  subjectId: string;
  flightId?: string;
  workId?: string;
  /** What was decided, as sent: `once`, `deny`, or the ask's default action. */
  decision: string;
  /** One sentence built from typed fields. */
  rationale: string;
  reversible: boolean;
  undoRef?: string;
  /** Set on read when the operator has acknowledged the entry. */
  reviewedAt?: number;
  reviewedBy?: string;
  reviewNote?: string;
}>;

export type DeputyLedgerInput = Omit<DeputyLedgerEntry, "id" | "at" | "reviewedAt" | "reviewedBy" | "reviewNote"> & {
  /** A stable id makes recording idempotent: a second record with the same id is ignored. */
  id?: string;
  at?: number;
};

const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/;
export const DeputyAckSchema = z.strictObject({
  // Validate before trimming so a leading or trailing control cannot disappear.
  note: z.string().refine(value => !CONTROL_CHARS.test(value)).trim().min(1).max(1024).optional(),
});

type Review = { at: number; by: string; note?: string };

type LedgerLine =
  | { type: "entry"; entry: DeputyLedgerEntry }
  | ({ type: "review"; id: string } & Review);

export type DeputyLedgerQuery = {
  since?: number;
  limit?: number;
  kind?: DeputyLedgerKind;
  /** Only entries the operator has not acknowledged. */
  unreviewed?: boolean;
};

export const DEPUTY_LEDGER_DEFAULT_LIMIT = 100;
export const DEPUTY_LEDGER_MAX_LIMIT = 1000;

export function deputyLedgerPath(): string {
  return join(resolveOpenScoutHome(), "logs", "deputy-ledger.jsonl");
}

export class DeputyLedgerError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export class DeputyLedger {
  readonly path: string;
  private readonly now: () => number;
  private readonly createId: () => string;

  constructor(options: { path?: string; now?: () => number; createId?: () => string } = {}) {
    this.path = options.path ?? deputyLedgerPath();
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? (() => `dwy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  }

  /** Appends one entry. Returns the stored entry, or the earlier one when the id was already recorded. */
  record(input: DeputyLedgerInput): DeputyLedgerEntry {
    if (!DEPUTY_LEDGER_KINDS.includes(input.kind)) throw new DeputyLedgerError(`unknown ledger kind ${String(input.kind)}`, 400);
    for (const field of ["actorId", "subjectId", "decision", "rationale"] as const) {
      if (typeof input[field] !== "string" || !input[field].trim()) throw new DeputyLedgerError(`${field} is required`, 400);
    }
    const id = input.id?.trim() || this.createId();
    const { entries, needsNewline } = this.read();
    const existing = entries.get(id);
    if (existing) return existing;
    const entry: DeputyLedgerEntry = Object.freeze({
      id,
      at: input.at ?? this.now(),
      kind: input.kind,
      actorId: input.actorId,
      subjectId: input.subjectId,
      ...(input.flightId ? { flightId: input.flightId } : {}),
      ...(input.workId ? { workId: input.workId } : {}),
      decision: input.decision,
      rationale: input.rationale,
      reversible: input.reversible,
      ...(input.undoRef ? { undoRef: input.undoRef } : {}),
    });
    this.append({ type: "entry", entry }, needsNewline);
    return entry;
  }

  /** Newest first. */
  list(query: DeputyLedgerQuery = {}): DeputyLedgerEntry[] {
    const { entries, reviews } = this.read();
    const limit = Math.min(Math.max(1, Math.floor(query.limit ?? DEPUTY_LEDGER_DEFAULT_LIMIT)), DEPUTY_LEDGER_MAX_LIMIT);
    return [...entries.values()]
      .map(entry => withReview(entry, reviews.get(entry.id)))
      .filter(entry => (query.since === undefined || entry.at >= query.since)
        && (!query.kind || entry.kind === query.kind)
        && (!query.unreviewed || entry.reviewedAt === undefined))
      .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
      .slice(0, limit);
  }

  get(id: string): DeputyLedgerEntry | undefined {
    const { entries, reviews } = this.read();
    const entry = entries.get(id);
    return entry ? withReview(entry, reviews.get(id)) : undefined;
  }

  /** Marks an entry reviewed by appending a review line. A second ack keeps the first. */
  ack(id: string, by: string, note?: string): DeputyLedgerEntry {
    const parsed = DeputyAckSchema.safeParse({ note });
    if (!parsed.success) throw new DeputyLedgerError("A review note must contain 1 to 1024 printable characters.", 400);
    const { entries, reviews, needsNewline } = this.read();
    const entry = entries.get(id);
    if (!entry) throw new DeputyLedgerError(`no ledger entry ${id}`, 404);
    const earlier = reviews.get(id);
    if (earlier) return withReview(entry, earlier);
    const review = { type: "review" as const, id, at: this.now(), by, ...parsed.data };
    this.append(review, needsNewline);
    return withReview(entry, review);
  }

  private append(line: LedgerLine, needsNewline: boolean): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, `${needsNewline ? "\n" : ""}${JSON.stringify(line)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  private read(): { needsNewline: boolean; entries: Map<string, DeputyLedgerEntry>; reviews: Map<string, Review> } {
    const entries = new Map<string, DeputyLedgerEntry>();
    const reviews = new Map<string, Review>();
    const text = existsSync(this.path) ? readFileSync(this.path, "utf8") : "";
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      let line: LedgerLine;
      try { line = JSON.parse(raw) as LedgerLine; } catch { continue; }
      if (line?.type === "entry" && line.entry && typeof line.entry.id === "string" && !entries.has(line.entry.id)) {
        entries.set(line.entry.id, Object.freeze(line.entry));
      } else if (line?.type === "review" && entries.has(line.id) && !reviews.has(line.id)
        && Number.isFinite(line.at) && typeof line.by === "string") {
        reviews.set(line.id, line);
      }
    }
    return { entries, reviews, needsNewline: text.length > 0 && !text.endsWith("\n") };
  }
}

function withReview(entry: DeputyLedgerEntry, review: Review | undefined): DeputyLedgerEntry {
  return review ? Object.freeze({
    ...entry, reviewedAt: review.at, reviewedBy: review.by,
    ...(typeof review.note === "string" ? { reviewNote: review.note } : {}),
  }) : entry;
}

/** A lapsed operator ask whose window applied its `defaultAction`. */
export function deputyLedgerEntryForDefaultAction(input: {
  invocationId: string;
  flightId: string;
  defaultAction: string;
  actorId: string;
  workId?: string;
  deadline?: number;
}): DeputyLedgerInput {
  const when = typeof input.deadline === "number" ? ` at ${new Date(input.deadline).toISOString()}` : "";
  return {
    id: `dwy-default-${input.invocationId}`,
    kind: "default_action",
    actorId: input.actorId,
    subjectId: input.invocationId,
    flightId: input.flightId,
    ...(input.workId ? { workId: input.workId } : {}),
    decision: input.defaultAction,
    rationale: `The answer window closed${when} with no answer, so the ask went ahead with its default.`,
    reversible: false,
  };
}

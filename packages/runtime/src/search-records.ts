import { existsSync } from "node:fs";
import { join } from "node:path";

import { openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";

/**
 * Text search over Scout records where they already live.
 *
 * This reads the runtime's own store on a read-only connection. It builds no
 * index and copies nothing: every hit is a pointer back to the record.
 */
export type ScoutRecordSearchKind = "ask" | "reply" | "message" | "decision" | "flight" | "show";

export const SCOUT_RECORD_SEARCH_KINDS: readonly ScoutRecordSearchKind[] = [
  "ask", "reply", "message", "decision", "flight", "show",
];

export type ScoutRecordSearchHit = {
  kind: ScoutRecordSearchKind;
  id: string;
  /** Epoch milliseconds of the record. */
  at: number;
  actor: string | null;
  snippet: string;
  conversationId?: string;
  flightId?: string;
  invocationId?: string;
  workId?: string;
};

export type ScoutRecordSearchOptions = {
  limit?: number;
  /** Only records at or after this epoch-millisecond time. */
  sinceMs?: number;
  kinds?: readonly ScoutRecordSearchKind[];
  /** Store file to read. Defaults to the current instance's store. */
  storePath?: string;
};

export type ScoutRecordSearchResult = {
  q: string;
  source: "records";
  /** `missing` when this instance has no record store yet. */
  store: "ok" | "missing";
  hitCount: number;
  hits: ScoutRecordSearchHit[];
};

export const SCOUT_RECORD_SEARCH_MAX_LIMIT = 200;
const SNIPPET_LENGTH = 200;
const MAX_PAGE_ROWS = 2_000;

type TableSpec = {
  table: string;
  columns: string;
  /** SQL text searched for every term. */
  haystack: string;
  /** SQL expression for the record time. */
  at: string;
  kinds: readonly ScoutRecordSearchKind[];
  toHit(row: Record<string, unknown>, data: Record<string, unknown>): Omit<ScoutRecordSearchHit, "snippet"> & { text?: unknown[] };
};

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A pointer may sit on the record or in its metadata. */
function pointer(data: Record<string, unknown>, ...keys: string[]): string | undefined {
  const metadata = record(data.metadata);
  for (const key of keys) {
    const found = text(data[key]) ?? text(metadata[key]);
    if (found) return found;
  }
  return undefined;
}

function pointers(data: Record<string, unknown>) {
  return {
    flightId: pointer(data, "flightId"),
    invocationId: pointer(data, "invocationId"),
    workId: pointer(data, "workId", "collaborationRecordId"),
  };
}

const TABLES: readonly TableSpec[] = [
  {
    table: "message",
    columns: "id, conversation_id, actor_id, body, reply_to_message_id, created_at AS at, data_json",
    haystack: "coalesce(body, '') || ' ' || data_json",
    at: "created_at",
    kinds: ["message", "reply"],
    toHit: (row, data) => ({
      kind: row.reply_to_message_id ? "reply" : "message",
      id: String(row.id),
      at: Number(row.at),
      actor: text(row.actor_id) ?? null,
      conversationId: text(row.conversation_id),
      ...pointers(data),
      text: [row.body],
    }),
  },
  {
    table: "invocation",
    columns: "id, conversation_id, requester_id, created_at AS at, data_json",
    haystack: "data_json",
    at: "created_at",
    kinds: ["ask"],
    toHit: (row, data) => ({
      kind: "ask",
      id: String(row.id),
      at: Number(row.at),
      actor: text(row.requester_id) ?? null,
      conversationId: text(row.conversation_id),
      ...pointers(data),
      invocationId: String(row.id),
      text: [data.task],
    }),
  },
  {
    table: "flight",
    columns: "id, invocation_id, target_actor_id, coalesce(completed_at, updated_at) AS at, data_json",
    haystack: "data_json",
    at: "coalesce(completed_at, updated_at)",
    kinds: ["flight"],
    toHit: (row, data) => ({
      kind: "flight",
      id: String(row.id),
      at: Number(row.at),
      actor: text(row.target_actor_id) ?? null,
      conversationId: pointer(data, "conversationId"),
      ...pointers(data),
      flightId: String(row.id),
      invocationId: text(row.invocation_id),
      text: [data.output, data.summary, data.error],
    }),
  },
  {
    table: "decision",
    columns: "id, conversation_id, flight_id, coalesce(decided_by, actor_id) AS actor, coalesce(decided_at, created_at) AS at, data_json",
    haystack: "data_json",
    at: "coalesce(decided_at, created_at)",
    kinds: ["decision"],
    toHit: (row, data) => ({
      kind: "decision",
      id: String(row.id),
      at: Number(row.at),
      actor: text(row.actor) ?? null,
      conversationId: text(row.conversation_id),
      ...pointers(data),
      flightId: text(row.flight_id) ?? pointer(data, "flightId"),
    }),
  },
  {
    table: "show",
    columns: "id, conversation_id, actor_id, title, created_at AS at, data_json",
    haystack: "title || ' ' || data_json",
    at: "created_at",
    kinds: ["show"],
    toHit: (row, data) => ({
      kind: "show",
      id: String(row.id),
      at: Number(row.at),
      actor: text(row.actor_id) ?? null,
      conversationId: text(row.conversation_id),
      ...pointers(data),
      text: [row.title],
    }),
  },
];

function searchTerms(q: string): string[] {
  return [...new Set(q.toLowerCase().split(/\s+/u).filter(Boolean))];
}

/** Every string value in a record, depth first. Keys are not searched. */
function stringValues(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 8 || out.length > 400) return out;
  if (typeof value === "string") {
    if (value) out.push(value);
  } else if (Array.isArray(value)) {
    for (const entry of value) stringValues(entry, out, depth + 1);
  } else if (value && typeof value === "object") {
    for (const entry of Object.values(value)) stringValues(entry, out, depth + 1);
  }
  return out;
}

function snippetAround(value: string, terms: readonly string[]): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  if (flat.length <= SNIPPET_LENGTH) return flat;
  const lower = flat.toLowerCase();
  const first = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, Math.min(first - 40, flat.length - SNIPPET_LENGTH));
  const end = Math.min(flat.length, start + SNIPPET_LENGTH);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

/** The snippet, or null when the terms only matched record structure. */
function matchSnippet(values: readonly string[], terms: readonly string[]): string | null {
  const lowered = values.map((value) => value.toLowerCase());
  if (!terms.every((term) => lowered.some((value) => value.includes(term)))) return null;
  const best = values.find((_, index) => terms.every((term) => lowered[index]!.includes(term)))
    ?? values.find((_, index) => terms.some((term) => lowered[index]!.includes(term)))!;
  return snippetAround(best, terms);
}

function parseData(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string") return {};
  try {
    return record(JSON.parse(raw));
  } catch {
    return {};
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 20;
  return Math.max(1, Math.min(Math.floor(limit), SCOUT_RECORD_SEARCH_MAX_LIMIT));
}

/** Where the current instance keeps its records. */
export function resolveScoutRecordStorePath(): string {
  return join(resolveOpenScoutSupportPaths().controlHome, "spine.sqlite");
}

function searchTable(
  db: ControlPlaneSqliteDatabase,
  spec: TableSpec,
  terms: readonly string[],
  kinds: ReadonlySet<ScoutRecordSearchKind>,
  sinceMs: number | undefined,
  limit: number,
): ScoutRecordSearchHit[] {
  // SQLite lower() only folds ASCII; a quoted term can also be escaped in
  // data_json. Use a bounded prefilter and verify every term on decoded values.
  const candidates = terms.filter(term => /^[\x21-\x7e]+$/.test(term) && !/["\\]/.test(term)).slice(0, 16);
  const where = candidates.map(() => `instr(lower(${spec.haystack}), ?) > 0`);
  const params: Array<string | number> = [...candidates];
  if (sinceMs !== undefined) {
    where.push(`${spec.at} >= ?`);
    params.push(sinceMs);
  }
  const hits: ScoutRecordSearchHit[] = [];
  let pageSize = Math.max(limit * 2, 50);
  let after: [at: number, id: string] | undefined;
  // Page newest first until this table has `limit` verified hits or runs out.
  // Each page seeks past the last row, and pages grow: messages, flights and
  // decisions have no index in this order, so each page reads the whole table.
  while (hits.length < limit) {
    const page = after ? [...where, `(${spec.at}, id) < (?, ?)`] : where;
    const rows = db
      .query<Record<string, unknown>>(
        `SELECT ${spec.columns} FROM ${spec.table} WHERE ${page.join(" AND ") || "1"} ORDER BY ${spec.at} DESC, id DESC LIMIT ?`,
      )
      .all(...params, ...(after ?? []), pageSize);
    for (const row of rows) {
      const data = parseData(row.data_json);
      const { text: preferred = [], ...hit } = spec.toHit(row, data);
      if (!kinds.has(hit.kind)) continue;
      const values = [...preferred.filter((value): value is string => typeof value === "string" && value.length > 0), ...stringValues(data)];
      const snippet = matchSnippet(values, terms);
      if (snippet === null) continue;
      hits.push({ ...hit, snippet });
      if (hits.length >= limit) break;
    }
    if (rows.length < pageSize) break;
    const last = rows[rows.length - 1]!;
    after = [Number(last.at), String(last.id)];
    pageSize = Math.min(pageSize * 2, MAX_PAGE_ROWS);
  }
  return hits;
}

/**
 * Find Scout records whose text holds every term of `q`, newest first.
 * Read-only: a missing store or a store without a given table yields no hits.
 */
export function searchScoutRecords(q: string, options: ScoutRecordSearchOptions = {}): ScoutRecordSearchResult {
  const storePath = options.storePath ?? resolveScoutRecordStorePath();
  const terms = searchTerms(q);
  const empty = (store: "ok" | "missing"): ScoutRecordSearchResult => ({ q, source: "records", store, hitCount: 0, hits: [] });
  if (!existsSync(storePath)) return empty("missing");
  if (terms.length === 0) return empty("ok");

  const limit = clampLimit(options.limit);
  const kinds = new Set(options.kinds?.length ? options.kinds : SCOUT_RECORD_SEARCH_KINDS);
  const db = openRuntimeSqliteDatabase(storePath, { readonly: true });
  try {
    const hits: ScoutRecordSearchHit[] = [];
    for (const spec of TABLES) {
      if (!spec.kinds.some((kind) => kinds.has(kind))) continue;
      const present = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(spec.table);
      if (!present) continue;
      hits.push(...searchTable(db, spec, terms, kinds, options.sinceMs, limit));
    }
    hits.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const page = hits.slice(0, limit).map((hit) => {
      const compact = { ...hit };
      for (const key of Object.keys(compact) as Array<keyof ScoutRecordSearchHit>) {
        if (compact[key] === undefined) delete compact[key];
      }
      return compact;
    });
    return { q, source: "records", store: "ok", hitCount: page.length, hits: page };
  } finally {
    db.close?.();
  }
}

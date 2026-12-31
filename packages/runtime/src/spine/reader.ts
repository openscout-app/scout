import { SPINE_ACCEPTANCE_HOLDERS_SQL } from "./receipt-compaction.js";
import { openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import type { SpineBlobStore } from "./blobs.js";
import {
  applySpineReaderPragmas,
  preflightSpineSchemaVersion,
  readSpineHead,
  SPINE_SHADOW_WATERMARK_OP,
  SPINE_SHADOW_WATERMARK_READ_SQL,
  SPINE_SHADOW_WATERMARK_REQUESTER,
} from "./schema.js";
import {
  assertCanonicalIdemPrefix,
  SPINE_DEFAULT_LIMIT,
  SPINE_DEFAULT_PAGE_BYTES,
  SPINE_INLINE_BODY_LIMIT_BYTES,
  SPINE_MAX_LIMIT,
  SPINE_MAX_PAGE_BYTES,
  requireSpineValue,
  SpineError,
  splitMemberCompositeId,
  type SpineBlobRef,
  type SpineChangesOptions,
  type SpineChangesResult,
  type SpineCollection,
  type SpineCommand,
  type SpineHead,
  type SpineListOptions,
  type SpineListResult,
  type SpineLogOp,
  type SpinePointResult,
  type SpineRecordObject,
} from "./types.js";
import { changesPageJson, SpineWireChange, type SpineWirePage } from "./wire-change.js";

const MAX_SAFE_SQLITE_INT = 9007199254740991;
const DEFAULT_POOL_SIZE = 2;
/** Shared change pages kept for the current head. Each holds at most SPINE_MAX_PAGE_BYTES of JSON. */
const MAX_SHARED_WIRE_PAGES = 4;

export const SPINE_CHANGES_LOG_SQL = "SELECT seq, ts, coll, id, rev, op FROM log WHERE seq > ?1 ORDER BY seq ASC LIMIT ?2";
export const SPINE_HAS_RECEIPT_SQL =
  "SELECT 1 AS found FROM request_receipt WHERE requester_id = ?1 AND operation = ?2 AND request_id = ?3 LIMIT 1";
export const SPINE_CONVERSATION_PARTICIPANTS_PAGE_SQL =
  "SELECT id, created_at, updated_at, json_extract(data_json, '$.participantIds') AS participant_ids_json FROM conversation WHERE id > ?1 ORDER BY id ASC LIMIT ?2";
export const SPINE_MEMBER_ACTORS_BY_CONV_PAGE_SQL =
  "SELECT actor_id FROM member WHERE conversation_id = ?1 AND actor_id > ?2 ORDER BY actor_id ASC LIMIT ?3";
export { SPINE_SHADOW_WATERMARK_READ_SQL };
export const SPINE_LATEST_ENDPOINT_SQL = "SELECT data_json FROM endpoint WHERE actor_id = ? ORDER BY updated_at DESC, id ASC LIMIT 1";
export const SPINE_POINT_MESSAGE_SQL = "SELECT body_ref_only, body_blob_sha256, body_bytes, data_json FROM message WHERE id = ?1";
export const SPINE_POINT_MEMBER_SQL = "SELECT data_json FROM member WHERE conversation_id = ?1 AND actor_id = ?2";
export const SPINE_POINT_CONVERSATION_SQL =
  "SELECT id, last_seq, last_message_id, last_message_at, message_count, preview_text, data_json FROM conversation WHERE id = ?1";

export function spinePointByIdSql(collection: Exclude<SpineCollection, "member" | "conversation" | "message">): string {
  return `SELECT ${collection === "work" ? "rev, " : ""}data_json FROM ${collection} WHERE id = ?1`;
}

/** Primary-key reads of a JSON array of ids, one statement for the whole batch. */
export function spineManyByIdSql(collection: Exclude<SpineCollection, "member" | "message" | "work">): string {
  return `SELECT id, data_json FROM ${collection} WHERE id IN (SELECT value FROM json_each(?1))`;
}

export function spinePresentIdsSql(collection: "actor" | "endpoint"): string {
  return `SELECT id FROM ${collection} WHERE id IN (SELECT value FROM json_each(?1))`;
}

export const SPINE_MEMBERS_OF_CONVERSATIONS_SQL =
  "SELECT data_json FROM member WHERE conversation_id IN (SELECT value FROM json_each(?1))";

export function encodeSpineCursorForAudit(tuple: readonly (string | number)[]): string {
  return encodeCursor([...tuple]);
}

export type SpineReaderPoolOptions = {
  dbPath: string;
  blobs: SpineBlobStore;
  poolSize?: number;
  inlineBodyLimitBytes?: number;
  sharedMemoryDb?: ControlPlaneSqliteDatabase;
};

export type SpineExplainRow = { id: number; parent: number; notused: number; detail: string };
export type SpineVdbeRow = { addr: number; opcode: string; p1?: number; p2?: number; p3?: number; p4?: string; p5?: number };

export type ExplainAuditFinding = {
  passed: boolean;
  violations: string[];
  details: string[];
};

/**
 * Audits an EXPLAIN QUERY PLAN result with optional VDBE bytecode verification:
 * rejects SCAN (allowing exact `SCAN CONSTANT ROW` ONLY when VDBE `EXPLAIN` proves
 * 0 `OpenRead` opcodes, so spoofed table aliases like `AS "constant row"` fail),
 * USE TEMP B-TREE, and AUTOMATIC ... INDEX.
 */
export function auditExplainPlan(
  rows: readonly SpineExplainRow[],
  vdbeRows?: readonly SpineVdbeRow[],
): ExplainAuditFinding {
  const details = rows.map((r) => r.detail);
  const violations: string[] = [];
  const hasOpenRead = vdbeRows ? vdbeRows.some((op) => op.opcode === "OpenRead") : true;
  for (const detail of details) {
    if (/\bSCAN\b/i.test(detail)) {
      const isPureConstantRow = /^SCAN CONSTANT ROW$/i.test(detail.trim()) && vdbeRows !== undefined && !hasOpenRead;
      if (!isPureConstantRow) {
        violations.push(`forbidden SCAN: ${detail}`);
      }
    }
    if (/\bUSE TEMP B-TREE\b/i.test(detail)) violations.push(`forbidden USE TEMP B-TREE: ${detail}`);
    if (/\bAUTOMATIC\b.*\bINDEX\b/i.test(detail)) violations.push(`forbidden AUTOMATIC INDEX: ${detail}`);
  }
  return { passed: violations.length === 0, violations, details };
}

type CursorTuple = (string | number)[];
type BuiltQuery = {
  sql: string;
  params: (string | number)[];
  cursorTuple: (row: Record<string, unknown>) => CursorTuple;
  hydrateRow: (row: Record<string, unknown>) => SpineRecordObject;
};

function encodeCursor(tuple: CursorTuple): string {
  return Buffer.from(JSON.stringify(tuple), "utf8").toString("base64url");
}

/** Exact wire size for a list page, before its records have to be materialized. */
export function listEnvelopeBytes(collection: SpineCollection, head: SpineHead) {
  const last = Buffer.byteLength(JSON.stringify({ collection, items: [], nextCursor: null, hasMore: false, head }));
  const more = Buffer.byteLength(JSON.stringify({ collection, items: [], nextCursor: "", hasMore: true, head }));
  return (payloadBytes: number, next: CursorTuple | null) =>
    payloadBytes + (next === null ? last : more + Buffer.byteLength(encodeCursor(next)));
}

function decodeCursor(raw: string, expectedLength: number): CursorTuple {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== expectedLength) throw new Error("len");
    for (const item of parsed) {
      if (typeof item !== "string" && typeof item !== "number") throw new Error("type");
    }
    return parsed as CursorTuple;
  } catch {
    throw new SpineError(400, "invalid_cursor", "Malformed keyset pagination cursor.");
  }
}

// One lookahead distinguishes the terminal envelope (null cursor) from a
// paginated one. Breaking out of the loop closes the underlying SQLite iterator.
function* pageRows(rows: Iterable<Record<string, unknown>>) {
  let previous: Record<string, unknown> | undefined;
  for (const row of rows) {
    if (previous) yield { row: previous, isTerminal: false };
    previous = row;
  }
  if (previous) yield { row: previous, isTerminal: true };
}

function clampLimit(limit?: number): number {
  if (limit === undefined) return SPINE_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) throw new SpineError(400, "invalid_cursor", "limit must be a positive integer.");
  return Math.min(limit, SPINE_MAX_LIMIT);
}

function clampMaxBytes(maxBytes?: number): number {
  if (maxBytes === undefined) return SPINE_DEFAULT_PAGE_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes < 512) throw new SpineError(400, "invalid_cursor", "maxBytes must be at least 512.");
  return Math.min(Math.floor(maxBytes), SPINE_MAX_PAGE_BYTES);
}

function cleanFilter(filter: Record<string, unknown> = {}): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") out[key] = value;
    else throw new SpineError(400, "unindexed_filter", `Unsupported filter value for "${key}".`, { filterKey: key });
  }
  return out;
}

function assertAllowed(collection: SpineCollection, filter: Record<string, unknown>, allowed: readonly string[]): void {
  const set = new Set(allowed);
  for (const key of Object.keys(filter)) {
    if (!set.has(key)) {
      throw new SpineError(400, "unindexed_filter", `Filter "${key}" is not indexed on "${collection}".`, {
        collection, filterKey: key, allowedFilters: allowed,
      });
    }
  }
}

function rejectCombo(collection: SpineCollection, keys: readonly string[]): never {
  throw new SpineError(400, "unindexed_filter", `Filter combination [${keys.join(", ")}] is not indexed on "${collection}".`, {
    collection, filterKeys: keys,
  });
}

const parseDataJson = (row: Record<string, unknown>): SpineRecordObject => JSON.parse(row.data_json as string) as SpineRecordObject;

export type SpineRecoveryQueue = "terminalReport" | "resultReply" | "promotion" | "peer" | "agent";
export type SpineRecoveryKey = { updatedAt: number; id: string };
export type SpineRecoveryRow = SpineRecoveryKey & { record: SpineRecordObject };
export type SpineRecoveryPageOptions = {
  order: "asc" | "desc";
  limit: number;
  after?: SpineRecoveryKey;
  through?: SpineRecoveryKey;
};
export const SPINE_RECOVERY_PAGE_MAX = 1000;

// Internal recovery queues use partial indexes. Keep predicates identical to
// schema.ts: INDEXED BY below names each index, and SQLite refuses the query
// if the predicate no longer implies the index's WHERE clause.
const SPINE_RECOVERY_INDEXES: Record<SpineRecoveryQueue, string> = {
  terminalReport: "idx_flight_recover_terminalReport",
  resultReply: "idx_flight_recover_resultReply",
  promotion: "idx_flight_recover_promotion",
  agent: "idx_delivery_agent",
  peer: "idx_delivery_peer",
};
const SPINE_RECOVERY_PREDICATES: Record<SpineRecoveryQueue, string> = {
  terminalReport: "json_extract(data_json, '$.metadata.terminalReport.status') = 'pending'",
  resultReply: "json_extract(data_json, '$.metadata.resultReply.status') = 'pending'",
  promotion: "(json_extract(data_json, '$.metadata.workPromotion.status') = 'pending' OR json_extract(data_json, '$.metadata.workPromotionPending') = 1)",
  agent: "json_extract(data_json, '$.targetKind') = 'agent'",
  peer: "transport = 'peer_broker'",
};

/** The SQL and parameters for one recovery page. */
export function spineRecoveryPageQuery(
  queue: SpineRecoveryQueue,
  state: string,
  options: SpineRecoveryPageOptions,
): { sql: string; params: Array<string | number> } {
  const table = queue === "peer" || queue === "agent" ? "delivery" : "flight";
  const column = table === "delivery" ? "status" : "state";
  const asc = options.order === "asc";
  const where = [`${column} = ?1`, SPINE_RECOVERY_PREDICATES[queue]];
  const params: Array<string | number> = [state];
  if (options.after) {
    params.push(options.after.updatedAt, options.after.id);
    where.push(`(updated_at, id) ${asc ? ">" : "<"} (?${params.length - 1}, ?${params.length})`);
  }
  if (options.through) {
    params.push(options.through.updatedAt, options.through.id);
    where.push(`(updated_at, id) ${asc ? "<=" : ">="} (?${params.length - 1}, ?${params.length})`);
  }
  params.push(Math.max(1, Math.min(SPINE_RECOVERY_PAGE_MAX, Math.floor(options.limit))));
  const direction = asc ? "ASC" : "DESC";
  return {
    sql: `SELECT id, updated_at, data_json FROM ${table} INDEXED BY ${SPINE_RECOVERY_INDEXES[queue]} WHERE ${where.join(" AND ")}
    ORDER BY updated_at ${direction}, id ${direction} LIMIT ?${params.length}`,
    params,
  };
}

function hydrateWorkRow(row: Record<string, unknown>): SpineRecordObject {
  return { ...parseDataJson(row), rev: row.rev as number };
}

function projectEdges(db: ControlPlaneSqliteDatabase, coll: SpineCollection, record: SpineRecordObject) {
  if (coll !== "work") return record;
  const edges = { needs: [] as string[], feedsBackTo: [] as string[] };
  for (const edge of db.query<{ kind: keyof typeof edges; target_id: string }>(
    "SELECT kind,target_id FROM work_edge WHERE source_id = ?1 ORDER BY kind,target_id",
  ).all(String(record.id))) edges[edge.kind].push(edge.target_id);
  return { ...record, ...edges };
}

function hydrateConversationRow(row: Record<string, unknown>): SpineRecordObject {
  return {
    ...parseDataJson(row),
    lastSeq: row.last_seq as number,
    lastMessageId: (row.last_message_id as string | null) ?? null,
    lastMessageAt: row.last_message_at as number,
    messageCount: row.message_count as number,
    previewText: (row.preview_text as string | null) ?? null,
  };
}

function ascIdQuery(
  table: string,
  eqCols: readonly string[],
  eqVals: readonly (string | number)[],
  before: string | null | undefined,
  fetchLimit: number,
  columns = "id, data_json",
  hydrateRow = parseDataJson,
): BuiltQuery {
  const afterId = before ? (decodeCursor(before, 1) as [string])[0] : null;
  const clauses = eqCols.map((c, i) => `${c} = ?${i + 1}`);
  const params: (string | number)[] = [...eqVals];
  if (afterId !== null) {
    params.push(afterId);
    clauses.push(`id > ?${params.length}`);
  } else {
    clauses.push(`id >= ''`);
  }
  params.push(fetchLimit);
  return {
    sql: `SELECT ${columns} FROM ${table} WHERE ${clauses.join(" AND ")} ORDER BY id ASC LIMIT ?${params.length}`,
    params,
    cursorTuple: (r) => [r.id as string],
    hydrateRow,
  };
}

function descTupleQuery(
  table: string,
  selectCols: string,
  sortCol: string,
  eqCols: readonly string[],
  eqVals: readonly (string | number)[],
  before: string | null | undefined,
  fetchLimit: number,
  hydrateRow: (row: Record<string, unknown>) => SpineRecordObject = parseDataJson,
  partialPredicate?: string,
): BuiltQuery {
  const cursor = before ? (decodeCursor(before, 2) as [number, string]) : null;
  const clauses = eqCols.map((c, i) => `${c} = ?${i + 1}`);
  const params: (string | number)[] = [...eqVals];
  if (partialPredicate) clauses.push(partialPredicate);
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    clauses.push(`(${sortCol}, id) < (?${params.length - 1}, ?${params.length})`);
  } else {
    clauses.push(`${sortCol} <= ${MAX_SAFE_SQLITE_INT}`);
  }
  params.push(fetchLimit);
  return {
    sql: `SELECT ${selectCols} FROM ${table} WHERE ${clauses.join(" AND ")} ORDER BY ${sortCol} DESC, id DESC LIMIT ?${params.length}`,
    params,
    cursorTuple: (r) => [(r[sortCol] as number | null) ?? 0, r.id as string],
    hydrateRow,
  };
}

/**
 * Builds a strictly index-backed SQL query for R2 list reads.
 * Rejects any unindexed key or unindexed combination with 400 unindexed_filter.
 * Every accepted query executes with 0 SCAN, 0 USE TEMP B-TREE, and 0 AUTOMATIC INDEX.
 */
export function buildIndexedListQuery(
  collection: SpineCollection,
  rawFilter: Record<string, unknown>,
  before: string | null | undefined,
  fetchLimit: number,
): BuiltQuery {
  const f = cleanFilter(rawFilter);
  const keys = Object.keys(f).sort();

  switch (collection) {
    case "node":
      assertAllowed(collection, f, []);
      return ascIdQuery("node", [], [], before, fetchLimit);

    case "actor": {
      assertAllowed(collection, f, ["kind", "handle", "authorityNodeId"]);
      if (keys.length > 1) rejectCombo(collection, keys);
      const colMap: Record<string, string> = { kind: "kind", handle: "handle", authorityNodeId: "authority_node_id" };
      const k = keys[0];
      return k
        ? ascIdQuery("actor", [colMap[k]], [String(f[k])], before, fetchLimit)
        : ascIdQuery("actor", [], [], before, fetchLimit);
    }

    case "endpoint": {
      assertAllowed(collection, f, ["actorId", "nodeId", "state", "expiredBefore"]);
      if (keys.length > 1) rejectCombo(collection, keys);
      if (f.expiredBefore !== undefined) {
        const cutoff = Number(f.expiredBefore);
        if (!Number.isFinite(cutoff)) throw new SpineError(400, "invalid_cursor", "expiredBefore must be finite.");
        const cur = before ? (decodeCursor(before, 2) as [number, string]) : null;
        return {
          sql: cur
            ? "SELECT id, lease_until, data_json FROM endpoint WHERE lease_until IS NOT NULL AND lease_until <= ?1 AND (lease_until, id) > (?2, ?3) ORDER BY lease_until ASC, id ASC LIMIT ?4"
            : "SELECT id, lease_until, data_json FROM endpoint WHERE lease_until IS NOT NULL AND lease_until <= ?1 ORDER BY lease_until ASC, id ASC LIMIT ?2",
          params: cur ? [cutoff, cur[0], cur[1], fetchLimit] : [cutoff, fetchLimit],
          cursorTuple: (r) => [r.lease_until as number, r.id as string],
          hydrateRow: parseDataJson,
        };
      }
      const colMap: Record<string, string> = { actorId: "actor_id", nodeId: "node_id", state: "state" };
      const k = keys[0];
      return k
        ? ascIdQuery("endpoint", [colMap[k]], [String(f[k])], before, fetchLimit)
        : ascIdQuery("endpoint", [], [], before, fetchLimit);
    }

    case "conversation": {
      assertAllowed(collection, f, ["kind"]);
      const cols = "id, last_seq, last_message_id, last_message_at, message_count, preview_text, data_json";
      return f.kind !== undefined
        ? descTupleQuery("conversation", cols, "last_seq", ["kind"], [String(f.kind)], before, fetchLimit, hydrateConversationRow)
        : descTupleQuery("conversation", cols, "last_seq", [], [], before, fetchLimit, hydrateConversationRow);
    }

    case "member": {
      assertAllowed(collection, f, ["conversationId", "actorId"]);
      if (f.conversationId !== undefined && f.actorId !== undefined) {
        return {
          sql: "SELECT conversation_id, actor_id, data_json FROM member WHERE conversation_id = ?1 AND actor_id = ?2 LIMIT 1",
          params: [String(f.conversationId), String(f.actorId)],
          cursorTuple: (r) => [r.conversation_id as string, r.actor_id as string],
          hydrateRow: parseDataJson,
        };
      }
      if (f.conversationId !== undefined || f.actorId !== undefined) {
        const byConv = f.conversationId !== undefined;
        const eqCol = byConv ? "conversation_id" : "actor_id";
        const ordCol = byConv ? "actor_id" : "conversation_id";
        const after = before ? (decodeCursor(before, 1) as [string])[0] : null;
        return {
          sql: after !== null
            ? `SELECT conversation_id, actor_id, data_json FROM member WHERE ${eqCol} = ?1 AND ${ordCol} > ?2 ORDER BY ${ordCol} ASC LIMIT ?3`
            : `SELECT conversation_id, actor_id, data_json FROM member WHERE ${eqCol} = ?1 AND ${ordCol} >= '' ORDER BY ${ordCol} ASC LIMIT ?2`,
          params: after !== null
            ? [String(byConv ? f.conversationId : f.actorId), after, fetchLimit]
            : [String(byConv ? f.conversationId : f.actorId), fetchLimit],
          cursorTuple: (r) => [r[ordCol] as string],
          hydrateRow: parseDataJson,
        };
      }
      const cur = before ? (decodeCursor(before, 2) as [string, string]) : null;
      return {
        sql: cur
          ? "SELECT conversation_id, actor_id, data_json FROM member WHERE (conversation_id, actor_id) > (?1, ?2) ORDER BY conversation_id ASC, actor_id ASC LIMIT ?3"
          : "SELECT conversation_id, actor_id, data_json FROM member WHERE conversation_id >= '' ORDER BY conversation_id ASC, actor_id ASC LIMIT ?1",
        params: cur ? [cur[0], cur[1], fetchLimit] : [fetchLimit],
        cursorTuple: (r) => [r.conversation_id as string, r.actor_id as string],
        hydrateRow: parseDataJson,
      };
    }

    case "message": {
      assertAllowed(collection, f, ["conversationId", "actorId"]);
      if (keys.length > 1) rejectCombo(collection, keys);
      if (f.conversationId !== undefined || f.actorId !== undefined) {
        const col = f.conversationId !== undefined ? "conversation_id" : "actor_id";
        const val = String(f.conversationId ?? f.actorId);
        const cur = before ? (decodeCursor(before, 1) as [number])[0] : null;
        return {
          sql: cur !== null
            ? `SELECT seq, data_json FROM message WHERE ${col} = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3`
            : `SELECT seq, data_json FROM message WHERE ${col} = ?1 AND seq <= ${MAX_SAFE_SQLITE_INT} ORDER BY seq DESC LIMIT ?2`,
          params: cur !== null ? [val, cur, fetchLimit] : [val, fetchLimit],
          cursorTuple: (r) => [r.seq as number],
          hydrateRow: parseDataJson,
        };
      }
      const cur = before ? (decodeCursor(before, 2) as [string, number]) : null;
      return {
        sql: cur
          ? "SELECT conversation_id, seq, data_json FROM message WHERE (conversation_id, seq) > (?1, ?2) ORDER BY conversation_id ASC, seq ASC LIMIT ?3"
          : "SELECT conversation_id, seq, data_json FROM message WHERE conversation_id >= '' ORDER BY conversation_id ASC, seq ASC LIMIT ?1",
        params: cur ? [cur[0], cur[1], fetchLimit] : [fetchLimit],
        cursorTuple: (r) => [r.conversation_id as string, r.seq as number],
        hydrateRow: parseDataJson,
      };
    }

    case "invocation": {
      assertAllowed(collection, f, ["requesterId", "targetActorId", "parentId", "conversationId"]);
      if (keys.length > 1) rejectCombo(collection, keys);
      const colMap: Record<string, string> = {
        requesterId: "requester_id", targetActorId: "target_actor_id", parentId: "parent_id", conversationId: "conversation_id",
      };
      const k = keys[0];
      return descTupleQuery(
        "invocation", "id, created_at, data_json", "created_at",
        k ? [colMap[k]] : [], k ? [String(f[k])] : [], before, fetchLimit,
      );
    }

    case "flight": {
      assertAllowed(collection, f, ["invocationId", "state", "targetActorId"]);
      if (f.invocationId !== undefined) {
        if (keys.length > 1) rejectCombo(collection, keys);
        return descTupleQuery("flight", "id, generation, data_json", "generation", ["invocation_id"], [String(f.invocationId)], before, fetchLimit);
      }
      const eqCols: string[] = [];
      const eqVals: string[] = [];
      if (f.targetActorId !== undefined) { eqCols.push("target_actor_id"); eqVals.push(String(f.targetActorId)); }
      if (f.state !== undefined) { eqCols.push("state"); eqVals.push(String(f.state)); }
      return descTupleQuery("flight", "id, updated_at, data_json", "updated_at", eqCols, eqVals, before, fetchLimit);
    }

    case "delivery": {
      assertAllowed(collection, f, ["targetId", "status", "invocationId", "messageId"]);
      if (keys.length === 0) {
        return descTupleQuery("delivery", "id, updated_at, data_json", "updated_at", [], [], before, fetchLimit);
      }
      if (keys.length === 1 && f.invocationId !== undefined) {
        return ascIdQuery("delivery", ["invocation_id"], [String(f.invocationId)], before, fetchLimit);
      }
      if (keys.length === 1 && f.messageId !== undefined) {
        return ascIdQuery("delivery", ["message_id"], [String(f.messageId)], before, fetchLimit);
      }
      if (keys.length === 1 && f.status !== undefined) {
        return descTupleQuery("delivery", "id, updated_at, data_json", "updated_at", ["status"], [String(f.status)], before, fetchLimit);
      }
      if (keys.length === 1 && f.targetId !== undefined) {
        return descTupleQuery("delivery", "id, updated_at, data_json", "updated_at", ["target_id"], [String(f.targetId)], before, fetchLimit);
      }
      if (keys.length === 2 && f.targetId !== undefined && f.status !== undefined) {
        return descTupleQuery("delivery", "id, updated_at, data_json", "updated_at", ["target_id", "status"], [String(f.targetId), String(f.status)], before, fetchLimit);
      }
      rejectCombo(collection, keys);
    }

    case "decision": {
      assertAllowed(collection, f, ["status", "flightId", "decidedWithoutOperator"]);
      if (keys.length > 1) rejectCombo(collection, keys);
      if (f.decidedWithoutOperator !== undefined) {
        const flag = f.decidedWithoutOperator === true || f.decidedWithoutOperator === "true" || f.decidedWithoutOperator === "1" || f.decidedWithoutOperator === 1 ? 1 : 0;
        return descTupleQuery("decision", "id, decided_at, data_json", "decided_at", ["decided_without_operator"], [flag], before, fetchLimit);
      }
      const colMap: Record<string, string> = { status: "status", flightId: "flight_id" };
      const k = keys[0];
      return descTupleQuery(
        "decision", "id, created_at, data_json", "created_at",
        k ? [colMap[k]] : [], k ? [String(f[k])] : [], before, fetchLimit,
      );
    }

    case "grant": {
      assertAllowed(collection, f, ["subjectId", "kind", "status"]);
      if (keys.length === 0) return ascIdQuery("grant", [], [], before, fetchLimit);
      if (keys.length === 1 && f.subjectId !== undefined) return ascIdQuery("grant", ["subject_id"], [String(f.subjectId)], before, fetchLimit);
      if (keys.length === 1 && f.status !== undefined) return ascIdQuery("grant", ["status"], [String(f.status)], before, fetchLimit);
      if (keys.length === 2 && f.subjectId !== undefined && f.status !== undefined) {
        return ascIdQuery("grant", ["subject_id", "status"], [String(f.subjectId), String(f.status)], before, fetchLimit);
      }
      if (keys.length === 2 && f.kind !== undefined && f.status !== undefined) {
        return ascIdQuery("grant", ["kind", "status"], [String(f.kind), String(f.status)], before, fetchLimit);
      }
      rejectCombo(collection, keys);
    }

    case "work":
    case "work_event": {
      const work = collection === "work";
      assertAllowed(collection, f, work ? ["status", "conversationId", "projectId"] : ["workId"]);
      if (keys.length > 1) rejectCombo(collection, keys);
      const key = keys[0];
      const column = key === "projectId" ? "project_id" : key === "conversationId" ? "conversation_id" : key === "workId" ? "work_id" : "status";
      const sort = work ? "updated_at" : "created_at";
      return descTupleQuery(collection, `id, ${sort}, rev, data_json`, sort,
        key ? [column] : [], key ? [String(f[key])] : [], before, fetchLimit, work ? hydrateWorkRow : parseDataJson,
        key === "conversationId" || key === "projectId" ? `${column} IS NOT NULL` : undefined);
    }
    case "show":
      assertAllowed(collection, f, ["conversationId"]);
      return descTupleQuery(
        "show", "id, created_at, data_json", "created_at",
        f.conversationId !== undefined ? ["conversation_id"] : [],
        f.conversationId !== undefined ? [String(f.conversationId)] : [],
        before, fetchLimit,
      );

    case "quota_observation":
      assertAllowed(collection, f, ["providerId"]);
      return descTupleQuery(
        "quota_observation", "id, observed_at, data_json", "observed_at",
        f.providerId !== undefined ? ["provider_id"] : [],
        f.providerId !== undefined ? [String(f.providerId)] : [],
        before, fetchLimit,
      );
  }
}

/**
 * Pooled query_only=ON indexed readers implementing R1–R4.
 * Every read captures head (Scout-Seq, Scout-Store) and data in the same SQLite read transaction.
 */
export class SpineReaderPool {
  private readonly readers: ControlPlaneSqliteDatabase[];
  private readonly ownsHandles: boolean;
  private readonly inlineBodyLimitBytes: number;
  readonly blobs: SpineBlobStore;
  private nextIndex = 0;
  private closed = false;
  private readonly wirePages = new Map<string, SpineWirePage>();
  private wirePagesAt = "";

  constructor(options: SpineReaderPoolOptions) {
    this.blobs = options.blobs;
    this.inlineBodyLimitBytes = options.inlineBodyLimitBytes ?? SPINE_INLINE_BODY_LIMIT_BYTES;

    if (options.dbPath === ":memory:" && options.sharedMemoryDb) {
      this.readers = [options.sharedMemoryDb];
      this.ownsHandles = false;
      return;
    }

    const size = Math.max(1, options.poolSize ?? DEFAULT_POOL_SIZE);
    const opened: ControlPlaneSqliteDatabase[] = [];
    try {
      for (let i = 0; i < size; i += 1) {
        const db = openRuntimeSqliteDatabase(options.dbPath, { readonly: true });
        try {
          preflightSpineSchemaVersion(db);
          applySpineReaderPragmas(db);
        } catch (error) {
          try { db.close?.(); } catch {}
          throw error;
        }
        opened.push(db);
      }
    } catch (error) {
      for (const db of opened) {
        try { db.close?.(); } catch {}
      }
      throw error;
    }
    this.readers = opened;
    this.ownsHandles = true;
  }

  /**
   * @internal One read transaction on a `query_only` handle, for in-process
   * read models that own their indexed SQL (coordination reads).
   */
  readInternal<T>(fn: (db: ControlPlaneSqliteDatabase) => T): T {
    return this.withReadTx(fn);
  }

  shrinkMemory(): void {
    this.wirePages.clear();
    for (const db of this.readers) db.exec("PRAGMA shrink_memory");
  }

  visibilityEpoch(): number {
    return this.withReadTx(db => requireSpineValue(db.query<{ visibility_epoch: number }>(
      "SELECT visibility_epoch FROM store_meta WHERE singleton = 1",
    ).get(), "store metadata").visibility_epoch);
  }

  head(): SpineHead {
    return this.withReadTx((db) => readSpineHead(db));
  }

  hasReceipt(operation: SpineCommand["op"], idem: string, requesterId?: string): boolean {
    const receiptRequester = requesterId !== undefined ? `r:${requesterId.trim()}` : "anon";
    const idemKey = idem.trim();
    return this.withReadTx((db) => {
      const row = db.query<{ found: number }>(SPINE_HAS_RECEIPT_SQL).get(receiptRequester, operation, idemKey);
      return row !== null && row !== undefined;
    });
  }

  getShadowWatermark(idemPrefix: string): number | null {
    const key = assertCanonicalIdemPrefix(idemPrefix, "idemPrefix");
    return this.withReadTx((db) => {
      const row = db.query<{ seq: number }>(SPINE_SHADOW_WATERMARK_READ_SQL).get(
        SPINE_SHADOW_WATERMARK_REQUESTER,
        SPINE_SHADOW_WATERMARK_OP,
        key,
      );
      return row ? row.seq : null;
    });
  }

  /**
   * @internal PK-indexed keyset page of minimal conversation participant metadata for internal
   * shadow reconciliation. Bypasses the public HTTP wire byte cap so >128 KiB legacy records
   * never block startup or replay reconciliation.
   */
  listConversationParticipantsPage(
    afterId = "",
    limit = SPINE_MAX_LIMIT,
  ): Array<{ id: string; createdAt: number; updatedAt: number; participantIds: string[] }> {
    const pageLimit = clampLimit(limit);
    return this.withReadTx((db) => {
      const rows = db.query<{
        id: string;
        created_at: number;
        updated_at: number;
        participant_ids_json: string | null;
      }>(SPINE_CONVERSATION_PARTICIPANTS_PAGE_SQL).all(afterId, pageLimit);
      return rows.map((row) => {
        const participantIds: string[] = [];
        if (typeof row.participant_ids_json === "string") {
          try {
            const parsed = JSON.parse(row.participant_ids_json) as unknown;
            if (Array.isArray(parsed)) {
              for (const item of parsed) {
                if (typeof item === "string" && item.trim().length > 0) {
                  participantIds.push(item);
                }
              }
            }
          } catch {}
        }
        return {
          id: row.id,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          participantIds,
        };
      });
    });
  }

  /**
   * @internal PK-indexed covering keyset page of member `actor_id`s for one conversation.
   * Bypasses the public HTTP wire byte cap for internal shadow membership diffing.
   */
  listMemberActorIdsPage(
    conversationId: string,
    afterActorId = "",
    limit = SPINE_MAX_LIMIT,
  ): string[] {
    const pageLimit = clampLimit(limit);
    return this.withReadTx((db) => {
      const rows = db.query<{ actor_id: string }>(SPINE_MEMBER_ACTORS_BY_CONV_PAGE_SQL).all(
        conversationId,
        afterActorId,
        pageLimit,
      );
      return rows.map((row) => row.actor_id);
    });
  }

  get(collection: SpineCollection, id: string, options: { hydrateBlob?: boolean } = {}): SpinePointResult {
    return this.withReadTx((db) => ({
      head: readSpineHead(db),
      collection,
      id,
      record: this.fetchPointInTx(db, collection, id, options.hydrateBlob === true),
    }));
  }

  list(collection: SpineCollection, filter: Record<string, unknown> = {}, options: SpineListOptions = {}): SpineListResult {
    const limit = clampLimit(options.limit);
    const maxBytes = clampMaxBytes(options.maxBytes);
    const built = buildIndexedListQuery(collection, filter, options.before, limit + 1);

    return this.withReadTx((db) => {
      const head = readSpineHead(db);
      // Large records can fill the byte budget long before the row limit.
      const statement = db.query<Record<string, unknown>>(built.sql);
      const rows = statement.iterate?.(...built.params) ?? statement.all(...built.params);

      const size = listEnvelopeBytes(collection, head);
      const items: SpineRecordObject[] = [];
      let itemsPayloadBytes = 0;
      let lastRow: Record<string, unknown> | null = null;

      let hasMore = false;
      for (const { row, isTerminal } of pageRows(rows)) {
        const item = projectEdges(db, collection, built.hydrateRow(row));
        const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8");
        const commaBytes = items.length > 0 ? 1 : 0;
        const nextItemsPayloadBytes = itemsPayloadBytes + commaBytes + itemBytes;

        const projectedEnvelopeBytes = size(nextItemsPayloadBytes, isTerminal ? null : built.cursorTuple(row));

        if (projectedEnvelopeBytes > maxBytes) {
          if (items.length === 0) {
            throw new SpineError(
              422,
              "record_too_large",
              `Single record in "${collection}" exceeds the ${maxBytes}-byte response wire cap (${projectedEnvelopeBytes} bytes).`,
              { collection, bytes: projectedEnvelopeBytes, maxBytes },
            );
          }
          hasMore = true;
          break;
        }

        items.push(item);
        itemsPayloadBytes = nextItemsPayloadBytes;
        lastRow = row;
        if (items.length === limit) {
          hasMore = !isTerminal;
          break;
        }
      }

      const nextCursor = hasMore && lastRow ? encodeCursor(built.cursorTuple(lastRow)) : null;
      const actualEnvelopeBytes = Buffer.byteLength(
        JSON.stringify({ collection, items, nextCursor, hasMore, head }),
        "utf8",
      );
      if (actualEnvelopeBytes > maxBytes) {
        throw new SpineError(
          422,
          "record_too_large",
          `Serialized page for "${collection}" exceeds ${maxBytes}-byte cap (${actualEnvelopeBytes} bytes).`,
          { collection, bytes: actualEnvelopeBytes, maxBytes },
        );
      }

      return { head, collection, items, nextCursor, hasMore, bytes: actualEnvelopeBytes };
    });
  }

  /**
   * In-process indexed pagination helper for broker internals (`SpineBrokerStore`).
   * Uses the exact same indexed SQL as `list()` without enforcing the 256 KiB HTTP
   * wire envelope cap, so oversized records never halt in-process recovery pagination.
   */
  listInternal(
    collection: SpineCollection,
    filter: Record<string, unknown> = {},
    options: Omit<SpineListOptions, "maxBytes"> & { stableParentOrder?: boolean } = {},
  ): SpineListResult {
    const limit = clampLimit(options.limit);
    // A post or edge edit can move an unseen parent ahead of a recency cursor.
    const stable = options.stableParentOrder && !Object.keys(filter).length;
    const built = stable && collection === "conversation"
      ? ascIdQuery(collection, [], [], options.before, limit + 1,
        "id, last_seq, last_message_id, last_message_at, message_count, preview_text, data_json", hydrateConversationRow)
      : stable && collection === "work"
        ? ascIdQuery(collection, [], [], options.before, limit + 1, "id, rev, data_json", hydrateWorkRow)
        : buildIndexedListQuery(collection, filter, options.before, limit + 1);
    return this.withReadTx((db) => {
      const head = readSpineHead(db);
      const rows = db.query<Record<string, unknown>>(built.sql).all(...built.params);
      const hasMore = rows.length > limit;
      const candidates = hasMore ? rows.slice(0, limit) : rows;
      const items = candidates.map((row) => projectEdges(db, collection, built.hydrateRow(row)));
      const lastRow = candidates.length > 0 ? candidates[candidates.length - 1] : null;
      const nextCursor = hasMore && lastRow ? encodeCursor(built.cursorTuple(lastRow)) : null;
      return { head, collection, items, nextCursor, hasMore, bytes: 0 };
    });
  }

  /**
   * @internal Every page of `listInternal()`, up to `maxItems`, read in one
   * transaction: the same SQL and order, without a head read and a separate
   * transaction for each page. Startup hydration reads one consistent snapshot.
   */
  listAllInternal(
    collection: SpineCollection,
    filter: Record<string, unknown> = {},
    maxItems = Number.POSITIVE_INFINITY,
  ): SpineRecordObject[] {
    return this.withReadTx((db) => {
      const out: SpineRecordObject[] = [];
      let before: string | undefined;
      while (out.length < maxItems) {
        const remaining = maxItems - out.length;
        const limit = Number.isFinite(remaining) ? Math.min(SPINE_MAX_LIMIT, remaining) : SPINE_MAX_LIMIT;
        const built = buildIndexedListQuery(collection, filter, before, limit + 1);
        const rows = db.query<Record<string, unknown>>(built.sql).all(...built.params);
        const page = rows.length > limit ? rows.slice(0, limit) : rows;
        for (const row of page) out.push(projectEdges(db, collection, built.hydrateRow(row)));
        if (rows.length <= limit || page.length === 0) break;
        before = encodeCursor(built.cursorTuple(page[page.length - 1]));
      }
      return out;
    });
  }

  /**
   * @internal Primary-key reads of many records in one statement and one
   * transaction. Missing ids are absent from the result.
   */
  getManyInternal(
    collection: Exclude<SpineCollection, "member" | "message" | "work">,
    ids: Iterable<string>,
  ): Map<string, SpineRecordObject> {
    const unique = [...new Set(ids)].filter(Boolean);
    const out = new Map<string, SpineRecordObject>();
    if (unique.length === 0) return out;
    return this.withReadTx((db) => {
      for (const row of db.query<{ id: string; data_json: string }>(spineManyByIdSql(collection)).all(JSON.stringify(unique))) {
        out.set(row.id, parseDataJson(row));
      }
      return out;
    });
  }

  /** @internal Of these messages, the ones whose row here carries the acceptance envelope. */
  acceptanceHolders(messageIds: readonly string[]): Set<string> {
    if (messageIds.length === 0) return new Set();
    return this.withReadTx((db) => new Set(db.query<{ id: string }>(SPINE_ACCEPTANCE_HOLDERS_SQL)
      .all(JSON.stringify(messageIds)).map((row) => row.id)));
  }

  /** @internal Of these ids, the ones that have a record here. */
  presentIds(collection: "actor" | "endpoint", ids: readonly string[]): Set<string> {
    if (ids.length === 0) return new Set();
    return this.withReadTx((db) => new Set(db.query<{ id: string }>(spinePresentIdsSql(collection))
      .all(JSON.stringify(ids)).map((row) => row.id)));
  }

  /** @internal Every member row of the given conversations, through the member primary key, in one statement. */
  listMembersInternal(conversationIds: Iterable<string>): SpineRecordObject[] {
    const unique = [...new Set(conversationIds)].filter(Boolean);
    if (unique.length === 0) return [];
    return this.withReadTx(db => db.query<{ data_json: string }>(SPINE_MEMBERS_OF_CONVERSATIONS_SQL)
      .all(JSON.stringify(unique)).map(parseDataJson));
  }

  /** Use the persisted update time, including writes that omitted it in the payload. */
  latestEndpointForActor(actorId: string): SpineRecordObject | null {
    return this.withReadTx((db) => {
      const row = db.query<{ data_json: string }>(
        SPINE_LATEST_ENDPOINT_SQL,
      ).get(actorId);
      return row ? parseDataJson(row) : null;
    });
  }

  /**
   * Select a single turn's message using the conversation/time index. A page
   * of recent messages can omit every relevant row for an older work item.
   * Keep the actor predicate off the global actor index for busy operators.
   */
  findConversationMessage(
    conversationId: string,
    match:
      | { kind: "reply"; actorId: string; replyTo: string; finalOnly: boolean }
      | { kind: "ask"; actorId: string; workId: string; since: number; until: number }
      | { kind: "first"; actorIds: readonly string[]; after: number; until: number },
  ): SpineRecordObject | null {
    const params: (string | number)[] = [conversationId];
    let predicate: string;
    switch (match.kind) {
      case "reply":
        predicate = "+actor_id = ? AND reply_to_message_id = ?";
        params.push(match.actorId, match.replyTo);
        if (match.finalOnly) predicate += " AND COALESCE(json_extract(data_json, '$.metadata.completionReply.kind'), 'final') = 'final'";
        break;
      case "ask":
        predicate = "created_at BETWEEN ? AND ? AND +actor_id = ? AND json_extract(data_json, '$.metadata.collaborationRecordId') = ?";
        params.push(match.since, match.until, match.actorId, match.workId);
        break;
      case "first":
        if (!match.actorIds.length) return null;
        predicate = `created_at > ? AND created_at <= ? AND +actor_id IN (${match.actorIds.map(() => "?").join(", ")})`;
        params.push(match.after, match.until, ...match.actorIds);
        break;
    }
    const order = match.kind === "first" ? "ASC" : "DESC";
    return this.withReadTx((db) => {
      const row = db.query<{ data_json: string }>(
        `SELECT data_json FROM message WHERE conversation_id = ? AND ${predicate}
         ORDER BY created_at ${order}, id ASC LIMIT 1`,
      ).get(...params);
      return row ? parseDataJson(row) : null;
    });
  }

  /**
   * Indexed `created_at DESC, id DESC` message page read for exact top-N
   * `listMessages()` queries with early termination even under out-of-order ingestion.
   */
  listMessagesByCreatedAt(options: {
    global?: boolean;
    conversationId?: string;
    actorId?: string;
    since?: number;
    beforeCreatedAt?: number;
    beforeId?: string;
    limit: number;
  }): {
    items: Array<{ createdAt: number; id: string; record: SpineRecordObject; conversationSeq?: number }>;
    hasMore: boolean;
    nextCreatedAt?: number;
  } {
    const col = options.conversationId !== undefined ? "conversation_id" : "actor_id";
    const val = options.conversationId !== undefined ? options.conversationId : options.actorId;
    if (val === undefined && !options.global) {
      throw new SpineError(400, "unindexed_filter", "listMessagesByCreatedAt requires conversationId, actorId or global.");
    }
    const limit = clampLimit(options.limit);
    const clauses: string[] = val === undefined ? ["c.message_count > 0"] : [`m.${col} = ?1`];
    const params: (string | number)[] = val === undefined ? [] : [val];
    if (options.beforeCreatedAt !== undefined && options.beforeId !== undefined) {
      params.push(options.beforeCreatedAt, options.beforeId);
      clauses.push(`(m.created_at, m.id) < (?${params.length - 1}, ?${params.length})`);
    } else {
      clauses.push(`m.created_at <= ${MAX_SAFE_SQLITE_INT}`);
    }
    if (options.since !== undefined && Number.isFinite(options.since)) {
      params.push(options.since);
      clauses.push(`m.created_at >= ?${params.length}`);
    }
    params.push(limit + 1);
    // The global feed must still exclude orphan messages. Start at idx_message_created
    // and seek just the conversation heads on this page, in message order.
    const select = val === undefined
      ? "SELECT m.id, m.created_at, m.data_json, c.last_seq FROM message m CROSS JOIN conversation c ON c.id = m.conversation_id"
      : "SELECT m.id, m.created_at, m.data_json FROM message m";
    const sql = `${select} WHERE ${clauses.join(" AND ")} ORDER BY m.created_at DESC, m.id DESC LIMIT ?${params.length}`;
    return this.withReadTx((db) => {
      const rows = db.query<{ id: string; created_at: number; data_json: string; last_seq?: number }>(sql).all(...params);
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      return {
        hasMore,
        nextCreatedAt: rows[limit]?.created_at,
        items: slice.map((row) => ({
          id: row.id,
          createdAt: row.created_at,
          record: parseDataJson(row),
          conversationSeq: row.last_seq,
        })),
      };
    });
  }

  /**
   * Covering-index lookup of conversation ids for an actor (`idx_member_actor_conv`)
   * without paginating or JSON-parsing every member row.
   */
  listMemberConversationIds(actorId: string): string[] {
    return this.withReadTx((db) =>
      db.query<{ conversation_id: string }>(
        "SELECT conversation_id FROM member WHERE actor_id = ?1",
      ).all(actorId).map((row) => row.conversation_id),
    );
  }

  /**
   * Batch primary-key lookup of `(last_message_at, message_count)` for a set of
   * conversation ids so `listMessages({ participantId })` can sort and prune
   * conversations strictly older than the global top-N cutoff.
   */
  getConversationMessageStats(
    conversationIds: Iterable<string>,
  ): Map<string, { lastMessageAt: number; messageCount: number }> {
    const ids = [...new Set(conversationIds)].filter(Boolean);
    const out = new Map<string, { lastMessageAt: number; messageCount: number }>();
    if (ids.length === 0) return out;
    const CHUNK = 400;
    this.withReadTx((db) => {
      for (let i = 0; i < ids.length; i += CHUNK) {
        const batch = ids.slice(i, i + CHUNK);
        const placeholders = batch.map((_, idx) => `?${idx + 1}`).join(", ");
        const rows = db.query<{ id: string; last_message_at: number; message_count: number }>(
          `SELECT id, last_message_at, message_count FROM conversation WHERE id IN (${placeholders})`,
        ).all(...batch);
        for (const row of rows) {
          out.set(row.id, {
            lastMessageAt: Number.isFinite(row.last_message_at) ? row.last_message_at : 0,
            messageCount: Number.isFinite(row.message_count) ? row.message_count : 0,
          });
        }
      }
    });
    return out;
  }

  /**
   * One keyset page of an internal recovery queue, in (updated_at, id) order,
   * through the queue's partial index. `after` is exclusive and `through` is an
   * inclusive bound in the page's direction, so callers walk a queue of any
   * length LIMIT rows at a time instead of parsing all of it on every tick.
   */
  recoveryPage(queue: SpineRecoveryQueue, state: string, options: SpineRecoveryPageOptions): SpineRecoveryRow[] {
    const { sql, params } = spineRecoveryPageQuery(queue, state, options);
    return this.withReadTx(db => db.query<{ id: string; updated_at: number; data_json: string }>(sql).all(...params)
      .map(row => ({ id: row.id, updatedAt: row.updated_at, record: parseDataJson(row) })));
  }

  changes(options: SpineChangesOptions): SpineChangesResult {
    const { changes, ...page } = this.withReadTx((db) => this.readWirePageInTx(db, options, readSpineHead(db)));
    return { ...page, changes: changes.map((change) => change.entry) };
  }

  /**
   * The same page in wire form, shared by every caller at the same cursor
   * until the head moves. A commit wakes all stream subscribers at once and
   * they ask for the same rows, so only the first one reads them. Every write
   * to a record appends to the log, so an unmoved head means unmoved records.
   */
  changesWire(options: SpineChangesOptions): SpineWirePage {
    return this.withReadTx((db) => {
      const head = readSpineHead(db);
      const at = `${head.storeId}:${head.storeEpoch}:${head.minSeq}:${head.seq}`;
      if (at !== this.wirePagesAt) {
        this.wirePages.clear();
        this.wirePagesAt = at;
      }
      const key = `${options.after}:${options.limit}:${options.maxBytes}:${options.collections}`;
      const shared = this.wirePages.get(key);
      if (shared) {
        assertChangesCursor(options, head);
        return shared;
      }
      const page = this.readWirePageInTx(db, options, head);
      if (this.wirePages.size >= MAX_SHARED_WIRE_PAGES) {
        const oldest = this.wirePages.keys().next();
        if (!oldest.done) this.wirePages.delete(oldest.value);
      }
      this.wirePages.set(key, page);
      return page;
    });
  }

  private readWirePageInTx(db: ControlPlaneSqliteDatabase, options: SpineChangesOptions, head: SpineHead): SpineWirePage {
    const limit = clampLimit(options.limit);
    const maxBytes = clampMaxBytes(options.maxBytes);
    assertChangesCursor(options, head);
    const rawRows = db.query<{ seq: number; ts: number; coll: SpineCollection; id: string; rev: number; op: SpineLogOp }>(
      SPINE_CHANGES_LOG_SQL,
    ).all(options.after, limit + 1);

    const hasExtraRow = rawRows.length > limit;
    if (hasExtraRow) rawRows.pop();

    // Collapse repeated (coll, id) strictly in ascending seq order so
    // byte-cap truncation never skips any intermediate seq on the next page.
    const latestByKey = new Map<string, (typeof rawRows)[number]>();
    for (const row of rawRows) {
      const key = `${row.coll}:${row.id}`;
      latestByKey.delete(key);
      latestByKey.set(key, row);
    }

    // Worst-case base envelope uses hasMore=false (5 bytes vs 4) and head.seq (max digit count).
    const envelopeBytes = (lastSeq: number, hasMore: boolean) =>
      Buffer.byteLength(changesPageJson({ changes: [], lastSeq, hasMore, head, bytes: 0 }), "utf8");
    const baseWorstBytes = envelopeBytes(head.seq, false);

    const changes: SpineWireChange[] = [];
    let entriesBytes = 0;
    let truncatedByBytes = false;
    let lastIncludedSeq = options.after;

    for (const row of latestByKey.values()) {
      if (options.collections && !options.collections.includes(row.coll)) {
        lastIncludedSeq = row.seq;
        continue;
      }
      const record = row.op === "put" ? this.joinChangeJsonInTx(db, row.coll, row.id) : undefined;
      const json = `{"seq":${row.seq},"ts":${row.ts},"coll":"${row.coll}","id":${JSON.stringify(row.id)},"rev":${row.rev},"op":"${row.op}"${record === undefined ? "" : `,"record":${record}`}}`;
      const entryBytes = Buffer.byteLength(json, "utf8");
      const commaBytes = changes.length > 0 ? 1 : 0;
      const projected = baseWorstBytes + entriesBytes + commaBytes + entryBytes;
      if (projected > maxBytes) {
        if (changes.length === 0) {
          throw new SpineError(
            422,
            "record_too_large",
            `Single change entry at seq ${row.seq} exceeds the ${maxBytes}-byte wire cap (${projected} bytes).`,
            { seq: row.seq, bytes: projected, maxBytes },
          );
        }
        truncatedByBytes = true;
        break;
      }
      changes.push(new SpineWireChange(row.seq, row.coll, json, head.storeEpoch));
      entriesBytes += commaBytes + entryBytes;
      lastIncludedSeq = row.seq;
    }

    const lastSeq = truncatedByBytes ? lastIncludedSeq : rawRows.at(-1)?.seq ?? options.after;
    const hasMore = hasExtraRow || truncatedByBytes;
    // The projection above already held this sum to maxBytes.
    return { head, changes, lastSeq, hasMore, bytes: envelopeBytes(lastSeq, hasMore) + entriesBytes };
  }

  readBlob(sha256: string): string | null {
    return this.blobs.readUtf8(sha256);
  }

  /**
   * Consistent durable row counts for core control-plane collections within a
   * single read transaction. Used by `/health` so counts stay truthful across
   * restarts without hydrating historical messages into RAM.
   */
  countCoreCollections(): { conversations: number; messages: number; flights: number } {
    return this.withReadTx((db) => ({
      conversations: db.query<{ count: number }>("SELECT COUNT(*) AS count FROM conversation").get()?.count ?? 0,
      messages: db.query<{ count: number }>("SELECT COUNT(*) AS count FROM message").get()?.count ?? 0,
      flights: db.query<{ count: number }>("SELECT COUNT(*) AS count FROM flight").get()?.count ?? 0,
    }));
  }

  explainQueryPlan(sql: string, params: readonly (string | number | null)[] = []): SpineExplainRow[] {
    const stmt = this.pickReader().query<SpineExplainRow>(`EXPLAIN QUERY PLAN ${sql}`);
    try {
      return stmt.all(...params);
    } finally {
      (stmt as { finalize?: () => void }).finalize?.();
    }
  }

  explainVdbe(sql: string, params: readonly (string | number | null)[] = []): SpineVdbeRow[] {
    const stmt = this.pickReader().query<SpineVdbeRow>(`EXPLAIN ${sql}`);
    try {
      return stmt.all(...params);
    } finally {
      (stmt as { finalize?: () => void }).finalize?.();
    }
  }

  auditQuery(sql: string, params: readonly (string | number | null)[] = []): ExplainAuditFinding {
    return auditExplainPlan(this.explainQueryPlan(sql, params), this.explainVdbe(sql, params));
  }

  explainListPlan(collection: SpineCollection, filter: Record<string, unknown> = {}, before?: string | null, limit = 50): SpineExplainRow[] {
    const built = buildIndexedListQuery(collection, filter, before, limit + 1);
    return this.explainQueryPlan(built.sql, built.params);
  }

  auditListQuery(collection: SpineCollection, filter: Record<string, unknown> = {}, before?: string | null, limit = 50): ExplainAuditFinding {
    const built = buildIndexedListQuery(collection, filter, before, limit + 1);
    return this.auditQuery(built.sql, built.params);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.ownsHandles) return;
    for (const db of this.readers) db.close?.();
  }

  private pickReader(): ControlPlaneSqliteDatabase {
    if (this.closed) throw new Error("SpineReaderPool is closed.");
    return this.readers[this.nextIndex++ % this.readers.length];
  }

  private withReadTx<T>(fn: (db: ControlPlaneSqliteDatabase) => T): T {
    const db = this.pickReader();
    db.exec("BEGIN DEFERRED;");
    try {
      const value = fn(db);
      db.exec("COMMIT;");
      return value;
    } catch (error) {
      try { db.exec("ROLLBACK;"); } catch {}
      throw error;
    }
  }

  private fetchPointInTx(db: ControlPlaneSqliteDatabase, collection: SpineCollection, id: string, hydrateBlob: boolean): SpineRecordObject | null {
    if (collection === "member") {
      const pair = splitMemberCompositeId(id);
      if (!pair) return null;
      const row = db.query<{ data_json: string }>(SPINE_POINT_MEMBER_SQL)
        .get(pair.conversationId, pair.actorId);
      return row ? (JSON.parse(row.data_json) as SpineRecordObject) : null;
    }
    if (collection === "conversation") {
      const row = db.query<Record<string, unknown>>(SPINE_POINT_CONVERSATION_SQL).get(id);
      return row ? hydrateConversationRow(row) : null;
    }
    if (collection === "message") {
      const row = db.query<{ body_ref_only: number; body_blob_sha256: string | null; body_bytes: number; data_json: string }>(
        SPINE_POINT_MESSAGE_SQL,
      ).get(id);
      if (!row) return null;
      const record = JSON.parse(row.data_json) as SpineRecordObject;
      if (hydrateBlob && row.body_ref_only === 1 && row.body_blob_sha256) {
        const body = this.blobs.readUtf8(row.body_blob_sha256);
        if (body !== null) return { ...record, body };
      }
      return record;
    }
    const row = db.query<{ data_json: string }>(spinePointByIdSql(collection)).get(id);
    return row ? projectEdges(db, collection, collection === "work" ? hydrateWorkRow(row) : parseDataJson(row)) : null;
  }

  /** The JSON a change carries for its record: the stored text itself wherever the row is the whole record. */
  private joinChangeJsonInTx(db: ControlPlaneSqliteDatabase, collection: SpineCollection, id: string): string | undefined {
    let json: string;
    if (collection === "message") {
      const row = db.query<{ body_ref_only: number; body_blob_sha256: string | null; body_bytes: number; data_json: string }>(
        SPINE_POINT_MESSAGE_SQL,
      ).get(id);
      if (!row) return undefined;
      if (row.body_ref_only === 1 && row.body_blob_sha256) {
        return JSON.stringify({ refOnly: true, bytes: row.body_bytes, sha256: row.body_blob_sha256 } satisfies SpineBlobRef);
      }
      json = oneLineJson(row.data_json);
    } else if (collection === "conversation" || collection === "work") {
      // These merge live columns or edges into the stored record.
      const record = this.fetchPointInTx(db, collection, id, false);
      if (!record) return undefined;
      json = JSON.stringify(record);
    } else {
      const pair = collection === "member" ? splitMemberCompositeId(id) : null;
      if (collection === "member" && !pair) return undefined;
      const row = pair
        ? db.query<{ data_json: string }>(SPINE_POINT_MEMBER_SQL).get(pair.conversationId, pair.actorId)
        : db.query<{ data_json: string }>(spinePointByIdSql(collection as Exclude<typeof collection, "member">)).get(id);
      if (!row) return undefined;
      json = oneLineJson(row.data_json);
    }
    const bytes = Buffer.byteLength(json, "utf8");
    // Past the inline limit (for a message, by its metadata alone) only the size goes out.
    return bytes >= this.inlineBodyLimitBytes ? JSON.stringify({ refOnly: true, bytes } satisfies SpineBlobRef) : json;
  }
}

/** The writer stores `JSON.stringify` output. Text from anywhere else may hold a line break, which would split an SSE frame. */
function oneLineJson(text: string): string {
  return text.includes("\n") || text.includes("\r") ? JSON.stringify(JSON.parse(text)) : text;
}

function assertChangesCursor(options: SpineChangesOptions, head: SpineHead): void {
  if (!Number.isInteger(options.after) || options.after < 0) {
    throw new SpineError(400, "invalid_cursor", "after must be a non-negative integer.");
  }
  if (options.storeEpoch !== undefined && options.storeEpoch !== head.storeEpoch) {
    throw new SpineError(409, "store_mismatch", "Store epoch mismatch; client must reset and re-page.", {
      expectedStoreEpoch: options.storeEpoch, actualStoreEpoch: head.storeEpoch, storeId: head.storeId,
    });
  }
  if (options.storeId !== undefined && options.storeId !== head.storeId) {
    throw new SpineError(409, "store_mismatch", "Store id mismatch; client must reset and re-page.", {
      expectedStoreId: options.storeId, actualStoreId: head.storeId,
    });
  }
  if (options.after < head.minSeq) {
    throw new SpineError(410, "cursor_compacted", "Cursor falls below min_retained_seq; client must re-page.", {
      after: options.after, minSeq: head.minSeq, seq: head.seq,
    });
  }
  if (options.after > head.seq) {
    throw new SpineError(409, "cursor_ahead", "Cursor is ahead of store head; client must reset.", {
      after: options.after, seq: head.seq, storeId: head.storeId,
    });
  }
}

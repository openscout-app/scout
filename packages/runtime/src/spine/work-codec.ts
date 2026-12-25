/**
 * Canonical codec between broker collaboration records and Spine `work` rows.
 *
 * A `WorkItemRecord` becomes one `work` row whose `data_json` keeps every
 * field of the record (requester, placement and revision metadata, run
 * contract, external context, evidence, attempts, checkpoint receipts,
 * parent, the ordered `metadata.workSwarm.taskWorkIds`, and `relations`)
 * with exactly these changes:
 *
 * - `state` is stored as `status` (the row's `status` column).
 * - `authorityNodeId` and `shareMode` are added; the SQL checks require them.
 * - `metadata.workSwarmNode.needs` and `metadata.workSwarmNode.feedsBackTo`
 *   move to `work_edge`. No other field becomes an edge: `relations` stay
 *   untouched data and never turn into executable edges.
 * - `rev` is not stored in `data_json`; the row's `rev` column owns it.
 *
 * A `CollaborationEvent` becomes one immutable `work_event` row:
 * `recordId` is stored as `workId`, and `at` as `createdAt` (also the row's
 * `created_at`). Compatibility reads restore `recordId` and `at`.
 *
 * Edge sets are sets: they are stored and read back sorted and unique.
 *
 * Two revision counters exist and they are not the same number:
 *
 * - The legacy revision (`workRevisionOf(record)`: `metadata.workRevision`,
 *   or `metadata.workPlacement.revision`) is domain data. It starts at 0,
 *   the broker bumps it, and the Spine stores it untouched in `data_json`.
 *   Legacy callers send it as `expectedRevision`.
 * - The Spine `rev` column is the storage compare-and-swap token. A create
 *   writes `rev = 1`, and every changed commit adds 1.
 *
 * `resolveExpectedSpineRev` is the only conversion: it checks a legacy
 * `expectedRevision` against the stored record and returns the row's `rev`.
 */
import { createHash } from "node:crypto";
import {
  WORK_SWARM_NODE_METADATA_KEY,
  workRevisionOf,
  type CollaborationEvent,
  type WorkItemRecord,
  type WorkItemState,
} from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import type { SpineRecordObject } from "./types.js";

export const WORK_ITEM_STATES: readonly WorkItemState[] = ["open", "working", "waiting", "review", "done", "cancelled"];
export const WORK_EDGE_KINDS = ["needs", "feedsBackTo"] as const;
export type WorkEdgeKind = (typeof WORK_EDGE_KINDS)[number];
export type WorkShareMode = "local" | "shared";

export type WorkCommitErrorCode =
  | "invalid_commit"
  | "invalid_graph"
  | "idempotency_conflict"
  | "idempotency_expired"
  | "rev_conflict"
  | "authority_mismatch"
  | "immutable_event"
  | "authority_fence"
  | "invalid_phase_transition";

/** Typed failure of the work codec, graph validator or `work.commit`. */
export class WorkCommitError extends Error {
  constructor(
    readonly status: number,
    readonly code: WorkCommitErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkCommitError";
  }

  toJSON(): Record<string, unknown> {
    return { error: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
  }
}

const invalid = (message: string, details?: Record<string, unknown>) => new WorkCommitError(400, "invalid_commit", message, details);

/** Both edge sets of one source, sorted and unique. */
export type WorkEdgeSets = { needs: string[]; feedsBackTo: string[] };

/** Edge sets a write supplies: an absent key leaves that set unchanged, `[]` clears it. */
export type WorkEdgePatch = { needs?: string[]; feedsBackTo?: string[] };

/** `data_json` of a `work` row. */
export type StoredWorkData = SpineRecordObject & {
  id: string;
  kind: "work_item";
  status: WorkItemState;
  authorityNodeId: string;
  shareMode: string;
};

/** One `work` row, by column. */
export type StoredWork = {
  id: string;
  authorityNodeId: string;
  shareMode: string;
  status: WorkItemState;
  conversationId: string | null;
  updatedAt: number;
  data: StoredWorkData;
};

/** `data_json` of a `work_event` row. */
export type StoredEventData = SpineRecordObject & { id: string; workId: string; createdAt: number };

/** One `work_event` row, by column. */
export type StoredEvent = { id: string; workId: string; createdAt: number; data: StoredEventData };

/** A work row as the Spine reader serves it: stored data plus `rev` and both edge sets. */
export type WorkRead = StoredWorkData & { rev: number; needs: string[]; feedsBackTo: string[] };

export type EncodedWork = { work: StoredWork; edges: WorkEdgePatch };

export type DecodedWork = {
  record: WorkItemRecord;
  rev: number;
  authorityNodeId: string;
  shareMode: string;
  edges: WorkEdgeSets;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
    throw invalid(`${field} must be a non-empty string with no leading or trailing whitespace.`, { field });
  }
  return value;
}

function assertTimestamp(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalid(`${field} must be a non-negative finite number.`, { field });
  }
  return value;
}

/** Canonical edge set: every id valid, sorted, duplicates removed. */
export function normalizeWorkEdgeSet(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw)) throw invalid(`${field} must be an array of work ids.`, { field });
  const ids = raw.map((id, index) => assertId(id, `${field}[${index}]`));
  return [...new Set(ids)].sort();
}

export function sameWorkEdgeSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * Takes the edge sets out of `metadata.workSwarmNode` and returns a copy of
 * the metadata without them. A node that lacks an array supplies no change
 * for that set; metadata without a node supplies none at all.
 */
export function extractWorkSwarmEdges(metadata: Record<string, unknown> | undefined): {
  metadata: Record<string, unknown> | undefined;
  edges: WorkEdgePatch;
} {
  const node = metadata?.[WORK_SWARM_NODE_METADATA_KEY];
  if (!metadata || !isPlainObject(node)) return { metadata, edges: {} };
  const edges: WorkEdgePatch = {};
  const strippedNode: Record<string, unknown> = { ...node };
  for (const kind of WORK_EDGE_KINDS) {
    if (!(kind in strippedNode)) continue;
    if (strippedNode[kind] !== undefined) {
      edges[kind] = normalizeWorkEdgeSet(strippedNode[kind], `metadata.${WORK_SWARM_NODE_METADATA_KEY}.${kind}`);
    }
    delete strippedNode[kind];
  }
  return { metadata: { ...metadata, [WORK_SWARM_NODE_METADATA_KEY]: strippedNode }, edges };
}

/** Puts both edge sets back into `metadata.workSwarmNode` when the record has a node. */
export function restoreWorkSwarmEdges(
  metadata: Record<string, unknown> | undefined,
  edges: WorkEdgeSets,
): Record<string, unknown> | undefined {
  const node = metadata?.[WORK_SWARM_NODE_METADATA_KEY];
  if (!metadata || !isPlainObject(node)) return metadata;
  return { ...metadata, [WORK_SWARM_NODE_METADATA_KEY]: { ...node, needs: [...edges.needs], feedsBackTo: [...edges.feedsBackTo] } };
}

/** Encodes a broker work item as a `work` row plus the edge sets it supplies. */
export function encodeWorkRecord(
  record: WorkItemRecord,
  context: { authorityNodeId: string; shareMode?: WorkShareMode | string },
): EncodedWork {
  if (!isPlainObject(record)) throw invalid("record must be an object.");
  const id = assertId(record.id, "record.id");
  if (record.kind !== "work_item") throw invalid(`Work ${id} must have kind "work_item".`, { id, kind: record.kind });
  if (!WORK_ITEM_STATES.includes(record.state)) {
    throw invalid(`Work ${id} has unknown state ${JSON.stringify(record.state)}.`, { id, state: record.state });
  }
  const loose = record as unknown as Record<string, unknown>;
  for (const key of WORK_EDGE_KINDS) {
    if (key in loose) {
      throw invalid(`Work ${id} carries a top-level ${key}; edges belong in metadata.${WORK_SWARM_NODE_METADATA_KEY} or the commit's edge sets.`, { id, field: key });
    }
  }
  for (const key of ["status", "authorityNodeId", "shareMode"] as const) {
    if (key in loose) throw invalid(`Work ${id} must not carry the stored field ${key}.`, { id, field: key });
  }
  const authorityNodeId = assertId(context.authorityNodeId, "authorityNodeId");
  const shareMode = assertId(context.shareMode ?? "local", "shareMode");
  const updatedAt = assertTimestamp(record.updatedAt, "record.updatedAt");
  assertTimestamp(record.createdAt, "record.createdAt");
  if (record.metadata !== undefined && !isPlainObject(record.metadata)) throw invalid(`Work ${id} metadata must be an object.`, { id });
  if (record.conversationId !== undefined) assertId(record.conversationId, "record.conversationId");
  if (record.parentId !== undefined) assertId(record.parentId, "record.parentId");

  const { state, rev: _rev, ...rest } = loose as Record<string, unknown> & { state: WorkItemState; rev?: unknown };
  const { metadata, edges } = extractWorkSwarmEdges(record.metadata);
  const data = {
    ...rest,
    ...(metadata !== undefined ? { metadata } : {}),
    status: state,
    authorityNodeId,
    shareMode,
  } as StoredWorkData;
  return {
    work: {
      id,
      authorityNodeId,
      shareMode,
      status: state,
      conversationId: record.conversationId ?? null,
      updatedAt,
      data,
    },
    edges,
  };
}

/** Compatibility read: a served work row back to the broker record it encodes. */
export function decodeWorkRead(read: WorkRead): DecodedWork {
  const { rev, needs, feedsBackTo, status, authorityNodeId, shareMode, ...rest } = read;
  const edges: WorkEdgeSets = {
    needs: normalizeWorkEdgeSet(needs ?? [], "needs"),
    feedsBackTo: normalizeWorkEdgeSet(feedsBackTo ?? [], "feedsBackTo"),
  };
  const metadata = restoreWorkSwarmEdges(rest.metadata as Record<string, unknown> | undefined, edges);
  const record = { ...rest, state: status, ...(metadata !== undefined ? { metadata } : {}) } as unknown as WorkItemRecord;
  return { record, rev, authorityNodeId, shareMode, edges };
}

/** Encodes a collaboration event as an immutable `work_event` row. */
export function encodeWorkEvent(event: CollaborationEvent): StoredEvent {
  if (!isPlainObject(event)) throw invalid("event must be an object.");
  const id = assertId(event.id, "event.id");
  const workId = assertId(event.recordId, "event.recordId");
  const createdAt = assertTimestamp(event.at, "event.at");
  if (event.recordKind !== "work_item") throw invalid(`Event ${id} must have recordKind "work_item".`, { id });
  const loose = event as unknown as Record<string, unknown>;
  for (const key of ["workId", "createdAt"] as const) {
    if (key in loose) throw invalid(`Event ${id} must not carry the stored field ${key}.`, { id, field: key });
  }
  const { recordId: _recordId, at: _at, ...rest } = loose;
  return { id, workId, createdAt, data: { ...rest, id, workId, createdAt } as StoredEventData };
}

/** Compatibility read: a `work_event` row back to the collaboration event it encodes. */
export function decodeWorkEvent(data: StoredEventData): CollaborationEvent {
  const { workId, createdAt, ...rest } = data;
  return { ...rest, recordId: workId, at: createdAt } as unknown as CollaborationEvent;
}

/**
 * Canonical JSON: object keys sorted, `undefined` members dropped, `-0` as
 * `0`. Rejects values JSON cannot carry faithfully.
 */
export function canonicalWorkJson(value: unknown): string {
  const walk = (input: unknown, path: string): unknown => {
    if (input === null || typeof input === "string" || typeof input === "boolean") return input;
    if (typeof input === "number") {
      if (!Number.isFinite(input)) throw invalid(`${path} must be a finite number.`, { path });
      return Object.is(input, -0) ? 0 : input;
    }
    if (Array.isArray(input)) return input.map((item, index) => (item === undefined ? null : walk(item, `${path}[${index}]`)));
    if (isPlainObject(input) && (Object.getPrototypeOf(input) === Object.prototype || Object.getPrototypeOf(input) === null)) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(input).sort()) {
        if (input[key] !== undefined) out[key] = walk(input[key], `${path}.${key}`);
      }
      return out;
    }
    throw invalid(`${path} is not plain JSON.`, { path });
  };
  return JSON.stringify(walk(value, "$"));
}

/**
 * Canonical form of a broker work record for digests and comparisons:
 * a top-level `rev` is dropped, and a `metadata.workSwarmNode` carries both
 * edge sets sorted and unique (an absent or `undefined` set becomes `[]`).
 * It equals what `decodeWorkRead` serves for the row the record encodes to.
 */
export function canonicalizeWorkRecord(record: WorkItemRecord): WorkItemRecord {
  if (!isPlainObject(record)) throw invalid("record must be an object.");
  const { rev: _rev, ...rest } = record as unknown as Record<string, unknown>;
  const metadata = rest.metadata as Record<string, unknown> | undefined;
  const node = metadata?.[WORK_SWARM_NODE_METADATA_KEY];
  if (!metadata || !isPlainObject(node)) return rest as unknown as WorkItemRecord;
  const field = (kind: WorkEdgeKind) => `metadata.${WORK_SWARM_NODE_METADATA_KEY}.${kind}`;
  const edges: WorkEdgeSets = {
    needs: normalizeWorkEdgeSet(node.needs ?? [], field("needs")),
    feedsBackTo: normalizeWorkEdgeSet(node.feedsBackTo ?? [], field("feedsBackTo")),
  };
  return { ...rest, metadata: restoreWorkSwarmEdges(metadata, edges) } as unknown as WorkItemRecord;
}

/**
 * SHA-256 (hex) of `canonicalizeWorkRecord(record)` as canonical JSON. Two
 * records that differ only in key order, `undefined` members, or the order
 * and duplicates of their node edge sets digest equal, and a record digests
 * equal to its Spine compatibility read. Pending-promotion hashes compare
 * with this so the broker and the Spine agree byte for byte.
 */
export function computeWorkRecordDigest(record: WorkItemRecord): string {
  return createHash("sha256").update(canonicalWorkJson(["work.record", canonicalizeWorkRecord(record)])).digest("hex");
}

/**
 * Maps a legacy `expectedRevision` (compared with `workRevisionOf` of the
 * stored record) to the Spine `rev` to compare-and-swap on. A missing row
 * accepts only `expectedRevision === 0` and maps to `0` (create). Any other
 * mismatch is a 409 `rev_conflict` naming both counters, so a cutover caller
 * never passes a legacy revision where a Spine `rev` belongs.
 */
export function resolveExpectedSpineRev(current: WorkRead | null, expectedRevision: number, id: string = current?.id ?? ""): number {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw invalid("expectedRevision must be a non-negative integer.", { id, expectedRevision });
  }
  const currentRevision = current ? workRevisionOf({ metadata: current.metadata as Record<string, unknown> | undefined }) : 0;
  if (current ? currentRevision === expectedRevision : expectedRevision === 0) return current?.rev ?? 0;
  throw new WorkCommitError(
    409,
    "rev_conflict",
    current
      ? `Work ${id} is at revision ${currentRevision} (Spine rev ${current.rev}), not the expected revision ${expectedRevision}.`
      : `Work ${id} does not exist, so expected revision ${expectedRevision} cannot match.`,
    { id, expectedRevision, currentRevision: current ? currentRevision : null, currentRev: current?.rev ?? 0 },
  );
}

/**
 * Deterministic hash of the caller's intent: what was asked, never the ids
 * or timestamps the runtime generated to carry it out. Two retries of one
 * request hash equal even when their generated event ids differ.
 */
export function computeWorkIntentHash(intent: unknown): string {
  if (intent === undefined) throw invalid("work.commit requires the caller's intent.");
  return createHash("sha256").update(canonicalWorkJson(["work.commit", intent])).digest("hex");
}

type WorkRow = {
  id: string;
  authority_node_id: string;
  share_mode: string;
  status: string;
  conversation_id: string | null;
  updated_at: number;
  rev: number;
  data_json: string;
};

export const WORK_ROW_SQL =
  "SELECT id, authority_node_id, share_mode, status, conversation_id, updated_at, rev, data_json FROM work WHERE id = ?1";
export const WORK_EDGES_SQL = "SELECT kind, target_id FROM work_edge WHERE source_id = ?1 ORDER BY kind, target_id";
export const WORK_EVENT_ROW_SQL = "SELECT id, work_id, created_at, data_json FROM work_event WHERE id = ?1";

export function readWorkEdges(db: ControlPlaneSqliteDatabase, id: string): WorkEdgeSets {
  const edges: WorkEdgeSets = { needs: [], feedsBackTo: [] };
  for (const row of db.query<{ kind: WorkEdgeKind; target_id: string }>(WORK_EDGES_SQL).all(id)) {
    edges[row.kind].push(row.target_id);
  }
  return edges;
}

export const WORK_ROWS_SQL = "SELECT id, rev, data_json FROM work WHERE id IN (SELECT value FROM json_each(?1))";
export const WORK_EDGES_BATCH_SQL =
  "SELECT source_id, kind, target_id FROM work_edge WHERE source_id IN (SELECT value FROM json_each(?1))";

/**
 * Reads a page of work rows and their edges in two statements, in the shape
 * `readWorkRow` serves one, keyed by id. Missing ids are absent.
 */
export function readWorkRows(db: ControlPlaneSqliteDatabase, ids: readonly string[]): Map<string, WorkRead> {
  const out = new Map<string, WorkRead>();
  if (ids.length === 0) return out;
  const list = JSON.stringify([...new Set(ids)]);
  for (const row of db.query<{ id: string; rev: number; data_json: string }>(WORK_ROWS_SQL).all(list)) {
    out.set(row.id, { ...(JSON.parse(row.data_json) as StoredWorkData), rev: row.rev, needs: [], feedsBackTo: [] });
  }
  const edges = db.query<{ source_id: string; kind: WorkEdgeKind; target_id: string }>(WORK_EDGES_BATCH_SQL).all(list);
  edges.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.target_id < b.target_id ? -1 : a.target_id > b.target_id ? 1 : 0));
  for (const edge of edges) out.get(edge.source_id)?.[edge.kind].push(edge.target_id);
  return out;
}

/** Reads one work row in the shape the Spine reader serves, or null. */
export function readWorkRow(db: ControlPlaneSqliteDatabase, id: string): WorkRead | null {
  const row = db.query<WorkRow>(WORK_ROW_SQL).get(id);
  if (!row) return null;
  const data = JSON.parse(row.data_json) as StoredWorkData;
  return { ...data, rev: row.rev, ...readWorkEdges(db, id) };
}

export function readWorkEventRow(db: ControlPlaneSqliteDatabase, id: string): StoredEvent | null {
  const row = db.query<{ id: string; work_id: string; created_at: number; data_json: string }>(WORK_EVENT_ROW_SQL).get(id);
  if (!row) return null;
  return { id: row.id, workId: row.work_id, createdAt: row.created_at, data: JSON.parse(row.data_json) as StoredEventData };
}

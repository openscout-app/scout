/**
 * Read-only cutover inventory and dry-run rehearsal for moving `work_item`
 * authority from the broker store (`control-plane.sqlite`, the "aux" store)
 * to the Spine (`spine.sqlite`, `work.commit`).
 *
 * Live handles are read-only. Aux paging uses a pinned read transaction;
 * VACUUM INTO snapshots the Spine (including WAL) before inventory and
 * staging, so preview checks and writes see the same starting state.
 * The disposable copy goes through the real work-codec and
 * `executeWorkCommit` path, verifies parity, and throws the staged copy away.
 * It never calls the broker, so it emits no flights, wakes or notifications.
 *
 * Reads are keyset-paged (`id > cursor ORDER BY id LIMIT batch`); no query
 * loads a whole table. The rehearsal does keep one compact graph index per
 * side (id, state, parent, edge sets, root order) because readiness and
 * parent loops are whole-graph properties.
 *
 * Questions (`kind = 'question'`) stay in the aux store. They are counted and
 * never staged.
 *
 * Record decoding mirrors `buildCollaborationRecord` and
 * `collaborationEventFromRow` in `sqlite-store.ts`, with one difference: a
 * malformed JSON column quarantines the row instead of reading as empty,
 * because migrating that row would silently drop data. The tests check the
 * decode against `SQLiteControlPlaneStore` itself.
 */
import { requireSpineValue } from "./types.js";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import {
  WORK_CLAIM_METADATA_KEY,
  WORK_REVISION_METADATA_KEY,
  WORK_SWARM_NODE_METADATA_KEY,
  type CollaborationEvent,
  type WorkItemRecord,
} from "@openscout/protocol";
import { openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import { initializeSpineSchema } from "./schema.js";
import {
  canonicalWorkJson,
  decodeWorkEvent,
  decodeWorkRead,
  encodeWorkEvent,
  encodeWorkRecord,
  normalizeWorkEdgeSet,
  readWorkRow,
  WORK_EDGE_KINDS,
  WorkCommitError,
  type StoredEventData,
  type WorkEdgeSets,
} from "./work-codec.js";
import {
  applyWorkMigrationPreflight,
  executeWorkCommit,
  setWorkMigrationPhase,
  WORK_COMMIT_STAGING_PHASES,
  type WorkCommit,
  type WorkCommitChange,
  type WorkCommitResult,
  type WorkMigrationPreflightReport,
} from "./work-commit.js";
import { classifyWorkGraph, type WorkGraphNode, type WorkNodeClassification } from "./work-graph.js";

export const CUTOVER_REHEARSAL_REPORT_VERSION = 1;
export const CUTOVER_REHEARSAL_DEFAULT_BATCH_SIZE = 500;
export const CUTOVER_REHEARSAL_MAX_BATCH_SIZE = 5_000;
/** Cap on every id sample and on the quarantine list. Counts are always complete. */
export const CUTOVER_REHEARSAL_DEFAULT_SAMPLE_LIMIT = 50;
export const CUTOVER_REHEARSAL_DEFAULT_QUARANTINE_LIMIT = 1_000;
/** Claim generation key the broker keeps beside `workClaim` (see `broker-work-claims.ts`). */
export const WORK_CLAIM_GENERATION_KEY = "workClaimGeneration";
/** `work_legacy_map.source` of everything the cutover took in from the aux store. */
export const WORK_CUTOVER_LEGACY_SOURCE = "control-plane";
const REHEARSAL_REQUESTER = "scout.cutover-rehearsal";
const CLAIM_GENERATION_SQL_PATH = `$.metadata.${WORK_CLAIM_GENERATION_KEY}`;
const CLAIM_SQL_PATH = `$.metadata.${WORK_CLAIM_METADATA_KEY}`;
const NODE_SQL_PATH = `$.metadata.${WORK_SWARM_NODE_METADATA_KEY}`;

export type CutoverSourcePaths = { spinePath: string; auxPath: string };

// ---------------------------------------------------------------------------
// Report types
// ---------------------------------------------------------------------------

export type IdSample = { count: number; sample: string[] };

export type AuxCutoverInventory = {
  path: string;
  hasCollaborationTables: boolean;
  workItems: number;
  /** Questions stay in the aux store; the cutover never stages them. */
  questions: number;
  otherRecords: number;
  /** Records whose `detail_json`, `labels_json` or `relations_json` is not valid JSON. */
  malformedJsonRecords: number;
  events: { workItem: number; question: number; other: number; orphan: number };
  claims: { withClaim: number; active: number; expired: number; withGeneration: number };
  parents: { workItemsWithParent: number; toWorkItem: number; toQuestion: number; missing: number };
  swarm: { nodes: number; needsEdges: number; feedsBackToEdges: number };
};

export type SpineCutoverInventory = {
  path: string;
  initialized: boolean;
  nodeId: string | null;
  schemaVersion: number | null;
  /** `work_migration.phase`, or null before the v3 preflight ran on the live store. */
  migrationPhase: string | null;
  work: number;
  workEvents: number;
  workEdges: number;
  /** Preview work rows whose authority is not this store's node. */
  foreignAuthorityWork: number;
  /** Aux work ids that already have a preview `work` row. Content is compared in the rehearsal. */
  overlappingPreviewIds: IdSample;
  peerMirror: { work: number; workDeleted: number; workEvent: number; origins: number };
  /** Aux work ids that a peer mirrors as its own live work. */
  foreignCopiesOfAuxIds: IdSample;
};

export type BoardCutoverInventory = {
  present: boolean;
  channels: number;
  messages: { live: number; deleted: number };
  /** Every row is an unsettled claim (settling deletes it); any row blocks the cutover. */
  claims: { unsettled: number; active: number; expired: number };
  batches: number;
  events: number;
};

export type CutoverInventory = {
  version: number;
  generatedAt: number;
  /** Clock used to decide whether a claim or lease is active. */
  now: number;
  aux: AuxCutoverInventory;
  spine: SpineCutoverInventory;
  board: BoardCutoverInventory;
  blockers: string[];
};

export type CutoverQuarantineReason =
  | "invalid_record"
  | "invalid_graph"
  | "invalid_event"
  | "parent_cycle"
  | "conflicting_preview_id"
  | "foreign_copy"
  | "unsettled_board_claim"
  | "dangling_edge_target"
  | "dangling_parent"
  | "stage_failed";

export type CutoverQuarantineEntry = {
  reason: CutoverQuarantineReason;
  scope: "work" | "event" | "edge" | "board_claim";
  id: string;
  /** True when the item still reached the staged Spine (the finding is about a reference, not lost data). */
  staged: boolean;
  message: string;
  details?: Record<string, unknown>;
};

export type GraphParityMismatch = {
  id: string;
  source: WorkNodeClassification | null;
  staged: WorkNodeClassification | null;
};

export type CutoverRehearsalReport = {
  version: number;
  generatedAt: number;
  nodeId: string;
  batchSize: number;
  limit: number | null;
  /** True when `limit` stopped the run before every work item was read. */
  truncated: boolean;
  inventory: CutoverInventory;
  source: { workItemsRead: number; eventsRead: number; questions: number };
  staged: {
    workItems: number;
    events: number;
    edges: { needs: number; feedsBackTo: number };
    commits: number;
    /** Preview rows identical to the source record; staged as usual. */
    previewMatches: number;
    /**
     * Rows an earlier cutover took in, unchanged on the Spine since (their
     * `work_legacy_map` digest still matches), restaged from the newer aux record.
     */
    previewRefreshes: number;
    preflightReady: boolean;
  };
  parity: {
    records: { checked: number; matched: number; mismatched: IdSample };
    edges: { checked: number; matched: number; mismatched: IdSample };
    events: { works: number; sourceEvents: number; stagedEvents: number; mismatched: IdSample };
    claims: { checked: number; active: number; matched: number; mismatched: IdSample };
    revisions: { checked: number; matched: number; mismatched: IdSample };
    graph: {
      checked: number;
      matched: number;
      mismatched: { count: number; sample: GraphParityMismatch[] };
      sourceBlocked: number;
      stagedBlocked: number;
      sourceBackEdges: number;
      stagedBackEdges: number;
    };
  };
  quarantine: CutoverQuarantineEntry[];
  quarantineCounts: Partial<Record<CutoverQuarantineReason, number>>;
  /** True when `quarantine` hit its cap; `quarantineCounts` stays complete. */
  quarantineTruncated: boolean;
  /** Why this source pair is not ready to cut over. Empty means ready. */
  blockers: string[];
  ready: boolean;
};

export type CutoverInventoryOptions = CutoverSourcePaths & {
  now?: number;
  batchSize?: number;
  sampleLimit?: number;
};

export type CutoverRehearsalOptions = CutoverInventoryOptions & {
  /** Node id the staged Spine claims authority as. */
  nodeId: string;
  /** Stop after this many aux work items. Omit to rehearse every work item. */
  limit?: number;
  quarantineLimit?: number;
};

// ---------------------------------------------------------------------------
// Read-only access
// ---------------------------------------------------------------------------

type Db = ControlPlaneSqliteDatabase;

export class CutoverRehearsalError extends Error {
  constructor(readonly code: "source_missing" | "invalid_options" | "source_unreadable", message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "CutoverRehearsalError";
  }
}

/** Opens one live store read-only, with `query_only`, inside one read snapshot. */
function openReadOnlySnapshot(path: string, role: "spine" | "aux"): Db {
  if (typeof path !== "string" || path.length === 0) {
    throw new CutoverRehearsalError("invalid_options", `${role}Path must be a file path.`, { role });
  }
  if (!existsSync(path)) {
    throw new CutoverRehearsalError("source_missing", `The ${role} store ${path} does not exist; pass the live file to rehearse against.`, { role, path });
  }
  let db: Db;
  try {
    db = openRuntimeSqliteDatabase(path, { readonly: true });
  } catch (error) {
    throw new CutoverRehearsalError("source_unreadable", `Cannot open the ${role} store ${path} read-only: ${(error as Error).message}`, { role, path });
  }
  try {
    db.exec("PRAGMA query_only = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    // A deferred read transaction pins one snapshot for every page that follows.
    db.exec("BEGIN DEFERRED;");
    db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
  } catch (error) {
    db.close?.();
    throw new CutoverRehearsalError("source_unreadable", `Cannot read the ${role} store ${path}: ${(error as Error).message}`, { role, path });
  }
  return db;
}

function closeSnapshot(db: Db | undefined): void {
  if (!db) return;
  try { db.exec("ROLLBACK;"); } catch {}
  try { db.close?.(); } catch {}
}

function tableNames(db: Db): Set<string> {
  return new Set(db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
}

const count = (db: Db, sql: string, ...params: unknown[]): number =>
  Number(db.query<{ n: number }>(sql).get(...params)?.n ?? 0);

export function boundedBatch(value: number | undefined, fallback: number, field: string, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new CutoverRehearsalError("invalid_options", `${field} must be an integer from 1 to ${max}.`, { field, value });
  }
  return value;
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

/** Keyset pages over aux work item ids (no row bodies). */
function* pageAuxWorkIds(aux: Db, batchSize: number): Generator<string[]> {
  let cursor = "";
  for (;;) {
    const ids = aux.query<{ id: string }>(
      "SELECT id FROM collaboration_records WHERE kind = 'work_item' AND id > ? ORDER BY id LIMIT ?",
    ).all(cursor, batchSize).map((row) => row.id);
    if (ids.length === 0) return;
    yield ids;
    cursor = ids[ids.length - 1];
    if (ids.length < batchSize) return;
  }
}

class Sampler {
  count = 0;
  readonly sample: string[] = [];
  constructor(private readonly limit: number) {}
  add(id: string): void {
    this.count += 1;
    if (this.sample.length < this.limit) this.sample.push(id);
  }
  toJSON(): IdSample {
    return { count: this.count, sample: [...this.sample] };
  }
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

function inventoryAux(aux: Db, path: string, now: number): AuxCutoverInventory {
  const tables = tableNames(aux);
  const empty: AuxCutoverInventory = {
    path,
    hasCollaborationTables: false,
    workItems: 0,
    questions: 0,
    otherRecords: 0,
    malformedJsonRecords: 0,
    events: { workItem: 0, question: 0, other: 0, orphan: 0 },
    claims: { withClaim: 0, active: 0, expired: 0, withGeneration: 0 },
    parents: { workItemsWithParent: 0, toWorkItem: 0, toQuestion: 0, missing: 0 },
    swarm: { nodes: 0, needsEdges: 0, feedsBackToEdges: 0 },
  };
  if (!tables.has("collaboration_records") || !tables.has("collaboration_events")) return empty;
  const kinds = aux.query<{ kind: string; n: number }>("SELECT kind, COUNT(*) AS n FROM collaboration_records GROUP BY kind").all();
  const byKind = new Map(kinds.map((row) => [row.kind, Number(row.n)]));
  const workItems = byKind.get("work_item") ?? 0;
  const questions = byKind.get("question") ?? 0;
  const otherRecords = [...byKind.entries()].filter(([kind]) => kind !== "work_item" && kind !== "question").reduce((sum, [, n]) => sum + n, 0);

  const malformedJsonRecords = count(aux, `SELECT COUNT(*) AS n FROM collaboration_records
    WHERE (detail_json IS NOT NULL AND detail_json != '' AND NOT json_valid(detail_json))
       OR (labels_json IS NOT NULL AND labels_json != '' AND NOT json_valid(labels_json))
       OR (relations_json IS NOT NULL AND relations_json != '' AND NOT json_valid(relations_json))`);

  const eventKinds = aux.query<{ record_kind: string; n: number }>(
    "SELECT record_kind, COUNT(*) AS n FROM collaboration_events GROUP BY record_kind",
  ).all();
  const eventsByKind = new Map(eventKinds.map((row) => [row.record_kind, Number(row.n)]));
  const events = {
    workItem: eventsByKind.get("work_item") ?? 0,
    question: eventsByKind.get("question") ?? 0,
    other: [...eventsByKind.entries()].filter(([kind]) => kind !== "work_item" && kind !== "question").reduce((sum, [, n]) => sum + n, 0),
    orphan: count(aux, "SELECT COUNT(*) AS n FROM collaboration_events e WHERE NOT EXISTS (SELECT 1 FROM collaboration_records r WHERE r.id = e.record_id)"),
  };

  const validDetail = "kind = 'work_item' AND json_valid(detail_json)";
  const claimRow = aux.query<{ with_claim: number; active: number; with_generation: number }>(
    `SELECT
       SUM(CASE WHEN json_type(detail_json, '${CLAIM_SQL_PATH}') = 'object' THEN 1 ELSE 0 END) AS with_claim,
       SUM(CASE WHEN json_type(detail_json, '${CLAIM_SQL_PATH}') = 'object'
                 AND json_extract(detail_json, '${CLAIM_SQL_PATH}.leaseExpiresAt') > ? THEN 1 ELSE 0 END) AS active,
       SUM(CASE WHEN json_type(detail_json, '${CLAIM_GENERATION_SQL_PATH}') IN ('integer', 'real') THEN 1 ELSE 0 END) AS with_generation
     FROM collaboration_records WHERE ${validDetail}`,
  ).get(now);
  const withClaim = Number(claimRow?.with_claim ?? 0);
  const active = Number(claimRow?.active ?? 0);

  const parentRow = aux.query<{ with_parent: number; to_work: number; to_question: number; missing: number }>(
    `SELECT
       COUNT(*) AS with_parent,
       SUM(CASE WHEN p.kind = 'work_item' THEN 1 ELSE 0 END) AS to_work,
       SUM(CASE WHEN p.kind = 'question' THEN 1 ELSE 0 END) AS to_question,
       SUM(CASE WHEN p.id IS NULL THEN 1 ELSE 0 END) AS missing
     FROM collaboration_records c LEFT JOIN collaboration_records p ON p.id = c.parent_id
     WHERE c.kind = 'work_item' AND c.parent_id IS NOT NULL`,
  ).get();

  const swarmRow = aux.query<{ nodes: number; needs: number; feeds: number }>(
    `SELECT
       SUM(CASE WHEN json_type(detail_json, '${NODE_SQL_PATH}') = 'object' THEN 1 ELSE 0 END) AS nodes,
       SUM(CASE WHEN json_type(detail_json, '${NODE_SQL_PATH}.needs') = 'array'
                THEN json_array_length(detail_json, '${NODE_SQL_PATH}.needs') ELSE 0 END) AS needs,
       SUM(CASE WHEN json_type(detail_json, '${NODE_SQL_PATH}.feedsBackTo') = 'array'
                THEN json_array_length(detail_json, '${NODE_SQL_PATH}.feedsBackTo') ELSE 0 END) AS feeds
     FROM collaboration_records WHERE ${validDetail}`,
  ).get();

  return {
    path,
    hasCollaborationTables: true,
    workItems,
    questions,
    otherRecords,
    malformedJsonRecords,
    events,
    claims: {
      withClaim,
      active,
      expired: withClaim - active,
      withGeneration: Number(claimRow?.with_generation ?? 0),
    },
    parents: {
      workItemsWithParent: Number(parentRow?.with_parent ?? 0),
      toWorkItem: Number(parentRow?.to_work ?? 0),
      toQuestion: Number(parentRow?.to_question ?? 0),
      missing: Number(parentRow?.missing ?? 0),
    },
    swarm: {
      nodes: Number(swarmRow?.nodes ?? 0),
      needsEdges: Number(swarmRow?.needs ?? 0),
      feedsBackToEdges: Number(swarmRow?.feeds ?? 0),
    },
  };
}

function inventorySpine(spine: Db, aux: Db, auxHasRecords: boolean, path: string, batchSize: number, sampleLimit: number): SpineCutoverInventory {
  const tables = tableNames(spine);
  const overlapping = new Sampler(sampleLimit);
  const foreignCopies = new Sampler(sampleLimit);
  const base: SpineCutoverInventory = {
    path,
    initialized: false,
    nodeId: null,
    schemaVersion: null,
    migrationPhase: null,
    work: 0,
    workEvents: 0,
    workEdges: 0,
    foreignAuthorityWork: 0,
    overlappingPreviewIds: overlapping.toJSON(),
    peerMirror: { work: 0, workDeleted: 0, workEvent: 0, origins: 0 },
    foreignCopiesOfAuxIds: foreignCopies.toJSON(),
  };
  if (!tables.has("store_meta")) return base;
  const meta = spine.query<{ node_id: string; schema_version: number }>("SELECT node_id, schema_version FROM store_meta WHERE singleton = 1").get();
  const hasWork = tables.has("work") && tables.has("work_event") && tables.has("work_edge");
  const hasMirror = tables.has("peer_mirror");
  if (auxHasRecords && (hasWork || hasMirror)) {
    for (const ids of pageAuxWorkIds(aux, batchSize)) {
      const marks = placeholders(ids.length);
      if (hasWork) {
        for (const row of spine.query<{ id: string }>(`SELECT id FROM work WHERE id IN (${marks}) ORDER BY id`).all(...ids)) overlapping.add(row.id);
      }
      if (hasMirror) {
        for (const row of spine.query<{ id: string }>(
          `SELECT DISTINCT id FROM peer_mirror WHERE coll = 'work' AND deleted = 0 AND id IN (${marks}) ORDER BY id`,
        ).all(...ids)) foreignCopies.add(row.id);
      }
    }
  }
  return {
    ...base,
    initialized: Boolean(meta),
    nodeId: meta?.node_id ?? null,
    schemaVersion: meta?.schema_version ?? null,
    migrationPhase: tables.has("work_migration")
      ? spine.query<{ phase: string }>("SELECT phase FROM work_migration WHERE singleton = 1").get()?.phase ?? null
      : null,
    work: hasWork ? count(spine, "SELECT COUNT(*) AS n FROM work") : 0,
    workEvents: hasWork ? count(spine, "SELECT COUNT(*) AS n FROM work_event") : 0,
    workEdges: hasWork ? count(spine, "SELECT COUNT(*) AS n FROM work_edge") : 0,
    foreignAuthorityWork: hasWork && meta
      ? count(spine, "SELECT COUNT(*) AS n FROM work WHERE authority_node_id != ?", meta.node_id)
      : 0,
    overlappingPreviewIds: overlapping.toJSON(),
    peerMirror: hasMirror
      ? {
        work: count(spine, "SELECT COUNT(*) AS n FROM peer_mirror WHERE coll = 'work' AND deleted = 0"),
        workDeleted: count(spine, "SELECT COUNT(*) AS n FROM peer_mirror WHERE coll = 'work' AND deleted = 1"),
        workEvent: count(spine, "SELECT COUNT(*) AS n FROM peer_mirror WHERE coll = 'work_event' AND deleted = 0"),
        origins: count(spine, "SELECT COUNT(DISTINCT origin_node_id) AS n FROM peer_mirror WHERE coll IN ('work', 'work_event')"),
      }
      : base.peerMirror,
    foreignCopiesOfAuxIds: foreignCopies.toJSON(),
  };
}

function inventoryBoard(aux: Db, now: number): BoardCutoverInventory {
  const tables = tableNames(aux);
  const has = (name: string) => tables.has(name);
  const present = ["channels", "messages", "claims", "batches", "events"].some((suffix) => has(`local_board_${suffix}`));
  return {
    present,
    channels: has("local_board_channels") ? count(aux, "SELECT COUNT(*) AS n FROM local_board_channels") : 0,
    messages: has("local_board_messages")
      ? {
        live: count(aux, "SELECT COUNT(*) AS n FROM local_board_messages WHERE deleted = 0"),
        deleted: count(aux, "SELECT COUNT(*) AS n FROM local_board_messages WHERE deleted != 0"),
      }
      : { live: 0, deleted: 0 },
    claims: has("local_board_claims")
      ? {
        unsettled: count(aux, "SELECT COUNT(*) AS n FROM local_board_claims"),
        active: count(aux, "SELECT COUNT(*) AS n FROM local_board_claims WHERE until > ?", now),
        expired: count(aux, "SELECT COUNT(*) AS n FROM local_board_claims WHERE until <= ?", now),
      }
      : { unsettled: 0, active: 0, expired: 0 },
    batches: has("local_board_batches") ? count(aux, "SELECT COUNT(*) AS n FROM local_board_batches") : 0,
    events: has("local_board_events") ? count(aux, "SELECT COUNT(*) AS n FROM local_board_events") : 0,
  };
}

function inventoryBlockers(inventory: Omit<CutoverInventory, "blockers">): string[] {
  const blockers: string[] = [];
  const { aux, spine, board } = inventory;
  if (!aux.hasCollaborationTables) blockers.push("The aux store has no collaboration_records/collaboration_events tables.");
  if (!spine.initialized) blockers.push("The Spine store is not initialized (no store_meta row).");
  if (aux.claims.active > 0) blockers.push(`Settle ${aux.claims.active} active work claim(s) in aux before cutover.`);
  if (aux.malformedJsonRecords > 0) blockers.push(`${aux.malformedJsonRecords} aux record(s) hold malformed JSON.`);
  if (aux.events.orphan > 0) blockers.push(`${aux.events.orphan} aux collaboration event(s) name a missing record.`);
  if (spine.foreignAuthorityWork > 0) blockers.push(`${spine.foreignAuthorityWork} preview work row(s) carry a foreign authority node.`);
  if (spine.foreignCopiesOfAuxIds.count > 0) blockers.push(`${spine.foreignCopiesOfAuxIds.count} aux work id(s) are mirrored from a peer as foreign work.`);
  if (board.claims.unsettled > 0) blockers.push(`${board.claims.unsettled} local_board_claims row(s) are unsettled (${board.claims.active} active).`);
  return blockers;
}

/** Inventory over two open handles (the apply reads them inside its locks). */
export function buildInventory(aux: Db, spine: Db, paths: CutoverSourcePaths, now: number, batchSize: number, sampleLimit: number): CutoverInventory {
  const auxInventory = inventoryAux(aux, paths.auxPath, now);
  const partial = {
    version: CUTOVER_REHEARSAL_REPORT_VERSION,
    generatedAt: Date.now(),
    now,
    aux: auxInventory,
    spine: inventorySpine(spine, aux, auxInventory.hasCollaborationTables, paths.spinePath, batchSize, sampleLimit),
    board: inventoryBoard(aux, now),
  };
  return { ...partial, blockers: inventoryBlockers(partial) };
}

/**
 * Counts what a cutover would move, keep and block on, reading both stores
 * strictly read-only. Never writes either file.
 */
export function inventoryCutoverSources(options: CutoverInventoryOptions): CutoverInventory {
  const now = options.now ?? Date.now();
  const batchSize = boundedBatch(options.batchSize, CUTOVER_REHEARSAL_DEFAULT_BATCH_SIZE, "batchSize", CUTOVER_REHEARSAL_MAX_BATCH_SIZE);
  const sampleLimit = boundedBatch(options.sampleLimit, CUTOVER_REHEARSAL_DEFAULT_SAMPLE_LIMIT, "sampleLimit");
  let aux: Db | undefined;
  let spine: Db | undefined;
  try {
    aux = openReadOnlySnapshot(options.auxPath, "aux");
    spine = openReadOnlySnapshot(options.spinePath, "spine");
    return buildInventory(aux, spine, options, now, batchSize, sampleLimit);
  } finally {
    closeSnapshot(spine);
    closeSnapshot(aux);
  }
}

// ---------------------------------------------------------------------------
// Aux decoding (mirrors sqlite-store.ts, strict about malformed JSON)
// ---------------------------------------------------------------------------

type AuxRecordRow = {
  id: string;
  kind: string;
  state: string;
  acceptance_state: string;
  title: string;
  summary: string | null;
  created_by_id: string;
  owner_id: string | null;
  next_move_owner_id: string | null;
  conversation_id: string | null;
  parent_id: string | null;
  priority: string | null;
  labels_json: string | null;
  relations_json: string | null;
  detail_json: string | null;
  created_at: number;
  updated_at: number;
};

type AuxEventRow = {
  id: string;
  record_id: string;
  record_kind: string;
  kind: string;
  actor_id: string;
  summary: string | null;
  metadata_json: string | null;
  created_at: number;
};

class MalformedJsonError extends Error {}

function strictJson<T>(value: string | null, column: string, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new MalformedJsonError(`${column} is not valid JSON.`);
  }
}

/** The work item `SQLiteControlPlaneStore` would read from this row. */
export function decodeAuxWorkItemRow(row: AuxRecordRow): WorkItemRecord {
  const detail = strictJson<Record<string, unknown>>(row.detail_json, "detail_json", {});
  return {
    id: row.id,
    kind: "work_item",
    title: row.title,
    summary: row.summary ?? undefined,
    createdById: row.created_by_id,
    ownerId: row.owner_id ?? undefined,
    nextMoveOwnerId: row.next_move_owner_id ?? undefined,
    conversationId: row.conversation_id ?? undefined,
    parentId: row.parent_id ?? undefined,
    priority: (row.priority ?? undefined) as WorkItemRecord["priority"],
    labels: strictJson<string[] | undefined>(row.labels_json, "labels_json", undefined),
    relations: strictJson<WorkItemRecord["relations"]>(row.relations_json, "relations_json", undefined),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    metadata: (detail as { metadata?: Record<string, unknown> }).metadata,
    state: row.state as WorkItemRecord["state"],
    acceptanceState: row.acceptance_state as WorkItemRecord["acceptanceState"],
    requestedById: detail.requestedById as string | undefined,
    waitingOn: detail.waitingOn as WorkItemRecord["waitingOn"],
    progress: detail.progress as WorkItemRecord["progress"],
    startedAt: detail.startedAt as number | undefined,
    reviewRequestedAt: detail.reviewRequestedAt as number | undefined,
    completedAt: detail.completedAt as number | undefined,
    externalContext: detail.externalContext as WorkItemRecord["externalContext"],
    runContract: detail.runContract as WorkItemRecord["runContract"],
  };
}

/** The collaboration event `SQLiteControlPlaneStore` would read from this row. */
export function decodeAuxEventRow(row: AuxEventRow): CollaborationEvent {
  const metadata = strictJson<Record<string, unknown> | null | undefined>(row.metadata_json, "metadata_json", undefined);
  return {
    id: row.id,
    recordId: row.record_id,
    recordKind: row.record_kind as CollaborationEvent["recordKind"],
    kind: row.kind as CollaborationEvent["kind"],
    actorId: row.actor_id,
    summary: row.summary ?? undefined,
    metadata: metadata === null ? undefined : metadata,
    at: row.created_at,
  };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalized record hash: canonical JSON with node edge sets sorted and
 * unique (and present as `[]` when absent), as a Spine compatibility read
 * returns them.
 */
export function normalizedWorkRecordHash(record: WorkItemRecord): string {
  const copy = JSON.parse(canonicalWorkJson(record)) as Record<string, unknown>;
  const metadata = copy.metadata as Record<string, unknown> | undefined;
  const node = metadata?.[WORK_SWARM_NODE_METADATA_KEY];
  if (isPlainObject(node)) {
    for (const kind of WORK_EDGE_KINDS) node[kind] = normalizeWorkEdgeSet(node[kind] ?? [], kind);
  }
  return sha256(canonicalWorkJson(copy));
}

export function normalizedWorkEventHash(event: CollaborationEvent): string {
  return sha256(canonicalWorkJson(event));
}

// ---------------------------------------------------------------------------
// Graph index
// ---------------------------------------------------------------------------

type GraphEntry = {
  state: string;
  parentId: string | null;
  /** Null when the record has no `metadata.workSwarmNode`. */
  rootWorkId: string | null;
  needs: string[];
  feedsBackTo: string[];
  rootOrder?: string[];
};

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

function parseJsonOrNull(value: string | null): unknown {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

/** Compact source index: one keyset-paged pass that reads only graph columns. */
function buildSourceGraphIndex(aux: Db, batchSize: number): Map<string, GraphEntry> {
  const index = new Map<string, GraphEntry>();
  let cursor = "";
  for (;;) {
    const rows = aux.query<{ id: string; state: string; parent_id: string | null; node_json: string | null; order_json: string | null }>(
      `SELECT id, state, parent_id,
         CASE WHEN json_valid(detail_json) AND json_type(detail_json, '${NODE_SQL_PATH}') = 'object'
              THEN json_extract(detail_json, '${NODE_SQL_PATH}') END AS node_json,
         CASE WHEN json_valid(detail_json) AND json_extract(detail_json, '$.metadata.workSwarm.version') = 1
              AND json_type(detail_json, '$.metadata.workSwarm.taskWorkIds') = 'array'
              THEN json_extract(detail_json, '$.metadata.workSwarm.taskWorkIds') END AS order_json
       FROM collaboration_records WHERE kind = 'work_item' AND id > ? ORDER BY id LIMIT ?`,
    ).all(cursor, batchSize);
    if (rows.length === 0) break;
    for (const row of rows) {
      const node = parseJsonOrNull(row.node_json);
      const order = parseJsonOrNull(row.order_json);
      index.set(row.id, {
        state: row.state,
        parentId: row.parent_id,
        rootWorkId: isPlainObject(node) && typeof node.rootWorkId === "string" ? node.rootWorkId : null,
        needs: isPlainObject(node) ? [...new Set(stringArray(node.needs))].sort() : [],
        feedsBackTo: isPlainObject(node) ? [...new Set(stringArray(node.feedsBackTo))].sort() : [],
        ...(Array.isArray(order) ? { rootOrder: stringArray(order) } : {}),
      });
    }
    cursor = rows[rows.length - 1].id;
    if (rows.length < batchSize) break;
  }
  return index;
}

function buildStagedGraphIndex(staged: Db): Map<string, GraphEntry> {
  const index = new Map<string, GraphEntry>();
  const edges = new Map<string, WorkEdgeSets>();
  for (const row of staged.query<{ source_id: string; kind: "needs" | "feedsBackTo"; target_id: string }>(
    "SELECT source_id, kind, target_id FROM work_edge ORDER BY source_id, kind, target_id",
  ).all()) {
    const sets = edges.get(row.source_id) ?? { needs: [], feedsBackTo: [] };
    sets[row.kind].push(row.target_id);
    edges.set(row.source_id, sets);
  }
  for (const row of staged.query<{ id: string; status: string; data_json: string }>("SELECT id, status, data_json FROM work ORDER BY id").all()) {
    const data = JSON.parse(row.data_json) as Record<string, unknown>;
    const metadata = data.metadata as Record<string, unknown> | undefined;
    const node = metadata?.[WORK_SWARM_NODE_METADATA_KEY];
    const swarm = metadata?.workSwarm as Record<string, unknown> | undefined;
    const sets = edges.get(row.id) ?? { needs: [], feedsBackTo: [] };
    index.set(row.id, {
      state: row.status,
      parentId: typeof data.parentId === "string" ? data.parentId : null,
      rootWorkId: isPlainObject(node) && typeof node.rootWorkId === "string" ? node.rootWorkId : null,
      needs: sets.needs,
      feedsBackTo: sets.feedsBackTo,
      ...(isPlainObject(swarm) && swarm.version === 1 && Array.isArray(swarm.taskWorkIds) ? { rootOrder: stringArray(swarm.taskWorkIds) } : {}),
    });
  }
  return index;
}

/**
 * Classifies every swarm node group by group (`rootWorkId`, in that root's
 * task order), as the broker does. Self-links are dropped (they are
 * quarantined separately) and parents play no part in readiness.
 */
function classifyIndex(
  index: ReadonlyMap<string, GraphEntry>,
  externalStates: ReadonlyMap<string, string>,
): { nodes: Map<string, WorkNodeClassification>; backEdges: number } {
  const nodes: WorkGraphNode[] = [];
  const rootOrders = new Map<string, readonly string[]>();
  for (const [id, entry] of index) {
    if (entry.rootOrder) rootOrders.set(id, entry.rootOrder);
    if (entry.rootWorkId === null) continue;
    nodes.push({
      id,
      rootWorkId: entry.rootWorkId,
      state: entry.state,
      needs: entry.needs.filter((target) => target !== id),
      feedsBackTo: entry.feedsBackTo.filter((target) => target !== id),
    });
  }
  const result = classifyWorkGraph(nodes, { rootOrders, externalStates });
  return { nodes: result.nodes, backEdges: result.backEdges.size };
}

/** Ids on a parent cycle among work items (descendants of a cycle are not on it). */
function findParentCycleMembers(index: ReadonlyMap<string, GraphEntry>): Set<string> {
  const members = new Set<string>();
  const done = new Set<string>();
  for (const start of index.keys()) {
    if (done.has(start)) continue;
    const path: string[] = [];
    const onPath = new Map<string, number>();
    let current: string | null = start;
    while (current && index.has(current) && !done.has(current)) {
      if (onPath.has(current)) {
        for (const id of path.slice(onPath.get(current))) members.add(id);
        break;
      }
      onPath.set(current, path.length);
      path.push(current);
      current = requireSpineValue(index.get(current), "parent entry").parentId;
    }
    for (const id of path) done.add(id);
  }
  return members;
}

// ---------------------------------------------------------------------------
// Rehearsal
// ---------------------------------------------------------------------------

class Quarantine {
  readonly entries: CutoverQuarantineEntry[] = [];
  readonly counts: Partial<Record<CutoverQuarantineReason, number>> = {};
  readonly excluded = new Set<string>();
  truncated = false;
  constructor(private readonly limit: number) {}
  add(entry: CutoverQuarantineEntry): void {
    this.counts[entry.reason] = (this.counts[entry.reason] ?? 0) + 1;
    if (entry.scope === "work" && !entry.staged) this.excluded.add(entry.id);
    if (this.entries.length < this.limit) this.entries.push(entry);
    else this.truncated = true;
  }
  get size(): number {
    return Object.values(this.counts).reduce((sum, n) => sum + (n ?? 0), 0);
  }
}

const errorDetails = (error: unknown): Record<string, unknown> =>
  error instanceof WorkCommitError ? { code: error.code, ...(error.details ? { details: error.details } : {}) } : {};

function sameClassification(a: WorkNodeClassification | undefined, b: WorkNodeClassification | undefined): boolean {
  if (!a || !b) return a === b;
  return a.blocked === b.blocked
    && canonicalWorkJson([...a.unmetNeeds].sort()) === canonicalWorkJson([...b.unmetNeeds].sort())
    && canonicalWorkJson([...a.loopTargets].sort()) === canonicalWorkJson([...b.loopTargets].sort());
}

/** What the staging core needs; the rehearsal and the apply differ only here. */
export type WorkCutoverStageContext = {
  /** Aux connection holding one read snapshot (or the write lock) for the whole run. */
  aux: Db;
  /** Spine the work is staged into; also the store preview rows are compared against. */
  staged: Db;
  inventory: CutoverInventory;
  preflight: WorkMigrationPreflightReport;
  nodeId: string;
  now: number;
  batchSize: number;
  sampleLimit: number;
  quarantineLimit: number;
  limit: number | null;
  commit: (commit: WorkCommit) => WorkCommitResult;
  /**
   * True: a failed batch commit is retried item by item and failures are
   * quarantined (each commit owns its transaction). False: any failed commit
   * throws, because inside one outer transaction it may have half-written.
   */
  isolateFailures: boolean;
  requesterId: string;
  /** Prefix of every commit's idempotency key; unique per apply run. */
  idemPrefix: string;
  intentOp: string;
  /** Called once per staged work record with its normalized source hash. */
  onStagedWork?: (id: string, hash: string) => void;
  /** Called once per source event a commit took in (new or already present). */
  onStagedEvent?: (event: CollaborationEvent) => void;
};

/**
 * Stages every aux work item into `ctx.staged` through the real codec and
 * `work.commit`, then proves record, event, claim, revision, edge and
 * readiness parity against the source. Shared by the rehearsal (a disposable
 * snapshot) and the apply (the live Spine inside one transaction).
 */
export function stageWorkCutover(ctx: WorkCutoverStageContext): CutoverRehearsalReport {
  const { aux, staged, inventory, preflight, nodeId, now, batchSize, sampleLimit, quarantineLimit, limit } = ctx;
  const spine = staged;
  const quarantine = new Quarantine(quarantineLimit);
  const spineTables = tableNames(spine);
  const spineHasWork = spineTables.has("work") && spineTables.has("work_edge");
  const spineHasMirror = spineTables.has("peer_mirror");
  const spineHasLegacyMap = spineTables.has("work_legacy_map");

  const counters = {
    workItemsRead: 0,
    eventsRead: 0,
    stagedWork: 0,
    stagedEvents: 0,
    commits: 0,
    previewMatches: 0,
    previewRefreshes: 0,
  };
  const records = { checked: 0, matched: 0, mismatched: new Sampler(sampleLimit) };
  const edgeParity = { checked: 0, matched: 0, mismatched: new Sampler(sampleLimit) };
  const eventParity = { works: 0, sourceEvents: 0, stagedEvents: 0, mismatched: new Sampler(sampleLimit) };
  const claims = { checked: 0, active: 0, matched: 0, mismatched: new Sampler(sampleLimit) };
  const revisions = { checked: 0, matched: 0, mismatched: new Sampler(sampleLimit) };

  // Unsettled board claims block the cutover whatever happens to work items.
  if (inventory.board.present && tableNames(aux).has("local_board_claims")) {
    let claimCursor = "";
    for (;;) {
      const rows = aux.query<{ task_id: string; epoch: number; actor: string; until: number }>(
        "SELECT task_id, epoch, actor, until FROM local_board_claims WHERE task_id > ? ORDER BY task_id LIMIT ?",
      ).all(claimCursor, batchSize);
      for (const row of rows) {
        // The claim token is a live grant: it never enters the report.
        quarantine.add({
          reason: "unsettled_board_claim",
          scope: "board_claim",
          id: row.task_id,
          staged: false,
          message: `Board task ${row.task_id} has an unsettled claim by ${row.actor}; settle or release it before the cutover.`,
          details: { actor: row.actor, epoch: row.epoch, until: row.until, active: row.until > now },
        });
      }
      if (rows.length < batchSize) break;
      claimCursor = rows[rows.length - 1].task_id;
    }
  }

  if (!inventory.aux.hasCollaborationTables) {
    return finish();
  }

  // Pass 1: the compact graph index of the ids this run covers.
  let limitIds: Set<string> | null = null;
  let truncated = false;
  if (limit !== null) {
    const ids = aux.query<{ id: string }>("SELECT id FROM collaboration_records WHERE kind = 'work_item' ORDER BY id LIMIT ?").all(limit + 1).map((row) => row.id);
    truncated = ids.length > limit;
    limitIds = new Set(ids.slice(0, limit));
  }
  const fullSourceIndex = buildSourceGraphIndex(aux, batchSize);
  const sourceIndex = limitIds ? new Map([...fullSourceIndex].filter(([id]) => limitIds.has(id))) : fullSourceIndex;

  const cycleMembers = findParentCycleMembers(fullSourceIndex);
  for (const id of [...cycleMembers].filter((id) => sourceIndex.has(id)).sort()) {
    quarantine.add({
      reason: "parent_cycle",
      scope: "work",
      id,
      staged: false,
      message: `Work ${id} is on a parent cycle; work.commit would refuse it. Break the cycle in the broker first.`,
      details: { parentId: requireSpineValue(fullSourceIndex.get(id), "source entry").parentId },
    });
  }

  // Parents that resolve to neither a work item nor a question.
  const missingParents = [...sourceIndex.entries()].filter(([, entry]) => entry.parentId && !fullSourceIndex.has(entry.parentId));
  for (let offset = 0; offset < missingParents.length; offset += batchSize) {
    const slice = missingParents.slice(offset, offset + batchSize);
    const parentIds = [...new Set(slice.map(([, entry]) => entry.parentId))];
    const found = new Set(aux.query<{ id: string }>(`SELECT id FROM collaboration_records WHERE id IN (${placeholders(parentIds.length)})`).all(...parentIds).map((row) => row.id));
    for (const [id, entry] of slice) {
      if (!entry.parentId || found.has(entry.parentId)) continue;
      quarantine.add({
        reason: "dangling_parent",
        scope: "work",
        id,
        staged: true,
        message: `Work ${id} names parent ${entry.parentId}, which does not exist in the aux store.`,
        details: { parentId: entry.parentId },
      });
    }
  }

  // Edge targets that are not aux work items.
  for (const [id, entry] of sourceIndex) {
    for (const kind of WORK_EDGE_KINDS) {
      for (const target of entry[kind]) {
        if (target === id || fullSourceIndex.has(target)) continue;
        quarantine.add({
          reason: "dangling_edge_target",
          scope: "edge",
          id,
          staged: true,
          message: `Work ${id} ${kind} ${target}, which is not a work item in the aux store.`,
          details: { kind, target },
        });
      }
    }
  }

  // Pass 2: stage page by page.
  let cursor = "";
  let processed = 0;
  let commitSerial = 0;
  for (;;) {
    const take = limit === null ? batchSize : Math.min(batchSize, limit - processed);
    if (take <= 0) break;
    const rows = aux.query<AuxRecordRow>(
      "SELECT * FROM collaboration_records WHERE kind = 'work_item' AND id > ? ORDER BY id LIMIT ?",
    ).all(cursor, take);
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;
    processed += rows.length;
    counters.workItemsRead += rows.length;

    const batch = new Map<string, { record: WorkItemRecord; hash: string }>();
    for (const row of rows) {
      if (quarantine.excluded.has(row.id)) continue;
      let record: WorkItemRecord;
      try {
        record = decodeAuxWorkItemRow(row);
        const encoded = encodeWorkRecord(record, { authorityNodeId: nodeId });
        for (const kind of WORK_EDGE_KINDS) {
          if (encoded.edges[kind]?.includes(record.id)) {
            throw new WorkCommitError(400, "invalid_graph", `Work ${record.id} lists itself in ${kind}.`, { id: record.id, kind });
          }
        }
        batch.set(row.id, { record, hash: normalizedWorkRecordHash(record) });
      } catch (error) {
        const graph = error instanceof WorkCommitError && error.code === "invalid_graph";
        quarantine.add({
          reason: graph ? "invalid_graph" : "invalid_record",
          scope: "work",
          id: row.id,
          staged: false,
          message: (error as Error).message,
          details: errorDetails(error),
        });
      }
    }

    const previewRevs = new Map<string, number>();
    if (batch.size > 0 && spineHasWork) {
      const ids = [...batch.keys()];
      for (const row of spine.query<{ id: string }>(`SELECT id FROM work WHERE id IN (${placeholders(ids.length)}) ORDER BY id`).all(...ids)) {
        const preview = readWorkRow(spine, row.id);
        const source = requireSpineValue(batch.get(row.id), "source row");
        let previewHash: string | null = null;
        try { previewHash = preview ? normalizedWorkRecordHash(decodeWorkRead(preview).record) : null; } catch {}
        const sameAuthority = preview?.authorityNodeId === inventory.spine.nodeId;
        if (preview && previewHash === source.hash && sameAuthority) {
          previewRevs.set(row.id, preview.rev);
          counters.previewMatches += 1;
          continue;
        }
        // A row an earlier cutover took in and the Spine never changed since
        // (a rollback handed work back to the aux store): the aux record is newer.
        const legacyDigest = spineHasLegacyMap
          ? spine.query<{ digest: string }>(
            "SELECT digest FROM work_legacy_map WHERE source = ?1 AND kind = 'work' AND old_id = ?2",
          ).get(WORK_CUTOVER_LEGACY_SOURCE, row.id)?.digest ?? null
          : null;
        if (preview && sameAuthority && previewHash !== null && legacyDigest === previewHash) {
          previewRevs.set(row.id, preview.rev);
          counters.previewRefreshes += 1;
          continue;
        }
        batch.delete(row.id);
        quarantine.add({
          reason: "conflicting_preview_id",
          scope: "work",
          id: row.id,
          staged: false,
          message: `The live Spine already holds a preview work row ${row.id} that differs from the aux record.`,
          details: { previewRev: preview?.rev ?? null, previewAuthorityNodeId: preview?.authorityNodeId ?? null, contentMatches: previewHash === source.hash },
        });
      }
    }
    if (batch.size > 0 && spineHasMirror) {
      const ids = [...batch.keys()];
      for (const row of spine.query<{ id: string; origin_node_id: string }>(
        `SELECT id, MIN(origin_node_id) AS origin_node_id FROM peer_mirror
         WHERE coll = 'work' AND deleted = 0 AND id IN (${placeholders(ids.length)}) GROUP BY id ORDER BY id`,
      ).all(...ids)) {
        batch.delete(row.id);
        quarantine.add({
          reason: "foreign_copy",
          scope: "work",
          id: row.id,
          staged: false,
          message: `Peer ${row.origin_node_id} mirrors work ${row.id} as its own; two nodes would claim authority.`,
          details: { originNodeId: row.origin_node_id },
        });
      }
    }

    // Create every surviving record in one commit; isolate failures one by one.
    const revs = new Map<string, number>();
    const commitChanges = (changes: WorkCommitChange[], label: string): void => {
      const result = ctx.commit({
        requesterId: ctx.requesterId,
        allowPhase: WORK_COMMIT_STAGING_PHASES,
        idem: `${ctx.idemPrefix}${label}:${++commitSerial}`,
        intent: { op: ctx.intentOp, label, ids: changes.map((change) => change.record.id) },
        ts: now,
        changes,
      });
      counters.commits += 1;
      for (const work of result.works) revs.set(work.id, work.rev);
      counters.stagedEvents += result.eventIds.length;
    };
    if (batch.size > 0) {
      const changes = [...batch.values()].map(({ record }) => ({ record, expectedRev: previewRevs.get(record.id) ?? 0 }));
      try {
        commitChanges(changes, "stage");
      } catch (error) {
        // In one outer transaction a failed commit may have written part of itself: abort everything.
        if (!ctx.isolateFailures) throw error;
        for (const change of changes) {
          try {
            commitChanges([change], "stage-one");
          } catch (error) {
            batch.delete(change.record.id);
            quarantine.add({
              reason: error instanceof WorkCommitError && error.code === "invalid_graph" ? "invalid_graph" : "stage_failed",
              scope: "work",
              id: change.record.id,
              staged: false,
              message: (error as Error).message,
              details: errorDetails(error),
            });
          }
        }
      }
      counters.stagedWork += batch.size;
      for (const [id, { hash }] of batch) ctx.onStagedWork?.(id, hash);
    }

    // Events of this page, themselves keyset-paged.
    const sourceEventDigest = new Map<string, { n: number; hash: ReturnType<typeof createHash> }>();
    const pageIds = rows.map((row) => row.id);
    let eventCursor: [string, number, string] = ["", 0, ""];
    for (;;) {
      const eventRows = aux.query<AuxEventRow>(
        `SELECT * FROM collaboration_events
         WHERE record_id IN (${placeholders(pageIds.length)}) AND (record_id, created_at, id) > (?, ?, ?)
         ORDER BY record_id, created_at, id LIMIT ?`,
      ).all(...pageIds, ...eventCursor, batchSize);
      if (eventRows.length === 0) break;
      const last = eventRows[eventRows.length - 1];
      eventCursor = [last.record_id, last.created_at, last.id];
      counters.eventsRead += eventRows.length;
      const byWork = new Map<string, CollaborationEvent[]>();
      for (const row of eventRows) {
        if (!batch.has(row.record_id)) continue;
        let event: CollaborationEvent;
        try {
          event = decodeAuxEventRow(row);
          encodeWorkEvent(event);
        } catch (error) {
          quarantine.add({
            reason: "invalid_event",
            scope: "event",
            id: row.id,
            staged: false,
            message: (error as Error).message,
            details: { workId: row.record_id, recordKind: row.record_kind, ...errorDetails(error) },
          });
          continue;
        }
        const digest = sourceEventDigest.get(row.record_id) ?? { n: 0, hash: createHash("sha256") };
        digest.n += 1;
        digest.hash.update(normalizedWorkEventHash(event));
        sourceEventDigest.set(row.record_id, digest);
        const list = byWork.get(row.record_id) ?? [];
        list.push(event);
        byWork.set(row.record_id, list);
      }
      if (byWork.size > 0) {
        const changes = [...byWork.entries()].map(([id, events]) => ({
          record: requireSpineValue(batch.get(id), "batch record").record,
          expectedRev: revs.get(id) ?? 1,
          events,
        }));
        try {
          commitChanges(changes, "events");
          for (const change of changes) for (const item of change.events) ctx.onStagedEvent?.(item);
        } catch (error) {
          if (!ctx.isolateFailures) throw error;
          for (const change of changes) {
            for (const event of change.events) {
              quarantine.add({
                reason: "stage_failed",
                scope: "event",
                id: event.id,
                staged: false,
                message: (error as Error).message,
                details: { workId: change.record.id, ...errorDetails(error) },
              });
            }
          }
        }
      }
      if (eventRows.length < batchSize) break;
    }

    // Per-id parity for the staged part of this page.
    for (const [id, source] of batch) {
      const read = readWorkRow(staged, id);
      records.checked += 1;
      if (!read) {
        records.mismatched.add(id);
        continue;
      }
      const decoded = decodeWorkRead(read).record;
      if (normalizedWorkRecordHash(decoded) === source.hash) records.matched += 1;
      else records.mismatched.add(id);

      const sourceEntry = sourceIndex.get(id);
      edgeParity.checked += 1;
      if (sourceEntry && canonicalWorkJson([read.needs, read.feedsBackTo]) === canonicalWorkJson([sourceEntry.needs, sourceEntry.feedsBackTo])) {
        edgeParity.matched += 1;
      } else {
        edgeParity.mismatched.add(id);
      }

      const sourceClaim = source.record.metadata?.[WORK_CLAIM_METADATA_KEY];
      const sourceGeneration = source.record.metadata?.[WORK_CLAIM_GENERATION_KEY];
      if (sourceClaim !== undefined || sourceGeneration !== undefined) {
        claims.checked += 1;
        const leaseExpiresAt = isPlainObject(sourceClaim) ? sourceClaim.leaseExpiresAt : undefined;
        if (typeof leaseExpiresAt === "number" && leaseExpiresAt > now) claims.active += 1;
        const stagedMetadata = decoded.metadata ?? {};
        const same = canonicalWorkJson([sourceClaim ?? null, sourceGeneration ?? null])
          === canonicalWorkJson([stagedMetadata[WORK_CLAIM_METADATA_KEY] ?? null, stagedMetadata[WORK_CLAIM_GENERATION_KEY] ?? null]);
        if (same) claims.matched += 1;
        else claims.mismatched.add(id);
      }
      if (source.record.metadata?.[WORK_REVISION_METADATA_KEY] !== undefined) {
        revisions.checked += 1;
        if (decoded.metadata?.[WORK_REVISION_METADATA_KEY] === source.record.metadata[WORK_REVISION_METADATA_KEY]) revisions.matched += 1;
        else revisions.mismatched.add(id);
      }
    }

    // Staged events read back in the same order, compared digest to digest.
    const stagedIds = [...batch.keys()];
    const stagedEventDigest = new Map<string, { n: number; hash: ReturnType<typeof createHash> }>();
    if (stagedIds.length > 0) {
      let stagedCursor: [string, number, string] = ["", 0, ""];
      for (;;) {
        const eventRows = staged.query<{ id: string; work_id: string; created_at: number; data_json: string }>(
          `SELECT id, work_id, created_at, data_json FROM work_event
           WHERE work_id IN (${placeholders(stagedIds.length)}) AND (work_id, created_at, id) > (?, ?, ?)
           ORDER BY work_id, created_at, id LIMIT ?`,
        ).all(...stagedIds, ...stagedCursor, batchSize);
        if (eventRows.length === 0) break;
        const last = eventRows[eventRows.length - 1];
        stagedCursor = [last.work_id, last.created_at, last.id];
        for (const row of eventRows) {
          const digest = stagedEventDigest.get(row.work_id) ?? { n: 0, hash: createHash("sha256") };
          digest.n += 1;
          digest.hash.update(normalizedWorkEventHash(decodeWorkEvent(JSON.parse(row.data_json) as StoredEventData)));
          stagedEventDigest.set(row.work_id, digest);
        }
        if (eventRows.length < batchSize) break;
      }
    }
    for (const id of stagedIds) {
      const source = sourceEventDigest.get(id);
      const target = stagedEventDigest.get(id);
      eventParity.works += 1;
      eventParity.sourceEvents += source?.n ?? 0;
      eventParity.stagedEvents += target?.n ?? 0;
      const sourceKey = source ? `${source.n}:${source.hash.digest("hex")}` : "0";
      const targetKey = target ? `${target.n}:${target.hash.digest("hex")}` : "0";
      if (sourceKey !== targetKey) eventParity.mismatched.add(id);
    }

    if (rows.length < take) break;
  }

  // Graph parity over the staged ids.
  const sourceStates = new Map([...fullSourceIndex].map(([id, entry]) => [id, entry.state]));
  const sourceGraph = classifyIndex(sourceIndex, sourceStates);
  const stagedIndex = buildStagedGraphIndex(staged);
  const stagedStates = new Map([...stagedIndex].map(([id, entry]) => [id, entry.state]));
  // Work beyond `limit` is not lost, only not reached: answer for it from the source.
  if (truncated) {
    for (const [id, state] of sourceStates) if (!sourceIndex.has(id) && !stagedStates.has(id)) stagedStates.set(id, state);
  }
  const stagedGraph = classifyIndex(stagedIndex, stagedStates);
  const graph = {
    checked: 0,
    matched: 0,
    mismatched: { count: 0, sample: [] as GraphParityMismatch[] },
    sourceBlocked: [...sourceGraph.nodes.values()].filter((node) => node.blocked).length,
    stagedBlocked: [...stagedGraph.nodes.values()].filter((node) => node.blocked).length,
    sourceBackEdges: sourceGraph.backEdges,
    stagedBackEdges: stagedGraph.backEdges,
  };
  for (const id of [...new Set([...sourceGraph.nodes.keys(), ...stagedGraph.nodes.keys()])].sort()) {
    if (quarantine.excluded.has(id)) continue;
    graph.checked += 1;
    const source = sourceGraph.nodes.get(id);
    const target = stagedGraph.nodes.get(id);
    if (sameClassification(source, target)) {
      graph.matched += 1;
      continue;
    }
    graph.mismatched.count += 1;
    if (graph.mismatched.sample.length < sampleLimit) graph.mismatched.sample.push({ id, source: source ?? null, staged: target ?? null });
  }

  return finish({ truncated, graph });

  function finish(extra?: { truncated: boolean; graph: CutoverRehearsalReport["parity"]["graph"] }): CutoverRehearsalReport {
    const graphParity = extra?.graph ?? {
      checked: 0, matched: 0, mismatched: { count: 0, sample: [] }, sourceBlocked: 0, stagedBlocked: 0, sourceBackEdges: 0, stagedBackEdges: 0,
    };
    const edgeCounts = { needs: 0, feedsBackTo: 0 };
    for (const row of staged.query<{ kind: "needs" | "feedsBackTo"; n: number }>("SELECT kind, COUNT(*) AS n FROM work_edge GROUP BY kind").all()) {
      edgeCounts[row.kind] = Number(row.n);
    }
    const parity: CutoverRehearsalReport["parity"] = {
      records: { checked: records.checked, matched: records.matched, mismatched: records.mismatched.toJSON() },
      edges: { checked: edgeParity.checked, matched: edgeParity.matched, mismatched: edgeParity.mismatched.toJSON() },
      events: { works: eventParity.works, sourceEvents: eventParity.sourceEvents, stagedEvents: eventParity.stagedEvents, mismatched: eventParity.mismatched.toJSON() },
      claims: { checked: claims.checked, active: claims.active, matched: claims.matched, mismatched: claims.mismatched.toJSON() },
      revisions: { checked: revisions.checked, matched: revisions.matched, mismatched: revisions.mismatched.toJSON() },
      graph: graphParity,
    };
    const blockers = [...inventory.blockers.filter((blocker) => !/^\d+ local_board_claims/.test(blocker))];
    const truncatedRun = extra?.truncated ?? false;
    if (truncatedRun) blockers.push(`The rehearsal stopped at limit ${limit}; rehearse every work item before the cutover.`);
    if (quarantine.size > 0) {
      const summary = Object.entries(quarantine.counts).map(([reason, n]) => `${reason}=${n}`).join(", ");
      blockers.push(`${quarantine.size} item(s) quarantined (${summary}).`);
    }
    for (const [name, value] of Object.entries(parity)) {
      const mismatches = (value as { mismatched: { count: number } }).mismatched.count;
      if (mismatches > 0) blockers.push(`${mismatches} ${name} parity mismatch(es).`);
    }
    if (!preflight.ready) blockers.push("The staged Spine preflight reported rows that need repair.");
    return {
      version: CUTOVER_REHEARSAL_REPORT_VERSION,
      generatedAt: Date.now(),
      nodeId,
      batchSize,
      limit,
      truncated: truncatedRun,
      inventory,
      source: { workItemsRead: counters.workItemsRead, eventsRead: counters.eventsRead, questions: inventory.aux.questions },
      staged: {
        workItems: counters.stagedWork,
        events: counters.stagedEvents,
        edges: edgeCounts,
        commits: counters.commits,
        previewMatches: counters.previewMatches,
        previewRefreshes: counters.previewRefreshes,
        preflightReady: preflight.ready,
      },
      parity,
      quarantine: quarantine.entries,
      quarantineCounts: { ...quarantine.counts },
      quarantineTruncated: quarantine.truncated,
      blockers,
      ready: blockers.length === 0,
    };
  }
}

/**
 * Stages every aux work item into a disposable Spine snapshot through the
 * real codec and `work.commit`, then proves record, event, claim, revision,
 * edge and readiness parity. Both live stores stay untouched.
 */
export function rehearseWorkCutover(options: CutoverRehearsalOptions): CutoverRehearsalReport {
  const now = options.now ?? Date.now();
  const batchSize = boundedBatch(options.batchSize, CUTOVER_REHEARSAL_DEFAULT_BATCH_SIZE, "batchSize", CUTOVER_REHEARSAL_MAX_BATCH_SIZE);
  const sampleLimit = boundedBatch(options.sampleLimit, CUTOVER_REHEARSAL_DEFAULT_SAMPLE_LIMIT, "sampleLimit");
  const quarantineLimit = boundedBatch(options.quarantineLimit, CUTOVER_REHEARSAL_DEFAULT_QUARANTINE_LIMIT, "quarantineLimit");
  const limit = options.limit === undefined ? null : boundedBatch(options.limit, 0, "limit");
  if (typeof options.nodeId !== "string" || options.nodeId.trim() !== options.nodeId || options.nodeId.length === 0) {
    throw new CutoverRehearsalError("invalid_options", "nodeId must be a non-empty string with no surrounding whitespace.");
  }
  const nodeId = options.nodeId;

  let aux: Db | undefined;
  let tempDir: string | undefined;
  let staged: Db | undefined;
  try {
    aux = openReadOnlySnapshot(options.auxPath, "aux");
    const path = options.spinePath;
    if (path === ":memory:") {
      // Explicit synthetic fixture only. Missing files never fall back here.
      staged = openRuntimeSqliteDatabase(path, { create: true });
      initializeSpineSchema(staged, { nodeId });
    } else {
      if (!path || !existsSync(path)) {
        throw new CutoverRehearsalError("source_missing", `Spine store ${path} does not exist.`);
      }
      tempDir = mkdtempSync(join(tmpdir(), "scout-rehearsal-"));
      const copy = join(tempDir, "spine-rehearsal.sqlite");
      try {
        // VACUUM owns its transaction and must be allowed to write the destination.
        const live = openRuntimeSqliteDatabase(path, { readonly: true });
        try {
          live.exec("PRAGMA busy_timeout = 5000;");
          live.query("VACUUM INTO ?").run(copy);
        } finally {
          live.close?.();
        }
        staged = openRuntimeSqliteDatabase(copy, { create: false });
      } catch (error) {
        throw new CutoverRehearsalError("source_unreadable", `Cannot snapshot Spine ${path}: ${(error as Error).message}`);
      }
    }
    const inventory = buildInventory(aux, staged, options, now, batchSize, sampleLimit);
    if (inventory.spine.nodeId !== null && inventory.spine.nodeId !== nodeId) {
      inventory.blockers.push(`nodeId mismatch: requested ${nodeId}, live Spine belongs to ${inventory.spine.nodeId}.`);
    }
    if (inventory.spine.migrationPhase === "spine_authoritative") {
      inventory.blockers.push("The Spine is already authoritative for work; there is nothing to cut over.");
    }
    if (!inventory.spine.initialized) initializeSpineSchema(staged, { nodeId });
    const preflight = applyWorkMigrationPreflight(staged);
    // A rolled-back store re-enters through shadow, as the apply does.
    if (preflight.phase === "rolled_back") setWorkMigrationPhase(staged, "shadow", { expectedPhase: "rolled_back" });
    const target = staged;
    return stageWorkCutover({
      aux,
      staged: target,
      inventory,
      preflight,
      nodeId,
      now,
      batchSize,
      sampleLimit,
      quarantineLimit,
      limit,
      commit: (commit) => executeWorkCommit(target, commit),
      isolateFailures: true,
      requesterId: REHEARSAL_REQUESTER,
      idemPrefix: "",
      intentOp: "cutover.rehearsal",
    });
  } finally {
    try { staged?.close?.(); } catch {}
    closeSnapshot(aux);
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

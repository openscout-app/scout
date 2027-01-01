/**
 * `work.commit`: one atomic write of work items, their edge sets and their
 * events into the Spine, plus the schema v3 migration preflight.
 *
 * Neither function is wired into the broker yet. Both run against a Spine
 * database that `initializeSpineSchema` already opened at schema version 2,
 * and neither changes `store_meta.schema_version`: the v3 tables are
 * additive, so a v2 binary still opens the store.
 *
 * Authority fence. `work_migration.phase` says who owns work:
 *
 *   preflight ──> shadow ──> spine_authoritative ──> rolled_back
 *       ^           │                                     │
 *       └───────────┘<────────────────────────────────────┘
 *
 * Only `spine_authoritative` lets a default `work.commit` write. Staging,
 * rehearsal and drain writers name the phases they accept in `allowPhase`
 * (`WORK_COMMIT_STAGING_PHASES`, or `null` for a store that never ran the
 * preflight). A rollback records `reverse_watermark`, the Spine seq through
 * which reverse sync must cover; both watermarks only grow. Re-entering
 * `spine_authoritative` after a rollback needs the path back through
 * preflight or shadow and an explicit acknowledgement of that watermark.
 * The fence reads the phase inside the commit's own transaction.
 *
 * `executeWorkCommit` owns one `BEGIN IMMEDIATE` transaction.
 * `executeWorkCommitInTx` runs the same steps inside a transaction the caller
 * already holds, so one Spine transaction can also carry flights, legacy
 * mappings and manifests; it never begins, commits or rolls back.
 *
 * One commit, inside its transaction:
 *
 * 0. Check the authority fence.
 * 1. Look up the receipt for `(requester, 'work.commit', idem)`. A receipt
 *    whose intent hash matches replays its compact result; any other intent
 *    hash is a 409 `idempotency_conflict`.
 * 2. Check every `expectedRev` (`0` creates), or map a legacy
 *    `expectedRevision` to the row's `rev` (`resolveExpectedSpineRev`), and that this node is the
 *    authority of every work it writes.
 * 3. Plan feedback reopens for `handoff | review` transitions that ask for
 *    them, and reject self-links and parent loops.
 * 4. Write each changed work row before any edge (edges reference their
 *    source), replace only the edge sets supplied (`undefined` leaves a set
 *    unchanged, `[]` clears it), and insert the new immutable events. Each
 *    changed work gets `rev + 1` and one `log` put; each new event gets one
 *    `log` put. The first log row carries the scoped idempotency key, its
 *    siblings `NULL`.
 * 5. Write the receipt.
 *
 * A commit that changes nothing writes no log row, no rev and no event; it
 * still records its receipt so a retry with another intent is refused.
 * The caller notifies Spine head listeners with `result.seq`.
 */
import { createHash } from "node:crypto";
import type { CollaborationEvent, WorkItemRecord } from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import { fullLogKeyHeld, spineLogKey } from "./log-keys.js";
import { requireSpineValue, SpineError } from "./types.js";
import {
  canonicalWorkJson,
  resolveExpectedSpineRev,
  computeWorkIntentHash,
  decodeWorkRead,
  encodeWorkEvent,
  encodeWorkRecord,
  normalizeWorkEdgeSet,
  readWorkEventRow,
  readWorkRow,
  sameWorkEdgeSet,
  WORK_EDGE_KINDS,
  WorkCommitError,
  type StoredEvent,
  type StoredWork,
  type WorkEdgePatch,
  type WorkEdgeSets,
  type WorkRead,
  type WorkShareMode,
} from "./work-codec.js";
import { assertNoParentLoop, planFeedbackReopen, reopensFeedbackTargets } from "./work-graph.js";

export const WORK_COMMIT_OPERATION = "work.commit";
/** Schema version the work cutover targets. `SPINE_SCHEMA_VERSION` stays 2 until then. */
export const WORK_SPINE_SCHEMA_VERSION = 3;
export const WORK_MIGRATION_PHASES = ["preflight", "shadow", "spine_authoritative", "rolled_back"] as const;
export type WorkMigrationPhase = (typeof WORK_MIGRATION_PHASES)[number];
export const WORK_MIGRATION_INITIAL_PHASE: WorkMigrationPhase = "preflight";
export const WORK_MIGRATION_AUTHORITATIVE_PHASE: WorkMigrationPhase = "spine_authoritative";
/** Phases a default `work.commit` accepts. */
export const WORK_COMMIT_DEFAULT_PHASES: readonly WorkMigrationPhase[] = [WORK_MIGRATION_AUTHORITATIVE_PHASE];
/** Phases staging, rehearsal and drain writers pass as `allowPhase`. */
export const WORK_COMMIT_STAGING_PHASES: readonly WorkMigrationPhase[] = ["preflight", "shadow"];
/** Allowed `work_migration.phase` moves. Staying in a phase is always allowed (it may advance watermarks). */
export const WORK_MIGRATION_TRANSITIONS: Readonly<Record<WorkMigrationPhase, readonly WorkMigrationPhase[]>> = {
  preflight: ["shadow"],
  shadow: ["preflight", "spine_authoritative"],
  spine_authoritative: ["rolled_back"],
  rolled_back: ["preflight", "shadow"],
};

/** A phase `allowPhase` may name; `null` is a store without `work_migration`. */
export type WorkCommitPhaseAllowance = WorkMigrationPhase | null;

export function isWorkMigrationPhase(value: unknown): value is WorkMigrationPhase {
  return typeof value === "string" && (WORK_MIGRATION_PHASES as readonly string[]).includes(value);
}

export const WORK_MIGRATION_DDL = `
CREATE TABLE IF NOT EXISTS work_migration (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  phase TEXT NOT NULL CHECK (length(phase) > 0),
  source_watermark INTEGER NOT NULL DEFAULT 0 CHECK (source_watermark >= 0),
  reverse_watermark INTEGER NOT NULL DEFAULT 0 CHECK (reverse_watermark >= 0)
);
CREATE TABLE IF NOT EXISTS work_legacy_map (
  source TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('work', 'work_event')),
  old_id TEXT NOT NULL,
  new_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY (source, kind, old_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS work_legacy_map_new ON work_legacy_map(kind, new_id);
CREATE TRIGGER IF NOT EXISTS work_v3_nested_edges_insert BEFORE INSERT ON work
  WHEN json_type(NEW.data_json,'$.metadata.workSwarmNode.needs') IS NOT NULL
    OR json_type(NEW.data_json,'$.metadata.workSwarmNode.feedsBackTo') IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'Nested work edges belong in work_edge'); END;
CREATE TRIGGER IF NOT EXISTS work_v3_nested_edges_update BEFORE UPDATE OF data_json ON work
  WHEN (json_type(NEW.data_json,'$.metadata.workSwarmNode.needs') IS NOT NULL
      AND json_type(OLD.data_json,'$.metadata.workSwarmNode.needs') IS NULL)
    OR (json_type(NEW.data_json,'$.metadata.workSwarmNode.feedsBackTo') IS NOT NULL
      AND json_type(OLD.data_json,'$.metadata.workSwarmNode.feedsBackTo') IS NULL)
  BEGIN SELECT RAISE(ABORT, 'Nested work edges belong in work_edge'); END;
`;

export type WorkCommitChange = {
  /** The full next record. Its `metadata.workSwarmNode` edge arrays, when present, supply edge sets. */
  record: WorkItemRecord;
  /** Current Spine `rev` the caller read; `0` creates. Give this, `expectedRevision`, or both. */
  expectedRev?: number;
  /**
   * Legacy revision (`workRevisionOf`) the caller read. Mapped to the row's
   * Spine `rev` inside the transaction; `0` on a missing row creates.
   */
  expectedRevision?: number;
  /** Defaults to the stored share mode, or `local` on create. */
  shareMode?: WorkShareMode;
  /** Explicit edge sets. Must agree with the record's node arrays when both are given. */
  needs?: string[];
  feedsBackTo?: string[];
  /** Events of this work, appended in order. Each `recordId` must name this work. */
  events?: CollaborationEvent[];
  /** Checkpoint status of this transition, e.g. `handoff` or `review`. */
  transition?: string;
  /** With a `handoff | review` transition, reopen this work's `done` feedback targets in the same commit. */
  reopenFeedbackTargets?: boolean;
  /** Actor of reopen events; defaults to the requester. */
  actorId?: string;
};

export type WorkCommit = {
  requesterId: string;
  idem: string;
  /** The caller's normalized request, hashed for idempotency. Never generated ids or clock readings. */
  intent: unknown;
  changes: WorkCommitChange[];
  /** Log timestamp and reopen clock; defaults to now. */
  ts?: number;
  /**
   * Phases this commit may write in. Defaults to `WORK_COMMIT_DEFAULT_PHASES`
   * (`spine_authoritative`). Not part of the intent.
   */
  allowPhase?: readonly WorkCommitPhaseAllowance[];
};

export type WorkCommitWorkResult = { id: string; rev: number; changed: boolean; created: boolean };

/** Compact result, stored on the receipt and replayed verbatim (with `replayed: true`). */
export type WorkCommitResult = {
  replayed: boolean;
  intentHash: string;
  /** Last log seq this commit wrote, or null when it changed nothing. */
  seq: number | null;
  works: WorkCommitWorkResult[];
  eventIds: string[];
  reopenedWorkIds: string[];
};

type PlannedWork = {
  id: string;
  expectedRev: number;
  current: WorkRead | null;
  work: StoredWork;
  edges: WorkEdgePatch;
  events: StoredEvent[];
  reopened: boolean;
};

const UPSERT_WORK_SQL = `INSERT INTO work (id, authority_node_id, share_mode, status, conversation_id, updated_at, rev, data_json)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
  ON CONFLICT(id) DO UPDATE SET authority_node_id = excluded.authority_node_id, share_mode = excluded.share_mode,
    status = excluded.status, conversation_id = excluded.conversation_id, updated_at = excluded.updated_at,
    rev = excluded.rev, data_json = excluded.data_json`;
const DELETE_EDGE_SET_SQL = "DELETE FROM work_edge WHERE source_id = ?1 AND kind = ?2";
const INSERT_EDGE_SQL = "INSERT INTO work_edge (source_id, kind, target_id) VALUES (?1, ?2, ?3)";
const INSERT_EVENT_SQL = "INSERT INTO work_event (id, work_id, created_at, rev, data_json) VALUES (?1, ?2, ?3, 1, ?4)";
const INSERT_LOG_SQL = "INSERT INTO log (ts, coll, id, rev, op, idem) VALUES (?1, ?2, ?3, ?4, 'put', ?5)";
const LAST_SEQ_SQL = "SELECT last_insert_rowid() AS seq";
const HEAD_SEQ_SQL = "SELECT COALESCE((SELECT seq FROM log WHERE seq >= 0 ORDER BY seq DESC LIMIT 1), (SELECT min_retained_seq FROM store_meta WHERE singleton = 1), 0) AS seq";
const NODE_ID_SQL = "SELECT node_id FROM store_meta WHERE singleton = 1";
const RECEIPT_LOOKUP_SQL =
  "SELECT payload_hash, result_json FROM request_receipt WHERE requester_id = ?1 AND operation = ?2 AND request_id = ?3";
const RECEIPT_INSERT_SQL =
  "INSERT INTO request_receipt (requester_id, operation, request_id, payload_hash, seq, coll, record_id, rev, result_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'work', ?6, ?7, ?8, ?9)";

const invalid = (message: string, details?: Record<string, unknown>) => new WorkCommitError(400, "invalid_commit", message, details);

function assertKey(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
    throw invalid(`${field} must be a non-empty string with no leading or trailing whitespace.`, { field });
  }
  return value;
}

function inImmediateTx<T>(db: ControlPlaneSqliteDatabase, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const value = fn();
    db.exec("COMMIT;");
    return value;
  } catch (error) {
    try { db.exec("ROLLBACK;"); } catch {}
    throw error;
  }
}

/**
 * Best-effort check that the caller holds a transaction: Bun exposes
 * `inTransaction`, node:sqlite `isTransaction`. Adapters without either pass.
 */
function assertCallerTransaction(db: ControlPlaneSqliteDatabase, fn: string): void {
  const loose = db as { inTransaction?: unknown; isTransaction?: unknown };
  const flag = typeof loose.inTransaction === "boolean" ? loose.inTransaction : loose.isTransaction;
  if (flag === false) throw invalid(`${fn} must run inside the caller's BEGIN IMMEDIATE transaction.`);
}

function storedDataOf(read: WorkRead): Record<string, unknown> {
  const { rev: _rev, needs: _needs, feedsBackTo: _feedsBackTo, ...data } = read;
  return data;
}

/** Deterministic id of a reopen event: the same retry derives the same id. */
export function workFeedbackReopenEventId(requesterId: string, idem: string, sourceId: string, targetId: string): string {
  const digest = createHash("sha256")
    .update(canonicalWorkJson([WORK_COMMIT_OPERATION, requesterId, idem, "reopen", sourceId, targetId]))
    .digest("hex");
  return `evt_reopen_${digest.slice(0, 32)}`;
}

/** One `work.commit` in its own `BEGIN IMMEDIATE` transaction. */
export function executeWorkCommit(db: ControlPlaneSqliteDatabase, commit: WorkCommit): WorkCommitResult {
  return inImmediateTx(db, () => executeWorkCommitInTx(db, commit));
}

/**
 * One `work.commit` inside a transaction the caller began with
 * `BEGIN IMMEDIATE` and will commit or roll back. Throws on any failure and
 * leaves the rollback to the caller; until the caller commits, nothing it
 * wrote is visible. The caller notifies Spine head listeners with
 * `result.seq` after its commit.
 */
export function executeWorkCommitInTx(db: ControlPlaneSqliteDatabase, commit: WorkCommit): WorkCommitResult {
  const requesterId = assertKey(commit?.requesterId, "requesterId");
  const idem = assertKey(commit.idem, "idem");
  const intentHash = computeWorkIntentHash(commit.intent);
  if (!Array.isArray(commit.changes) || commit.changes.length === 0) {
    throw invalid("work.commit requires at least one change.");
  }
  const now = commit.ts ?? Date.now();
  if (!Number.isFinite(now) || now < 0) throw invalid("ts must be a non-negative finite number.");
  const seenIds = new Set<string>();
  for (const [index, change] of commit.changes.entries()) {
    const id = assertKey(change?.record?.id, `changes[${index}].record.id`);
    if (seenIds.has(id)) throw invalid(`Work ${id} appears twice in one commit.`, { id });
    seenIds.add(id);
    if (change.expectedRev === undefined && change.expectedRevision === undefined) {
      throw invalid(`changes[${index}] needs expectedRev or expectedRevision.`, { id });
    }
    for (const field of ["expectedRev", "expectedRevision"] as const) {
      const value = change[field];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw invalid(`changes[${index}].${field} must be a non-negative integer (0 creates).`, { id });
      }
    }
  }
  const allowPhase = normalizeAllowPhase(commit.allowPhase);
  const receiptRequester = `r:${requesterId}`;
  const scopedIdem = JSON.stringify([requesterId, WORK_COMMIT_OPERATION, idem]);

  assertCallerTransaction(db, "executeWorkCommitInTx");
  assertWorkCommitAuthority(db, allowPhase);

  const receipt = db.query<{ payload_hash: string; result_json: string | null }>(RECEIPT_LOOKUP_SQL)
    .get(receiptRequester, WORK_COMMIT_OPERATION, idem);
  if (receipt) {
    if (receipt.payload_hash !== intentHash) {
      throw new WorkCommitError(
        409,
        "idempotency_conflict",
        `Idempotency key "${idem}" was already committed for (${requesterId}, ${WORK_COMMIT_OPERATION}) with a different intent.`,
        { requesterId, operation: WORK_COMMIT_OPERATION, idem },
      );
    }
    return { ...(JSON.parse(receipt.result_json ?? "{}") as WorkCommitResult), replayed: true };
  }

  const nodeId = db.query<{ node_id: string }>(NODE_ID_SQL).get()?.node_id;
  if (!nodeId) throw new SpineError(503, "schema_version_unsupported", "Spine store_meta row is missing.");

  const planned = new Map<string, PlannedWork>();
  for (const change of commit.changes) {
    planned.set(change.record.id, planChange(db, nodeId, change));
  }
  planReopens(db, nodeId, commit, requesterId, idem, now, planned);

  const parentOf = (id: string): string | null => {
    const plan = planned.get(id);
    if (plan) return (plan.work.data.parentId as string | undefined) ?? null;
    return (readWorkRow(db, id)?.parentId as string | undefined) ?? null;
  };
  for (const id of planned.keys()) assertNoParentLoop(id, parentOf);

  return writePlan(db, planned, { requesterId, idem, intentHash, now, receiptRequester, scopedIdem });
}

function normalizeAllowPhase(raw: WorkCommit["allowPhase"]): readonly WorkCommitPhaseAllowance[] {
  if (raw === undefined) return WORK_COMMIT_DEFAULT_PHASES;
  if (!Array.isArray(raw)) throw invalid("allowPhase must be an array of work migration phases.");
  for (const phase of raw) {
    if (phase !== null && !isWorkMigrationPhase(phase)) {
      throw invalid(`allowPhase names unknown phase ${JSON.stringify(phase)}.`, { phase });
    }
  }
  return raw;
}

/**
 * The authority fence: throws 409 `authority_fence` unless the live
 * `work_migration.phase` is one of `allowPhase` (default
 * `spine_authoritative`). Call inside the transaction that writes.
 */
export function assertWorkCommitAuthority(
  db: ControlPlaneSqliteDatabase,
  allowPhase: readonly WorkCommitPhaseAllowance[] = WORK_COMMIT_DEFAULT_PHASES,
): WorkMigrationState {
  const state = readWorkMigrationState(db);
  if (allowPhase.includes(state.phase)) return state;
  throw new WorkCommitError(
    409,
    "authority_fence",
    state.phase === null
      ? "This Spine store never ran the work migration preflight; the broker store owns work."
      : `Work migration phase is ${state.phase}; this commit may write only in ${allowPhase.map(String).join(", ") || "no phase"}.`,
    { phase: state.phase, allowPhase: [...allowPhase] },
  );
}

function planChange(db: ControlPlaneSqliteDatabase, nodeId: string, change: WorkCommitChange): PlannedWork {
  const id = change.record.id;
  const current = readWorkRow(db, id);
  const currentRev = current?.rev ?? 0;
  const mappedRev = change.expectedRevision === undefined ? undefined : resolveExpectedSpineRev(current, change.expectedRevision, id);
  const expectedRev = change.expectedRev ?? mappedRev;
  if (expectedRev !== currentRev) {
    throw new WorkCommitError(
      409,
      "rev_conflict",
      `Work ${id} is at rev ${currentRev}, not the expected ${expectedRev}.`,
      { id, expectedRev, currentRev },
    );
  }
  if (current && current.authorityNodeId !== nodeId) {
    throw new WorkCommitError(
      409,
      "authority_mismatch",
      `Work ${id} belongs to node ${current.authorityNodeId}; this node (${nodeId}) cannot write it.`,
      { id, authorityNodeId: current.authorityNodeId, nodeId },
    );
  }
  const encoded = encodeWorkRecord(change.record, {
    authorityNodeId: nodeId,
    shareMode: change.shareMode ?? current?.shareMode ?? "local",
  });
  const edges: WorkEdgePatch = { ...encoded.edges };
  for (const kind of WORK_EDGE_KINDS) {
    if (change[kind] === undefined) continue;
    const explicit = normalizeWorkEdgeSet(change[kind], kind);
    if (edges[kind] !== undefined && !sameWorkEdgeSet(edges[kind], explicit)) {
      throw invalid(`Work ${id} supplies ${kind} twice with different targets.`, { id, kind });
    }
    edges[kind] = explicit;
  }
  for (const kind of WORK_EDGE_KINDS) {
    if (edges[kind]?.includes(id)) {
      throw new WorkCommitError(400, "invalid_graph", `Work ${id} cannot list itself in ${kind}.`, { id, kind });
    }
  }
  const events = (change.events ?? []).map((event) => {
    const stored = encodeWorkEvent(event);
    if (stored.workId !== id) {
      throw invalid(`Event ${stored.id} names work ${stored.workId}, not ${id}.`, { id: stored.id, workId: stored.workId });
    }
    return stored;
  });
  return { id, expectedRev, current, work: encoded.work, edges, events, reopened: false };
}

function nextEdges(plan: PlannedWork): WorkEdgeSets {
  return {
    needs: plan.edges.needs ?? plan.current?.needs ?? [],
    feedsBackTo: plan.edges.feedsBackTo ?? plan.current?.feedsBackTo ?? [],
  };
}

function planReopens(
  db: ControlPlaneSqliteDatabase,
  nodeId: string,
  commit: WorkCommit,
  requesterId: string,
  idem: string,
  now: number,
  planned: Map<string, PlannedWork>,
): void {
  for (const change of commit.changes) {
    const context = {
      transition: change.transition ?? "",
      reopenFeedbackTargets: change.reopenFeedbackTargets === true,
      actorId: change.actorId ?? requesterId,
      now,
    };
    if (!reopensFeedbackTargets(context)) continue;
    const source = requireSpineValue(planned.get(change.record.id), "work plan");
    const targets = nextEdges(source).feedsBackTo;
    const records = new Map<string, WorkItemRecord>();
    for (const targetId of targets) {
      const plan = planned.get(targetId);
      if (plan) {
        records.set(targetId, decodeWorkRead({ ...plan.work.data, rev: plan.current?.rev ?? 0, ...nextEdges(plan) }).record);
        continue;
      }
      const read = readWorkRow(db, targetId);
      if (read && read.authorityNodeId === nodeId) records.set(targetId, decodeWorkRead(read).record);
    }
    for (const reopened of planFeedbackReopen(source.id, targets, records, context)) {
      const existing = planned.get(reopened.id);
      const event = encodeWorkEvent({
        id: workFeedbackReopenEventId(requesterId, idem, source.id, reopened.id),
        recordId: reopened.id,
        recordKind: "work_item",
        kind: "reopened",
        actorId: context.actorId,
        at: now,
        summary: `Reopened by feedback from ${source.id}.`,
        metadata: { workSwarmFeedback: { fromWorkId: source.id, transition: context.transition } },
      });
      const current = existing ? existing.current : readWorkRow(db, reopened.id);
      // Reopening never touches edges: the node arrays the decode restored only repeat work_edge.
      const { work } = encodeWorkRecord(reopened, {
        authorityNodeId: nodeId,
        shareMode: existing?.work.shareMode ?? requireSpineValue(current, "feedback target").shareMode,
      });
      if (existing) {
        existing.work = work;
        existing.events.push(event);
        existing.reopened = true;
      } else {
        planned.set(reopened.id, {
          id: reopened.id,
          expectedRev: requireSpineValue(current, "feedback target").rev,
          current,
          work,
          edges: {},
          events: [event],
          reopened: true,
        });
      }
    }
  }
}

function writePlan(
  db: ControlPlaneSqliteDatabase,
  planned: Map<string, PlannedWork>,
  context: { requesterId: string; idem: string; intentHash: string; now: number; receiptRequester: string; scopedIdem: string },
): WorkCommitResult {
  const seenEvents = new Set<string>();
  const decisions = [...planned.values()].map((plan) => {
    const dataChanged = !plan.current
      || canonicalWorkJson(storedDataOf(plan.current)) !== canonicalWorkJson(plan.work.data);
    const edgeKinds = WORK_EDGE_KINDS.filter((kind) => {
      const supplied = plan.edges[kind];
      return supplied !== undefined && !sameWorkEdgeSet(supplied, plan.current?.[kind] ?? []);
    });
    const newEvents = plan.events.filter((event) => {
      if (seenEvents.has(event.id)) throw invalid(`Event ${event.id} appears twice in one commit.`, { id: event.id });
      seenEvents.add(event.id);
      const existing = readWorkEventRow(db, event.id);
      if (!existing) return true;
      if (existing.workId === event.workId && canonicalWorkJson(existing.data) === canonicalWorkJson(event.data)) return false;
      throw new WorkCommitError(409, "immutable_event", `Event ${event.id} already exists with different content.`, { id: event.id });
    });
    return { plan, changed: dataChanged || edgeKinds.length > 0, edgeKinds, newEvents };
  });

  let lastSeq: number | null = null;
  const expired = () => new WorkCommitError(
    409,
    "idempotency_expired",
    `Idempotency key "${context.idem}" was already committed for (${context.requesterId}, ${WORK_COMMIT_OPERATION}); its receipt has expired.`,
    { requesterId: context.requesterId, operation: WORK_COMMIT_OPERATION, idem: context.idem },
  );
  const putLog = (coll: "work" | "work_event", id: string, rev: number): void => {
    if (lastSeq === null && fullLogKeyHeld(db, context.scopedIdem)) throw expired();
    try {
      db.query(INSERT_LOG_SQL).run(context.now, coll, id, rev, lastSeq === null ? spineLogKey(context.scopedIdem) : null);
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed: log\.idem/.test(error.message)) throw expired();
      throw error;
    }
    lastSeq = requireSpineValue(db.query<{ seq: number }>(LAST_SEQ_SQL).get(), "seq").seq;
  };

  const works: WorkCommitWorkResult[] = [];
  // Source rows first: work_edge.source_id references work(id).
  for (const { plan, changed } of decisions) {
    const currentRev = plan.current?.rev ?? 0;
    const rev = changed ? currentRev + 1 : currentRev;
    if (changed) {
      putLog("work", plan.id, rev);
      const w = plan.work;
      db.query(UPSERT_WORK_SQL).run(w.id, w.authorityNodeId, w.shareMode, w.status, w.conversationId, w.updatedAt, rev, JSON.stringify(w.data));
    }
    works.push({ id: plan.id, rev, changed, created: changed && !plan.current });
  }
  for (const { plan, edgeKinds } of decisions) {
    for (const kind of edgeKinds) {
      db.query(DELETE_EDGE_SET_SQL).run(plan.id, kind);
      for (const target of requireSpineValue(plan.edges[kind], "edge set")) db.query(INSERT_EDGE_SQL).run(plan.id, kind, target);
    }
  }
  const eventIds: string[] = [];
  for (const { newEvents } of decisions) {
    for (const event of newEvents) {
      putLog("work_event", event.id, 1);
      db.query(INSERT_EVENT_SQL).run(event.id, event.workId, event.createdAt, JSON.stringify(event.data));
      eventIds.push(event.id);
    }
  }

  const result: WorkCommitResult = {
    replayed: false,
    intentHash: context.intentHash,
    seq: lastSeq,
    works,
    eventIds,
    reopenedWorkIds: decisions.filter(({ plan }) => plan.reopened).map(({ plan }) => plan.id),
  };
  const receiptSeq = lastSeq ?? requireSpineValue(db.query<{ seq: number }>(HEAD_SEQ_SQL).get(), "seq").seq;
  db.query(RECEIPT_INSERT_SQL).run(
    context.receiptRequester,
    WORK_COMMIT_OPERATION,
    context.idem,
    context.intentHash,
    receiptSeq,
    works[0].id,
    works[0].rev,
    JSON.stringify(result),
    Date.now(),
  );
  return result;
}

export type WorkMigrationState = {
  /** Null when the store has no `work_migration` row: the broker store owns work. */
  phase: WorkMigrationPhase | null;
  /** Highest legacy source position the Spine has taken in. Never decreases. */
  sourceWatermark: number;
  /** Spine log seq through which reverse sync must cover after a rollback. Never decreases. */
  reverseWatermark: number;
};

export type WorkMigrationPreflightReport = WorkMigrationState & {
  schemaVersion: number;
  targetSchemaVersion: number;
  workRows: number;
  /** Work rows whose `data_json` still holds `metadata.workSwarmNode` edge arrays. */
  nestedEdgeWorkIds: string[];
  /** Edge rows whose source work row is missing. */
  danglingEdgeSourceIds: string[];
  legacyMapRows: number;
  /** True when no row needs repair before the authority cutover. */
  ready: boolean;
};

const REQUIRED_V2_TABLES = ["store_meta", "log", "request_receipt", "work", "work_event", "work_edge"];

/**
 * Prepares a schema 2 Spine store for the work cutover: creates
 * `work_migration` and `work_legacy_map`, installs the guards that keep new
 * nested edge copies out of `work.data_json`, and reports what still needs
 * repair. Idempotent. Leaves `store_meta.schema_version` alone.
 */
export function applyWorkMigrationPreflight(db: ControlPlaneSqliteDatabase): WorkMigrationPreflightReport {
  return inImmediateTx(db, () => applyWorkMigrationPreflightInTx(db));
}

/**
 * `applyWorkMigrationPreflight` inside a transaction the caller began with
 * `BEGIN IMMEDIATE`. The DDL and the initial `work_migration` row commit or
 * roll back with the caller's transaction.
 */
export function applyWorkMigrationPreflightInTx(db: ControlPlaneSqliteDatabase): WorkMigrationPreflightReport {
  assertCallerTransaction(db, "applyWorkMigrationPreflightInTx");
  const tables = new Set(
    db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
  );
  const missing = REQUIRED_V2_TABLES.filter((name) => !tables.has(name));
  if (missing.length > 0) {
    throw new SpineError(503, "schema_version_unsupported", `Spine store lacks ${missing.join(", ")}; open it with the Spine writer first.`, { missing });
  }
  const schemaVersion = db.query<{ schema_version: number }>("SELECT schema_version FROM store_meta WHERE singleton = 1").get()?.schema_version;
  if (typeof schemaVersion !== "number" || schemaVersion < 2 || schemaVersion > WORK_SPINE_SCHEMA_VERSION) {
    throw new SpineError(
      503,
      "schema_version_unsupported",
      `Work migration preflight needs Spine schema 2 or ${WORK_SPINE_SCHEMA_VERSION}, found ${String(schemaVersion)}.`,
      { found: schemaVersion ?? null },
    );
  }
  db.exec(WORK_MIGRATION_DDL);
  db.query("INSERT INTO work_migration (singleton, phase) VALUES (1, ?1) ON CONFLICT(singleton) DO NOTHING")
    .run(WORK_MIGRATION_INITIAL_PHASE);
  const state = readWorkMigrationState(db);
  const workRows = requireSpineValue(db.query<{ n: number }>("SELECT COUNT(*) AS n FROM work").get(), "n").n;
  const nestedEdgeWorkIds = db.query<{ id: string }>(
    `SELECT id FROM work WHERE json_type(data_json,'$.metadata.workSwarmNode.needs') IS NOT NULL
      OR json_type(data_json,'$.metadata.workSwarmNode.feedsBackTo') IS NOT NULL ORDER BY id`,
  ).all().map((row) => row.id);
  const danglingEdgeSourceIds = db.query<{ id: string }>(
    "SELECT DISTINCT source_id AS id FROM work_edge WHERE source_id NOT IN (SELECT id FROM work) ORDER BY source_id",
  ).all().map((row) => row.id);
  const legacyMapRows = requireSpineValue(db.query<{ n: number }>("SELECT COUNT(*) AS n FROM work_legacy_map").get(), "n").n;
  return {
    ...state,
    schemaVersion,
    targetSchemaVersion: WORK_SPINE_SCHEMA_VERSION,
    workRows,
    nestedEdgeWorkIds,
    danglingEdgeSourceIds,
    legacyMapRows,
    ready: nestedEdgeWorkIds.length === 0 && danglingEdgeSourceIds.length === 0,
  };
}

/**
 * Reads `work_migration`. Safe on a store that never ran the preflight:
 * returns `{ phase: null, sourceWatermark: 0, reverseWatermark: 0 }`. A phase
 * this binary does not know is a 503, so an older binary never guesses.
 */
export function readWorkMigrationState(db: ControlPlaneSqliteDatabase): WorkMigrationState {
  const table = db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_migration'").get();
  if (!table) return { phase: null, sourceWatermark: 0, reverseWatermark: 0 };
  const row = db.query<{ phase: string; source_watermark: number; reverse_watermark: number }>(
    "SELECT phase, source_watermark, reverse_watermark FROM work_migration WHERE singleton = 1",
  ).get();
  if (!row) return { phase: null, sourceWatermark: 0, reverseWatermark: 0 };
  if (!isWorkMigrationPhase(row.phase)) {
    throw new SpineError(503, "schema_version_unsupported", `Unknown work migration phase ${JSON.stringify(row.phase)}.`, { phase: row.phase });
  }
  return { phase: row.phase, sourceWatermark: row.source_watermark, reverseWatermark: row.reverse_watermark };
}

export function isSpineWorkAuthoritative(db: ControlPlaneSqliteDatabase): boolean {
  return readWorkMigrationState(db).phase === WORK_MIGRATION_AUTHORITATIVE_PHASE;
}

export type WorkMigrationPhaseOptions = {
  /** Compare-and-set: the phase the caller read. A different live phase is a 409. */
  expectedPhase?: WorkMigrationPhase;
  /**
   * New legacy source watermark; never below the stored one. Required to
   * enter `spine_authoritative`: the caller names the source position it
   * verified the Spine holds.
   */
  sourceWatermark?: number;
  /**
   * Only with `rolled_back`: the Spine seq reverse sync must cover. Defaults
   * to the Spine head; never below the stored one or above the head.
   */
  reverseWatermark?: number;
  /**
   * To enter `spine_authoritative` after any rollback: must equal the stored
   * `reverse_watermark`, confirming reverse sync covered every Spine write
   * before authority went back to the broker store.
   */
  acknowledgeReverseWatermark?: number;
};

export type WorkMigrationTransition = {
  from: WorkMigrationPhase;
  to: WorkMigrationPhase;
  /** False when the call left phase and watermarks as they were. */
  changed: boolean;
  state: WorkMigrationState & { phase: WorkMigrationPhase };
};

const phaseError = (message: string, details: Record<string, unknown>) =>
  new WorkCommitError(409, "invalid_phase_transition", message, details);

function assertWatermark(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid(`${field} must be a non-negative integer.`, { field });
  return value as number;
}

/** Moves `work_migration.phase` in its own `BEGIN IMMEDIATE` transaction. */
export function setWorkMigrationPhase(
  db: ControlPlaneSqliteDatabase,
  nextPhase: WorkMigrationPhase,
  opts: WorkMigrationPhaseOptions = {},
): WorkMigrationTransition {
  return inImmediateTx(db, () => setWorkMigrationPhaseInTx(db, nextPhase, opts));
}

/**
 * Moves `work_migration.phase` inside the caller's transaction, along
 * `WORK_MIGRATION_TRANSITIONS`. Watermarks never decrease. Entering
 * `spine_authoritative` needs an explicit `sourceWatermark` and, after any
 * rollback, `acknowledgeReverseWatermark` equal to the stored one. Entering
 * `rolled_back` records `reverse_watermark` (default: the Spine head).
 */
export function setWorkMigrationPhaseInTx(
  db: ControlPlaneSqliteDatabase,
  nextPhase: WorkMigrationPhase,
  opts: WorkMigrationPhaseOptions = {},
): WorkMigrationTransition {
  assertCallerTransaction(db, "setWorkMigrationPhaseInTx");
  if (!isWorkMigrationPhase(nextPhase)) throw invalid(`Unknown work migration phase ${JSON.stringify(nextPhase)}.`, { phase: nextPhase });
  if (opts.expectedPhase !== undefined && !isWorkMigrationPhase(opts.expectedPhase)) {
    throw invalid(`Unknown expectedPhase ${JSON.stringify(opts.expectedPhase)}.`, { expectedPhase: opts.expectedPhase });
  }
  const current = readWorkMigrationState(db);
  const from = current.phase;
  if (from === null) {
    throw phaseError("Run applyWorkMigrationPreflight before moving the work migration phase.", { phase: null, nextPhase });
  }
  if (opts.expectedPhase !== undefined && opts.expectedPhase !== from) {
    throw phaseError(`Work migration phase is ${from}, not the expected ${opts.expectedPhase}.`, { phase: from, expectedPhase: opts.expectedPhase, nextPhase });
  }
  if (nextPhase !== from && !WORK_MIGRATION_TRANSITIONS[from].includes(nextPhase)) {
    throw phaseError(`Work migration cannot move from ${from} to ${nextPhase}.`, { phase: from, nextPhase, allowed: [...WORK_MIGRATION_TRANSITIONS[from]] });
  }

  let sourceWatermark = current.sourceWatermark;
  if (opts.sourceWatermark !== undefined) {
    const next = assertWatermark(opts.sourceWatermark, "sourceWatermark");
    if (next < current.sourceWatermark) {
      throw phaseError(`sourceWatermark cannot move back from ${current.sourceWatermark} to ${next}.`, { phase: from, sourceWatermark: current.sourceWatermark, requested: next });
    }
    sourceWatermark = next;
  }

  let reverseWatermark = current.reverseWatermark;
  if (opts.reverseWatermark !== undefined && nextPhase !== "rolled_back") {
    throw invalid("reverseWatermark is recorded only when entering or staying in rolled_back.", { nextPhase });
  }
  if (nextPhase === "rolled_back") {
    const head = requireSpineValue(db.query<{ seq: number }>(HEAD_SEQ_SQL).get(), "seq").seq;
    const next = opts.reverseWatermark === undefined
      ? (from === "rolled_back" ? current.reverseWatermark : head)
      : assertWatermark(opts.reverseWatermark, "reverseWatermark");
    if (next < current.reverseWatermark) {
      throw phaseError(`reverseWatermark cannot move back from ${current.reverseWatermark} to ${next}.`, { phase: from, reverseWatermark: current.reverseWatermark, requested: next });
    }
    if (next > head) {
      throw phaseError(`reverseWatermark ${next} is past the Spine head ${head}.`, { phase: from, requested: next, head });
    }
    reverseWatermark = next;
  }

  if (nextPhase === WORK_MIGRATION_AUTHORITATIVE_PHASE && from !== WORK_MIGRATION_AUTHORITATIVE_PHASE) {
    if (opts.sourceWatermark === undefined) {
      throw phaseError("Entering spine_authoritative needs an explicit sourceWatermark.", { phase: from, nextPhase });
    }
    if (current.reverseWatermark > 0 && opts.acknowledgeReverseWatermark !== current.reverseWatermark) {
      throw phaseError(
        `Work authority was rolled back at Spine seq ${current.reverseWatermark}; acknowledge that reverseWatermark to re-enter spine_authoritative.`,
        { phase: from, nextPhase, reverseWatermark: current.reverseWatermark, acknowledged: opts.acknowledgeReverseWatermark ?? null },
      );
    }
  }

  const changed = nextPhase !== from || sourceWatermark !== current.sourceWatermark || reverseWatermark !== current.reverseWatermark;
  if (changed) {
    db.query("UPDATE work_migration SET phase = ?1, source_watermark = ?2, reverse_watermark = ?3 WHERE singleton = 1")
      .run(nextPhase, sourceWatermark, reverseWatermark);
  }
  return { from, to: nextPhase, changed, state: { phase: nextPhase, sourceWatermark, reverseWatermark } };
}

export type WorkLegacyMapping = { source: string; kind: "work" | "work_event"; oldId: string; newId: string; digest: string };

/**
 * Records where a legacy id landed. Writing the same mapping again is a
 * no-op; a different `newId` or `digest` for the same legacy id is a 409.
 * Call inside the caller's transaction.
 */
export function recordWorkLegacyMapping(db: ControlPlaneSqliteDatabase, mapping: WorkLegacyMapping): "inserted" | "unchanged" {
  for (const key of ["source", "oldId", "newId", "digest"] as const) assertKey(mapping[key], key);
  if (mapping.kind !== "work" && mapping.kind !== "work_event") throw invalid("kind must be work or work_event.");
  const existing = db.query<{ new_id: string; digest: string }>(
    "SELECT new_id, digest FROM work_legacy_map WHERE source = ?1 AND kind = ?2 AND old_id = ?3",
  ).get(mapping.source, mapping.kind, mapping.oldId);
  if (existing) {
    if (existing.new_id === mapping.newId && existing.digest === mapping.digest) return "unchanged";
    throw new WorkCommitError(409, "idempotency_conflict", `Legacy ${mapping.kind} ${mapping.oldId} from ${mapping.source} is already mapped differently.`, {
      ...mapping,
      existingNewId: existing.new_id,
      existingDigest: existing.digest,
    });
  }
  db.query("INSERT INTO work_legacy_map (source, kind, old_id, new_id, digest) VALUES (?1, ?2, ?3, ?4, ?5)")
    .run(mapping.source, mapping.kind, mapping.oldId, mapping.newId, mapping.digest);
  return "inserted";
}

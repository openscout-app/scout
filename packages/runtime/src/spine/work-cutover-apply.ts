/**
 * The work cutover writer: moves `work_item` authority from the broker store
 * (`control-plane.sqlite`, the "aux" store) to the Spine (`spine.sqlite`),
 * and moves it back.
 *
 * `applyWorkCutover` is offline-safe and atomic:
 *
 * 1. It takes the aux write lock (`BEGIN IMMEDIATE`, never committed) for
 *    the whole run. A broker that is writing the aux store makes the apply
 *    refuse with `aux_busy`; a broker that tries to write while the apply
 *    runs waits, then sees the new phase through its write fence.
 * 2. Under that lock it runs `rehearseWorkCutover` on a snapshot and refuses
 *    unless the rehearsal is READY.
 * 3. In one Spine `BEGIN IMMEDIATE` transaction it installs the work
 *    migration DDL, moves the phase to `shadow`, stages every aux work item
 *    and event through the same staging core and `work.commit` path the
 *    rehearsal uses (failures abort instead of quarantining), records
 *    `work_legacy_map`, proves parity inside the transaction, and flips the
 *    phase to `spine_authoritative` with the aux high-water mark as
 *    `source_watermark`. Any failure rolls the whole transaction back.
 * 4. After the commit it re-reads the Spine on a fresh connection and checks
 *    records, edges, events, revisions and the phase against the aux store,
 *    which the lock still holds unchanged.
 *
 * A second apply on an authoritative Spine is a no-op report. After a
 * rollback, the apply refuses unless the caller acknowledges the stored
 * `reverse_watermark`. A re-apply restages work the broker changed after the
 * rollback when the Spine copy still equals its `work_legacy_map` digest, and
 * moves that digest forward; a Spine copy that changed too is a conflict the
 * rehearsal reports, so reverse sync must reconcile it first.
 *
 * `source_watermark` is the newest aux work timestamp the Spine took in:
 * max(work `updated_at`, work event `created_at`), never below the stored one.
 *
 * `rollbackWorkCutover` records `reverse_watermark` at the Spine head and
 * moves the phase to `rolled_back` in one transaction, and reports Spine
 * work that no longer matches what the cutover took in (`work_legacy_map`),
 * which reverse sync must carry back to the aux store.
 *
 * Neither function calls the broker or notifies Spine head listeners: a
 * running Spine writer sees the new rows at its next read.
 */
import { requireSpineValue } from "./types.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { WORK_REVISION_METADATA_KEY, WORK_SWARM_NODE_METADATA_KEY, type CollaborationEvent } from "@openscout/protocol";
import { openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import {
  canonicalWorkJson,
  decodeWorkEvent,
  decodeWorkRead,
  normalizeWorkEdgeSet,
  readWorkRow,
  type StoredEventData,
} from "./work-codec.js";
import {
  applyWorkMigrationPreflightInTx,
  executeWorkCommitInTx,
  readWorkMigrationState,
  recordWorkLegacyMapping,
  setWorkMigrationPhaseInTx,
  WORK_MIGRATION_AUTHORITATIVE_PHASE,
  type WorkMigrationState,
} from "./work-commit.js";
import {
  boundedBatch,
  buildInventory,
  CUTOVER_REHEARSAL_DEFAULT_BATCH_SIZE,
  CUTOVER_REHEARSAL_DEFAULT_QUARANTINE_LIMIT,
  CUTOVER_REHEARSAL_DEFAULT_SAMPLE_LIMIT,
  CUTOVER_REHEARSAL_MAX_BATCH_SIZE,
  CutoverRehearsalError,
  decodeAuxEventRow,
  decodeAuxWorkItemRow,
  normalizedWorkEventHash,
  normalizedWorkRecordHash,
  rehearseWorkCutover,
  stageWorkCutover,
  WORK_CUTOVER_LEGACY_SOURCE,
  type CutoverRehearsalReport,
  type IdSample,
} from "./work-cutover-rehearsal.js";

type Db = ControlPlaneSqliteDatabase;

export const WORK_CUTOVER_APPLY_REQUESTER = "scout.cutover-apply";
export { WORK_CUTOVER_LEGACY_SOURCE };
export const WORK_CUTOVER_DEFAULT_LOCK_TIMEOUT_MS = 5_000;

const HEAD_SEQ_SQL = "SELECT COALESCE((SELECT seq FROM log WHERE seq >= 0 ORDER BY seq DESC LIMIT 1), (SELECT min_retained_seq FROM store_meta WHERE singleton = 1), 0) AS seq";
const AUX_HIGH_WATER_SQL = `SELECT MAX(v) AS v FROM (
  SELECT MAX(updated_at) AS v FROM collaboration_records WHERE kind = 'work_item'
  UNION ALL SELECT MAX(created_at) AS v FROM collaboration_events WHERE record_kind = 'work_item')`;

export type WorkCutoverRefusalCode =
  | "confirm_required"
  | "rehearsal_blocked"
  | "reverse_watermark_unacknowledged"
  | "aux_busy"
  | "spine_busy"
  | "nothing_to_roll_back";

export type WorkCutoverRefusal = { code: WorkCutoverRefusalCode; message: string };

export class WorkCutoverApplyError extends Error {
  constructor(
    readonly code: "invalid_options" | "parity_failed" | "apply_failed" | "rollback_failed",
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkCutoverApplyError";
  }
}

export type WorkCutoverApplyOptions = {
  spinePath: string;
  auxPath: string;
  /** Node the Spine claims authority as; must be the Spine's own node id. */
  nodeId: string;
  /** Must be exactly `true`; anything else refuses with `confirm_required`. */
  confirm: boolean;
  /** Required after a rollback: the stored `reverse_watermark`. */
  acknowledgeReverseWatermark?: number;
  /** Clock for claim and lease checks. */
  now?: number;
  batchSize?: number;
  sampleLimit?: number;
  quarantineLimit?: number;
  /** How long to wait for each store's write lock. */
  lockTimeoutMs?: number;
};

export type WorkCutoverVerification = {
  ok: boolean;
  phase: WorkMigrationState["phase"];
  records: { checked: number; matched: number; mismatched: IdSample };
  edges: { checked: number; matched: number; mismatched: IdSample };
  events: { works: number; sourceEvents: number; spineEvents: number; mismatched: IdSample };
  revisions: { checked: number; matched: number; mismatched: IdSample };
  problems: string[];
};

export type WorkCutoverApplyResult = {
  outcome: "applied" | "already_applied" | "refused";
  /** True only when this call committed the cutover. */
  changed: boolean;
  before: WorkMigrationState;
  after: WorkMigrationState;
  /** The snapshot rehearsal that gated the apply; null when the apply refused before it. */
  rehearsal: CutoverRehearsalReport | null;
  /** The staging report taken inside the live transaction (same shape as the rehearsal). */
  staging: CutoverRehearsalReport | null;
  commit: {
    /** Spine log head after the cutover commit. */
    headSeq: number;
    sourceWatermark: number;
    legacyMappings: { work: number; events: number };
  } | null;
  verification: WorkCutoverVerification | null;
  refusal: WorkCutoverRefusal | null;
  durationMs: number;
};

export type WorkCutoverRollbackOptions = {
  spinePath: string;
  /** When given, also reports aux work written after `source_watermark` (writes that bypassed the fence). */
  auxPath?: string;
  confirm: boolean;
  batchSize?: number;
  sampleLimit?: number;
  lockTimeoutMs?: number;
};

export type WorkCutoverDivergence = {
  /** Spine log head the rollback recorded as `reverse_watermark`. */
  spineHead: number;
  /** Work the cutover took in whose Spine copy changed since. */
  changedWork: IdSample;
  /** Spine work with no aux source: created after the cutover, or a preview row the aux store never held. */
  unmappedWork: IdSample;
  /** Spine work events with no aux source. */
  unmappedEvents: IdSample;
  /** Null without `auxPath`. */
  aux: { highWater: number; writesAfterSourceWatermark: IdSample } | null;
};

export type WorkCutoverRollbackResult = {
  outcome: "rolled_back" | "already_rolled_back" | "refused";
  changed: boolean;
  before: WorkMigrationState;
  after: WorkMigrationState;
  /** What reverse sync must carry back; null unless this call rolled back. */
  divergence: WorkCutoverDivergence | null;
  refusal: WorkCutoverRefusal | null;
  durationMs: number;
};

// ---------------------------------------------------------------------------
// Handles
// ---------------------------------------------------------------------------

const isBusy = (error: unknown): boolean => /SQLITE_BUSY|database is locked|database table is locked/i.test(String((error as Error)?.message ?? error));

function requireFile(path: string, role: "spine" | "aux"): void {
  if (typeof path !== "string" || path.length === 0 || path === ":memory:") {
    throw new CutoverRehearsalError("invalid_options", `${role}Path must be a file path.`, { role });
  }
  if (!existsSync(path)) {
    throw new CutoverRehearsalError("source_missing", `The ${role} store ${path} does not exist.`, { role, path });
  }
}

function lockTimeout(value: number | undefined): number {
  if (value === undefined) return WORK_CUTOVER_DEFAULT_LOCK_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new WorkCutoverApplyError("invalid_options", "lockTimeoutMs must be a non-negative integer.", { lockTimeoutMs: value });
  }
  return value;
}

function readLiveState(spinePath: string): WorkMigrationState {
  const db = openRuntimeSqliteDatabase(spinePath, { readonly: true });
  try {
    db.exec("PRAGMA query_only = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    return readWorkMigrationState(db);
  } finally {
    db.close?.();
  }
}

/** Opens a store and takes its write lock. Returns null when another writer holds it. */
function openWriteLocked(path: string, timeoutMs: number): Db | null {
  const db = openRuntimeSqliteDatabase(path, { create: false });
  try {
    db.exec(`PRAGMA busy_timeout = ${timeoutMs};`);
    db.exec("BEGIN IMMEDIATE;");
    return db;
  } catch (error) {
    db.close?.();
    if (isBusy(error)) return null;
    throw error;
  }
}

function release(db: Db | null | undefined): void {
  if (!db) return;
  try { db.exec("ROLLBACK;"); } catch {}
  try { db.close?.(); } catch {}
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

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

function auxHighWater(aux: Db): number {
  const value = Number(aux.query<{ v: number | null }>(AUX_HIGH_WATER_SQL).get()?.v ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/**
 * Cuts `work_item` authority over to the Spine. See the module comment for
 * the sequence. Refusals return a result with `outcome: "refused"` and change
 * nothing. A failure inside the transaction throws `WorkCutoverApplyError`
 * after rolling everything back.
 */
export function applyWorkCutover(options: WorkCutoverApplyOptions): WorkCutoverApplyResult {
  const started = performance.now();
  const { spinePath, auxPath, nodeId } = options;
  if (typeof nodeId !== "string" || nodeId.length === 0 || nodeId.trim() !== nodeId) {
    throw new WorkCutoverApplyError("invalid_options", "nodeId must be a non-empty string with no surrounding whitespace.");
  }
  const ack = options.acknowledgeReverseWatermark;
  if (ack !== undefined && (!Number.isSafeInteger(ack) || ack < 0)) {
    throw new WorkCutoverApplyError("invalid_options", "acknowledgeReverseWatermark must be a non-negative integer.", { acknowledgeReverseWatermark: ack });
  }
  const now = options.now ?? Date.now();
  const batchSize = boundedBatch(options.batchSize, CUTOVER_REHEARSAL_DEFAULT_BATCH_SIZE, "batchSize", CUTOVER_REHEARSAL_MAX_BATCH_SIZE);
  const sampleLimit = boundedBatch(options.sampleLimit, CUTOVER_REHEARSAL_DEFAULT_SAMPLE_LIMIT, "sampleLimit");
  const quarantineLimit = boundedBatch(options.quarantineLimit, CUTOVER_REHEARSAL_DEFAULT_QUARANTINE_LIMIT, "quarantineLimit");
  const timeoutMs = lockTimeout(options.lockTimeoutMs);
  requireFile(spinePath, "spine");
  requireFile(auxPath, "aux");

  const before = readLiveState(spinePath);
  const result = (fields: Partial<WorkCutoverApplyResult> & Pick<WorkCutoverApplyResult, "outcome">): WorkCutoverApplyResult => ({
    changed: false,
    before,
    after: before,
    rehearsal: null,
    staging: null,
    commit: null,
    verification: null,
    refusal: null,
    ...fields,
    durationMs: Math.round(performance.now() - started),
  });
  const refuse = (code: WorkCutoverRefusalCode, message: string, rehearsal: CutoverRehearsalReport | null = null) =>
    result({ outcome: "refused", refusal: { code, message }, rehearsal });

  if (options.confirm !== true) {
    return refuse("confirm_required", "Pass confirm: true to apply the cutover. Nothing was changed.");
  }
  if (before.phase === WORK_MIGRATION_AUTHORITATIVE_PHASE) return result({ outcome: "already_applied" });
  if (before.phase === "rolled_back" && ack !== before.reverseWatermark) {
    return refuse(
      "reverse_watermark_unacknowledged",
      `Work authority was rolled back at Spine seq ${before.reverseWatermark}. Confirm reverse sync covered it, then acknowledge reverse watermark ${before.reverseWatermark}. Nothing was changed.`,
    );
  }

  const aux = openWriteLocked(auxPath, timeoutMs);
  if (!aux) {
    return refuse("aux_busy", `Another process is writing the broker store ${auxPath} (a live broker?). Stop it and retry. Nothing was changed.`);
  }
  try {
    const rehearsal = rehearseWorkCutover({ spinePath, auxPath, nodeId, now, batchSize, sampleLimit, quarantineLimit });
    if (!rehearsal.ready) {
      return refuse("rehearsal_blocked", "The rehearsal is BLOCKED. Clear its blockers and run it again. Nothing was changed.", rehearsal);
    }

    const spine = openWriteLocked(spinePath, timeoutMs);
    if (!spine) {
      return refuse("spine_busy", `Another process is writing the Spine store ${spinePath}. Retry when it is idle. Nothing was changed.`, rehearsal);
    }
    let staging: CutoverRehearsalReport;
    let commit: NonNullable<WorkCutoverApplyResult["commit"]>;
    let after: WorkMigrationState;
    try {
      const preflight = applyWorkMigrationPreflightInTx(spine);
      const current = readWorkMigrationState(spine);
      if (current.phase === WORK_MIGRATION_AUTHORITATIVE_PHASE) {
        // Another writer cut over between the first read and the lock.
        release(spine);
        return result({ outcome: "already_applied", rehearsal, before: current, after: current });
      }
      if (current.phase !== "shadow") setWorkMigrationPhaseInTx(spine, "shadow", { expectedPhase: requireSpineValue(current.phase, "migration phase") });

      const inventory = buildInventory(aux, spine, { spinePath, auxPath }, now, batchSize, sampleLimit);
      if (inventory.spine.nodeId !== nodeId) {
        inventory.blockers.push(`nodeId mismatch: requested ${nodeId}, live Spine belongs to ${inventory.spine.nodeId}.`);
      }
      const mapped = { work: 0, events: 0 };
      const runId = randomUUID();
      staging = stageWorkCutover({
        aux,
        staged: spine,
        inventory,
        preflight,
        nodeId,
        now,
        batchSize,
        sampleLimit,
        quarantineLimit,
        limit: null,
        commit: (work) => executeWorkCommitInTx(spine, work),
        isolateFailures: false,
        requesterId: WORK_CUTOVER_APPLY_REQUESTER,
        idemPrefix: `${runId}:`,
        intentOp: "cutover.apply",
        onStagedWork: (id, digest) => {
          // The core staged over an existing row only when it matched the aux
          // record or its own earlier digest, so a newer digest replaces the old.
          spine.query(
            `INSERT INTO work_legacy_map (source, kind, old_id, new_id, digest) VALUES (?1, 'work', ?2, ?2, ?3)
             ON CONFLICT(source, kind, old_id) DO UPDATE SET new_id = excluded.new_id, digest = excluded.digest`,
          ).run(WORK_CUTOVER_LEGACY_SOURCE, id, digest);
          mapped.work += 1;
        },
        onStagedEvent: (event: CollaborationEvent) => {
          recordWorkLegacyMapping(spine, {
            source: WORK_CUTOVER_LEGACY_SOURCE,
            kind: "work_event",
            oldId: event.id,
            newId: event.id,
            digest: normalizedWorkEventHash(event),
          });
          mapped.events += 1;
        },
      });
      if (!staging.ready) {
        throw new WorkCutoverApplyError("parity_failed", `Staging into the live Spine did not reach parity: ${staging.blockers.join(" ")}`, {
          blockers: staging.blockers,
        });
      }
      const sourceWatermark = Math.max(current.sourceWatermark, auxHighWater(aux));
      const transition = setWorkMigrationPhaseInTx(spine, WORK_MIGRATION_AUTHORITATIVE_PHASE, {
        expectedPhase: "shadow",
        sourceWatermark,
        ...(ack !== undefined ? { acknowledgeReverseWatermark: ack } : {}),
      });
      const headSeq = requireSpineValue(spine.query<{ seq: number }>(HEAD_SEQ_SQL).get(), "seq").seq;
      spine.exec("COMMIT;");
      after = transition.state;
      commit = { headSeq, sourceWatermark, legacyMappings: mapped };
    } catch (error) {
      try { spine.exec("ROLLBACK;"); } catch {}
      if (error instanceof WorkCutoverApplyError) {
        throw new WorkCutoverApplyError(error.code, `${error.message} The transaction rolled back; nothing was changed.`, error.details);
      }
      throw new WorkCutoverApplyError(
        "apply_failed",
        `The cutover transaction failed: ${(error as Error)?.message ?? String(error)}. It rolled back; nothing was changed.`,
        { cause: (error as { code?: unknown })?.code ?? null },
      );
    } finally {
      try { spine.close?.(); } catch {}
    }

    const verification = verifyCommittedCutover(aux, spinePath, batchSize, sampleLimit);
    return result({ outcome: "applied", changed: true, after, rehearsal, staging, commit, verification });
  } finally {
    release(aux);
  }
}

type EventDigest = { n: number; hash: ReturnType<typeof createHash> };

/** Digest of each id's events, keyset-paged in (owner, created_at, id) order. */
function digestEvents(
  db: Db,
  sql: (marks: string) => string,
  ids: string[],
  batchSize: number,
  read: (row: Record<string, unknown>) => { owner: string; at: number; id: string; hash: string },
): Map<string, EventDigest> {
  const out = new Map<string, EventDigest>();
  let cursor: [string, number, string] = ["", 0, ""];
  for (;;) {
    const rows = db.query<Record<string, unknown>>(sql(placeholders(ids.length))).all(...ids, ...cursor, batchSize);
    if (rows.length === 0) break;
    for (const row of rows) {
      const entry = read(row);
      const digest = out.get(entry.owner) ?? { n: 0, hash: createHash("sha256") };
      digest.n += 1;
      digest.hash.update(entry.hash);
      out.set(entry.owner, digest);
      cursor = [entry.owner, entry.at, entry.id];
    }
    if (rows.length < batchSize) break;
  }
  return out;
}

const digestKey = (digest: EventDigest | undefined) => (digest ? `${digest.n}:${digest.hash.digest("hex")}` : "0");

/**
 * Re-reads the committed Spine on a fresh read-only connection and compares
 * every aux work item, its edges, events and revision, and the phase.
 */
function verifyCommittedCutover(aux: Db, spinePath: string, batchSize: number, sampleLimit: number): WorkCutoverVerification {
  const spine = openRuntimeSqliteDatabase(spinePath, { readonly: true });
  try {
    spine.exec("PRAGMA query_only = ON;");
    spine.exec("PRAGMA busy_timeout = 5000;");
    spine.exec("BEGIN DEFERRED;");
    const phase = readWorkMigrationState(spine).phase;
    const records = { checked: 0, matched: 0, mismatched: new Sampler(sampleLimit) };
    const edges = { checked: 0, matched: 0, mismatched: new Sampler(sampleLimit) };
    const events = { works: 0, sourceEvents: 0, spineEvents: 0, mismatched: new Sampler(sampleLimit) };
    const revisions = { checked: 0, matched: 0, mismatched: new Sampler(sampleLimit) };

    let cursor = "";
    for (;;) {
      const rows = aux.query<Parameters<typeof decodeAuxWorkItemRow>[0]>(
        "SELECT * FROM collaboration_records WHERE kind = 'work_item' AND id > ? ORDER BY id LIMIT ?",
      ).all(cursor, batchSize);
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1].id;
      const ids = rows.map((row) => row.id);
      for (const row of rows) {
        const source = decodeAuxWorkItemRow(row);
        const read = readWorkRow(spine, row.id);
        const decoded = read ? decodeWorkRead(read).record : null;
        records.checked += 1;
        if (decoded && normalizedWorkRecordHash(decoded) === normalizedWorkRecordHash(source)) records.matched += 1;
        else records.mismatched.add(row.id);

        const node = source.metadata?.[WORK_SWARM_NODE_METADATA_KEY] as { needs?: unknown; feedsBackTo?: unknown } | undefined;
        const expected = [normalizeWorkEdgeSet(node?.needs ?? [], "needs"), normalizeWorkEdgeSet(node?.feedsBackTo ?? [], "feedsBackTo")];
        edges.checked += 1;
        if (read && canonicalWorkJson([read.needs, read.feedsBackTo]) === canonicalWorkJson(expected)) edges.matched += 1;
        else edges.mismatched.add(row.id);

        const revision = source.metadata?.[WORK_REVISION_METADATA_KEY];
        if (revision !== undefined) {
          revisions.checked += 1;
          if (decoded?.metadata?.[WORK_REVISION_METADATA_KEY] === revision) revisions.matched += 1;
          else revisions.mismatched.add(row.id);
        }
      }
      const sourceDigests = digestEvents(
        aux,
        (marks) => `SELECT * FROM collaboration_events WHERE record_id IN (${marks}) AND (record_id, created_at, id) > (?, ?, ?)
          ORDER BY record_id, created_at, id LIMIT ?`,
        ids,
        batchSize,
        (row) => ({
          owner: row.record_id as string,
          at: row.created_at as number,
          id: row.id as string,
          hash: normalizedWorkEventHash(decodeAuxEventRow(row as Parameters<typeof decodeAuxEventRow>[0])),
        }),
      );
      const spineDigests = digestEvents(
        spine,
        (marks) => `SELECT id, work_id, created_at, data_json FROM work_event WHERE work_id IN (${marks}) AND (work_id, created_at, id) > (?, ?, ?)
          ORDER BY work_id, created_at, id LIMIT ?`,
        ids,
        batchSize,
        (row) => ({
          owner: row.work_id as string,
          at: row.created_at as number,
          id: row.id as string,
          hash: normalizedWorkEventHash(decodeWorkEvent(JSON.parse(row.data_json as string) as StoredEventData)),
        }),
      );
      for (const id of ids) {
        const source = sourceDigests.get(id);
        const target = spineDigests.get(id);
        events.works += 1;
        events.sourceEvents += source?.n ?? 0;
        events.spineEvents += target?.n ?? 0;
        if (digestKey(source) !== digestKey(target)) events.mismatched.add(id);
      }
      if (rows.length < batchSize) break;
    }

    const problems: string[] = [];
    if (phase !== WORK_MIGRATION_AUTHORITATIVE_PHASE) problems.push(`work_migration.phase reads ${String(phase)} after the commit.`);
    for (const [name, value] of Object.entries({ records, edges, events, revisions })) {
      if (value.mismatched.count > 0) problems.push(`${value.mismatched.count} ${name} mismatch(es) after the commit.`);
    }
    return {
      ok: problems.length === 0,
      phase,
      records: { checked: records.checked, matched: records.matched, mismatched: records.mismatched.toJSON() },
      edges: { checked: edges.checked, matched: edges.matched, mismatched: edges.mismatched.toJSON() },
      events: { works: events.works, sourceEvents: events.sourceEvents, spineEvents: events.spineEvents, mismatched: events.mismatched.toJSON() },
      revisions: { checked: revisions.checked, matched: revisions.matched, mismatched: revisions.mismatched.toJSON() },
      problems,
    };
  } finally {
    try { spine.exec("ROLLBACK;"); } catch {}
    spine.close?.();
  }
}

// ---------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------

function scanDivergence(spine: Db, batchSize: number, sampleLimit: number): Omit<WorkCutoverDivergence, "spineHead" | "aux"> {
  const changedWork = new Sampler(sampleLimit);
  const unmappedWork = new Sampler(sampleLimit);
  const unmappedEvents = new Sampler(sampleLimit);
  let cursor = "";
  for (;;) {
    const rows = spine.query<{ id: string; digest: string | null }>(
      `SELECT w.id, m.digest FROM work w
       LEFT JOIN work_legacy_map m ON m.source = ?1 AND m.kind = 'work' AND m.old_id = w.id
       WHERE w.id > ?2 ORDER BY w.id LIMIT ?3`,
    ).all(WORK_CUTOVER_LEGACY_SOURCE, cursor, batchSize);
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;
    for (const row of rows) {
      if (row.digest === null) {
        unmappedWork.add(row.id);
        continue;
      }
      const read = readWorkRow(spine, row.id);
      if (!read || normalizedWorkRecordHash(decodeWorkRead(read).record) !== row.digest) changedWork.add(row.id);
    }
    if (rows.length < batchSize) break;
  }
  cursor = "";
  for (;;) {
    const rows = spine.query<{ id: string }>(
      `SELECT e.id FROM work_event e
       WHERE e.id > ?2 AND NOT EXISTS (
         SELECT 1 FROM work_legacy_map m WHERE m.source = ?1 AND m.kind = 'work_event' AND m.old_id = e.id)
       ORDER BY e.id LIMIT ?3`,
    ).all(WORK_CUTOVER_LEGACY_SOURCE, cursor, batchSize);
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;
    for (const row of rows) unmappedEvents.add(row.id);
    if (rows.length < batchSize) break;
  }
  return { changedWork: changedWork.toJSON(), unmappedWork: unmappedWork.toJSON(), unmappedEvents: unmappedEvents.toJSON() };
}

function auxWritesAfter(auxPath: string, watermark: number, batchSize: number, sampleLimit: number): NonNullable<WorkCutoverDivergence["aux"]> {
  const aux = openRuntimeSqliteDatabase(auxPath, { readonly: true });
  try {
    aux.exec("PRAGMA query_only = ON;");
    aux.exec("PRAGMA busy_timeout = 5000;");
    aux.exec("BEGIN DEFERRED;");
    const writes = new Sampler(sampleLimit);
    let cursor = "";
    for (;;) {
      const rows = aux.query<{ id: string }>(
        `SELECT r.id FROM collaboration_records r WHERE r.kind = 'work_item' AND r.id > ?1
           AND (r.updated_at > ?2 OR EXISTS (SELECT 1 FROM collaboration_events e WHERE e.record_id = r.id AND e.created_at > ?2))
         ORDER BY r.id LIMIT ?3`,
      ).all(cursor, watermark, batchSize);
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1].id;
      for (const row of rows) writes.add(row.id);
      if (rows.length < batchSize) break;
    }
    return { highWater: auxHighWater(aux), writesAfterSourceWatermark: writes.toJSON() };
  } finally {
    try { aux.exec("ROLLBACK;"); } catch {}
    aux.close?.();
  }
}

/**
 * Hands work authority back to the broker store: records `reverse_watermark`
 * at the Spine head and moves the phase from `spine_authoritative` to
 * `rolled_back` in one transaction. A second rollback is a no-op report.
 */
export function rollbackWorkCutover(options: WorkCutoverRollbackOptions): WorkCutoverRollbackResult {
  const started = performance.now();
  const { spinePath, auxPath } = options;
  const batchSize = boundedBatch(options.batchSize, CUTOVER_REHEARSAL_DEFAULT_BATCH_SIZE, "batchSize", CUTOVER_REHEARSAL_MAX_BATCH_SIZE);
  const sampleLimit = boundedBatch(options.sampleLimit, CUTOVER_REHEARSAL_DEFAULT_SAMPLE_LIMIT, "sampleLimit");
  const timeoutMs = lockTimeout(options.lockTimeoutMs);
  requireFile(spinePath, "spine");
  if (auxPath !== undefined) requireFile(auxPath, "aux");

  const before = readLiveState(spinePath);
  const result = (fields: Partial<WorkCutoverRollbackResult> & Pick<WorkCutoverRollbackResult, "outcome">): WorkCutoverRollbackResult => ({
    changed: false,
    before,
    after: before,
    divergence: null,
    refusal: null,
    ...fields,
    durationMs: Math.round(performance.now() - started),
  });
  const refuse = (code: WorkCutoverRefusalCode, message: string, state: WorkMigrationState = before) =>
    result({ outcome: "refused", refusal: { code, message }, before: state, after: state });

  if (options.confirm !== true) return refuse("confirm_required", "Pass confirm: true to roll back. Nothing was changed.");
  if (before.phase === "rolled_back") return result({ outcome: "already_rolled_back" });
  if (before.phase !== WORK_MIGRATION_AUTHORITATIVE_PHASE) {
    return refuse("nothing_to_roll_back", `The work migration is ${before.phase === null ? "not started" : `in ${before.phase}`}; only spine_authoritative rolls back. Nothing was changed.`);
  }

  const spine = openWriteLocked(spinePath, timeoutMs);
  if (!spine) return refuse("spine_busy", `Another process is writing the Spine store ${spinePath}. Retry when it is idle. Nothing was changed.`);
  let divergence: Omit<WorkCutoverDivergence, "aux">;
  let after: WorkMigrationState;
  try {
    const current = readWorkMigrationState(spine);
    if (current.phase === "rolled_back") {
      release(spine);
      return result({ outcome: "already_rolled_back", before: current, after: current });
    }
    if (current.phase !== WORK_MIGRATION_AUTHORITATIVE_PHASE) {
      release(spine);
      return refuse("nothing_to_roll_back", `The work migration moved to ${String(current.phase)}; nothing was changed.`, current);
    }
    const scan = scanDivergence(spine, batchSize, sampleLimit);
    const transition = setWorkMigrationPhaseInTx(spine, "rolled_back", { expectedPhase: WORK_MIGRATION_AUTHORITATIVE_PHASE });
    spine.exec("COMMIT;");
    after = transition.state;
    divergence = { spineHead: transition.state.reverseWatermark, ...scan };
  } catch (error) {
    try { spine.exec("ROLLBACK;"); } catch {}
    throw new WorkCutoverApplyError(
      "rollback_failed",
      `The rollback transaction failed: ${(error as Error)?.message ?? String(error)}. It rolled back; nothing was changed.`,
    );
  } finally {
    try { spine.close?.(); } catch {}
  }
  const aux = auxPath === undefined ? null : auxWritesAfter(auxPath, after.sourceWatermark, batchSize, sampleLimit);
  return result({ outcome: "rolled_back", changed: true, after, divergence: { ...divergence, aux } });
}

import { randomUUID } from "node:crypto";
import type { ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";

export { WORK_RUNS_AND_EVIDENCE_SQLITE_SCHEMA } from "./schema-sql.js";

export const WORK_RUN_STATES = ["active", "paused", "completed", "cancelled"] as const;
export type WorkRunState = (typeof WORK_RUN_STATES)[number];

export const BUILTIN_WORK_EVIDENCE_KINDS = [
  "screenshot.before",
  "screenshot.after",
  "visual_diff",
  "brief",
  "direction",
  "branch",
  "commit",
  "check_result",
  "critique",
  "approval",
] as const;

export type BuiltinWorkEvidenceKind = (typeof BUILTIN_WORK_EVIDENCE_KINDS)[number];
export type WorkEvidenceKind = BuiltinWorkEvidenceKind | (string & {});

export interface WorkRunRecord {
  id: string;
  connectionId: string | null;
  lifecycleId: string;
  lifecycleVersion: number;
  lifecycleHash: string;
  rootWorkId: string;
  baseSha: string | null;
  briefRev: string | null;
  captureSettingsHash: string | null;
  params: Record<string, unknown>;
  state: WorkRunState;
  failureCount: number;
  maxFailures: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateWorkRunInput {
  id?: string;
  connectionId?: string | null;
  lifecycleId: string;
  lifecycleVersion: number;
  lifecycleHash: string;
  rootWorkId: string;
  baseSha?: string | null;
  briefRev?: string | null;
  captureSettingsHash?: string | null;
  params?: Record<string, unknown>;
  maxFailures?: number;
}

export interface WorkEvidenceRecord {
  id: string;
  runId: string;
  workId: string | null;
  round: number;
  kind: WorkEvidenceKind;
  ref: string;
  sha256: string;
  producedByStepId: string | null;
  supersededBy: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: number;
}

export interface RecordWorkEvidenceInput {
  id?: string;
  runId: string;
  /** Omit or pass null for run-level evidence such as approved `direction`. */
  workId?: string | null;
  round?: number;
  kind: WorkEvidenceKind;
  ref: string;
  sha256: string;
  producedByStepId?: string | null;
  metadata?: Record<string, unknown> | null;
  /** When true, marks any prior active evidence for (runId, workId, round, kind) superseded by this record. */
  supersedePriorForKind?: boolean;
}

export interface QueryWorkEvidenceInput {
  runId: string;
  /** Pass null for run-level evidence, a string for item evidence, or undefined for all. */
  workId?: string | null;
  round?: number;
  kind?: WorkEvidenceKind;
  includeSuperseded?: boolean;
}

interface WorkRunRow {
  id: string;
  connection_id: string | null;
  lifecycle_id: string;
  lifecycle_version: number;
  lifecycle_hash: string;
  root_work_id: string;
  base_sha: string | null;
  brief_rev: string | null;
  capture_settings_hash: string | null;
  params_json: string;
  state: WorkRunState;
  failure_count: number;
  max_failures: number;
  created_at: number;
  updated_at: number;
}

interface WorkEvidenceRow {
  id: string;
  run_id: string;
  work_id: string | null;
  round: number;
  kind: string;
  ref: string;
  sha256: string;
  produced_by_step_id: string | null;
  superseded_by: string | null;
  metadata_json: string | null;
  created_at: number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const EVIDENCE_KIND_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

export function isValidWorkEvidenceKind(kind: string): boolean {
  return EVIDENCE_KIND_PATTERN.test(kind);
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function toWorkRun(row: WorkRunRow): WorkRunRecord {
  return {
    id: row.id,
    connectionId: row.connection_id,
    lifecycleId: row.lifecycle_id,
    lifecycleVersion: row.lifecycle_version,
    lifecycleHash: row.lifecycle_hash,
    rootWorkId: row.root_work_id,
    baseSha: row.base_sha,
    briefRev: row.brief_rev,
    captureSettingsHash: row.capture_settings_hash,
    params: parseJsonRecord(row.params_json) ?? {},
    state: row.state,
    failureCount: row.failure_count,
    maxFailures: row.max_failures,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toWorkEvidence(row: WorkEvidenceRow): WorkEvidenceRecord {
  return {
    id: row.id,
    runId: row.run_id,
    workId: row.work_id,
    round: row.round,
    kind: row.kind,
    ref: row.ref,
    sha256: row.sha256,
    producedByStepId: row.produced_by_step_id,
    supersededBy: row.superseded_by,
    metadata: parseJsonRecord(row.metadata_json),
    createdAt: row.created_at,
  };
}

/** A schedule reflects both the committed plan and its live flights. This
 * instance belongs to the runtime writing the plans. Missing observations
 * never certify an unchanged read. Rotate the epoch on restart. */
export class WorkScheduleHead {
  private readonly epoch = randomUUID();
  private generation = 0;
  private readonly readers = new Set<(revision: string) => void>();
  private queued = false;

  constructor(readonly heartbeatMs: number) {}

  stamp() { return this.epoch + "." + this.generation; }

  changed() {
    this.generation++;
    if (this.queued || !this.readers.size) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.publish();
    });
  }

  /** Reuse the runtime control stream beat. No timer or database read. */
  publish() {
    if (!this.readers.size) return;
    const revision = this.stamp();
    for (const send of this.readers) {
      try { send(revision); } catch { this.readers.delete(send); }
    }
  }

  watch(send: (revision: string) => void) {
    this.readers.add(send);
    return () => { this.readers.delete(send); };
  }
}

// A run id is normally "run-" plus a UUID. 128 encoded query parameters
// use about 6 KiB, leaving room for the path and headers in an 8 KiB request.
export const SCHEDULE_PAGE_SIZE = 128;

/**
 * Runtime-owned store for pinned workflow runs and content-addressed evidence.
 *
 * Every workflow run pins its `lifecycle_hash` and frozen inputs (`base_sha`,
 * `brief_rev`, `capture_settings_hash`) at creation time so editing a preset
 * never mutates active runs. Evidence rows carry digests rather than blob bytes,
 * support run-level `direction` artifacts inherited by sibling items, and fence
 * revisions via `round` and `superseded_by`.
 */
export class WorkRunStore {
  constructor(
    private readonly database: ControlPlaneSqliteTransactionalDatabase,
    private readonly now: () => number = Date.now,
    readonly scheduleHead?: WorkScheduleHead,
  ) {}

  private changed = () => { this.scheduleHead?.changed(); };

  /** Compound writes can stage several run changes before the outer SQLite
   * transaction commits. A rollback discards the pending notification. */
  transaction<T>(write: () => T): T {
    const notify = this.changed;
    let dirty = false;
    this.changed = () => { dirty = true; };
    let result: T;
    try { result = this.database.transaction(write)(); }
    finally { this.changed = notify; }
    if (dirty) notify();
    return result;
  }

  createRun(input: CreateWorkRunInput): WorkRunRecord {
    const id = input.id?.trim() || `run-${randomUUID()}`;
    const lifecycleId = input.lifecycleId.trim();
    const lifecycleHash = input.lifecycleHash.trim();
    const rootWorkId = input.rootWorkId.trim();
    if (!lifecycleId) throw new Error("lifecycleId is required.");
    if (!lifecycleHash) throw new Error("lifecycleHash is required.");
    if (!rootWorkId) throw new Error("rootWorkId is required.");
    if (!Number.isInteger(input.lifecycleVersion) || input.lifecycleVersion < 1) {
      throw new Error("lifecycleVersion must be a positive integer.");
    }
    const maxFailures = input.maxFailures ?? 2;
    if (!Number.isInteger(maxFailures) || maxFailures < 1) {
      throw new Error("maxFailures must be a positive integer.");
    }
    const now = this.now();
    this.database.query(`
      INSERT INTO work_runs (
        id, connection_id, lifecycle_id, lifecycle_version, lifecycle_hash,
        root_work_id, base_sha, brief_rev, capture_settings_hash, params_json,
        state, failure_count, max_failures, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'active', 0, ?11, ?12, ?12)
    `).run(
      id,
      input.connectionId?.trim() || null,
      lifecycleId,
      input.lifecycleVersion,
      lifecycleHash,
      rootWorkId,
      input.baseSha?.trim() || null,
      input.briefRev?.trim() || null,
      input.captureSettingsHash?.trim() || null,
      JSON.stringify(input.params ?? {}),
      maxFailures,
      now,
    );
    this.changed();
    return this.getRun(id)!;
  }

  /** Seek exactly the requested plans, including completed ones. A work
   * id is never an alias here, and no reconciliation can run on this path. */
  scheduleRows(ids: readonly string[]) {
    if (!ids.length) return [];
    if (ids.length > SCHEDULE_PAGE_SIZE) throw new RangeError("Too many schedule ids");
    return this.database.query<Pick<WorkRunRow, "id" | "root_work_id" | "params_json" | "state" | "updated_at">>(`
      SELECT id, root_work_id, params_json, state, updated_at
      FROM work_runs WHERE id IN (SELECT value FROM json_each(?1)) LIMIT ?2
    `).all(JSON.stringify(ids), ids.length).map(row => ({
      id: row.id, rootWorkId: row.root_work_id, params: parseJsonRecord(row.params_json) ?? {},
      state: row.state, updatedAt: row.updated_at,
    }));
  }

  getRun(runId: string): WorkRunRecord | null {
    const row = this.database.query<WorkRunRow>(
      "SELECT * FROM work_runs WHERE id = ?1",
    ).get(runId);
    return row ? toWorkRun(row) : null;
  }

  listRuns(filter: { connectionId?: string; state?: WorkRunState; rootWorkId?: string } = {}): WorkRunRecord[] {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (filter.connectionId !== undefined) {
      values.push(filter.connectionId);
      clauses.push(`connection_id = ?${values.length}`);
    }
    if (filter.state !== undefined) {
      values.push(filter.state);
      clauses.push(`state = ?${values.length}`);
    }
    if (filter.rootWorkId !== undefined) {
      values.push(filter.rootWorkId);
      clauses.push(`root_work_id = ?${values.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.database.query<WorkRunRow>(
      `SELECT * FROM work_runs ${where} ORDER BY created_at DESC`,
    ).all(...values);
    return rows.map(toWorkRun);
  }

  setRunState(runId: string, state: WorkRunState): WorkRunRecord {
    if (!WORK_RUN_STATES.includes(state)) {
      throw new Error(`Invalid work run state: ${String(state)}`);
    }
    const committed = this.database.transaction(() => {
      const existing = this.getRun(runId);
      if (!existing) throw new Error(`Work run not found: ${runId}`);
      const now = this.now();
      this.database.query(
        "UPDATE work_runs SET state = ?1, updated_at = ?2 WHERE id = ?3",
      ).run(state, now, runId);
      return this.getRun(runId)!;
    })();
    this.changed();
    return committed;
  }

  /** Sets a paused run active again and clears its failure count. */
  resumeRun(runId: string): WorkRunRecord {
    const committed = this.database.transaction(() => {
      const existing = this.getRun(runId);
      if (!existing) throw new Error(`Work run not found: ${runId}`);
      this.database.query(
        "UPDATE work_runs SET state = 'active', failure_count = 0, updated_at = ?1 WHERE id = ?2",
      ).run(this.now(), runId);
      return this.getRun(runId)!;
    })();
    this.changed();
    return committed;
  }

  /** Merges a JSON patch into `work_runs.params_json` inside a transaction. */
  updateRunParams(runId: string, patch: Record<string, unknown>): WorkRunRecord {
    const committed = this.database.transaction(() => {
      const existing = this.getRun(runId);
      if (!existing) throw new Error(`Work run not found: ${runId}`);
      const merged = { ...existing.params, ...patch };
      const now = this.now();
      this.database.query(
        "UPDATE work_runs SET params_json = ?1, updated_at = ?2 WHERE id = ?3",
      ).run(JSON.stringify(merged), now, runId);
      return this.getRun(runId)!;
    })();
    this.changed();
    return committed;
  }

  /**
   * Increments `failure_count` and trips the deterministic circuit breaker
   * (`state = 'paused'`) once `failure_count >= max_failures`.
   */
  recordFailure(runId: string): { run: WorkRunRecord; paused: boolean } {
    const committed = this.database.transaction(() => {
      const existing = this.getRun(runId);
      if (!existing) throw new Error(`Work run not found: ${runId}`);
      const nextFailures = existing.failureCount + 1;
      const shouldPause = existing.state === "active" && nextFailures >= existing.maxFailures;
      const nextState: WorkRunState = shouldPause ? "paused" : existing.state;
      const now = this.now();
      this.database.query(
        "UPDATE work_runs SET failure_count = ?1, state = ?2, updated_at = ?3 WHERE id = ?4",
      ).run(nextFailures, nextState, now, runId);
      return { run: this.getRun(runId)!, paused: shouldPause };
    })();
    this.changed();
    return committed;
  }

  recordEvidence(input: RecordWorkEvidenceInput): WorkEvidenceRecord {
    const id = input.id?.trim() || `ev-${randomUUID()}`;
    const kind = input.kind.trim();
    const ref = input.ref.trim();
    const sha256 = input.sha256.trim().toLowerCase();
    const round = input.round ?? 1;
    if (!isValidWorkEvidenceKind(kind)) {
      throw new Error(`Invalid evidence kind: ${kind}`);
    }
    if (!ref) throw new Error("Evidence ref is required.");
    if (!SHA256_HEX.test(sha256)) {
      throw new Error("Evidence sha256 must be a 64-character lowercase hex digest.");
    }
    if (!Number.isInteger(round) || round < 1) {
      throw new Error("Evidence round must be a positive integer.");
    }
    const workId = input.workId?.trim() || null;
    return this.database.transaction(() => {
      if (!this.getRun(input.runId)) {
        throw new Error(`Work run not found: ${input.runId}`);
      }
      if (input.supersedePriorForKind) {
        if (workId === null) {
          this.database.query(`
            UPDATE work_evidence
            SET superseded_by = ?1
            WHERE run_id = ?2 AND work_id IS NULL AND round = ?3 AND kind = ?4 AND superseded_by IS NULL
          `).run(id, input.runId, round, kind);
        } else {
          this.database.query(`
            UPDATE work_evidence
            SET superseded_by = ?1
            WHERE run_id = ?2 AND work_id = ?3 AND round = ?4 AND kind = ?5 AND superseded_by IS NULL
          `).run(id, input.runId, workId, round, kind);
        }
      }
      const now = this.now();
      this.database.query(`
        INSERT INTO work_evidence (
          id, run_id, work_id, round, kind, ref, sha256,
          produced_by_step_id, superseded_by, metadata_json, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?10)
      `).run(
        id,
        input.runId,
        workId,
        round,
        kind,
        ref,
        sha256,
        input.producedByStepId?.trim() || null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now,
      );
      return this.getEvidence(id)!;
    })();
  }

  getEvidence(evidenceId: string): WorkEvidenceRecord | null {
    const row = this.database.query<WorkEvidenceRow>(
      "SELECT * FROM work_evidence WHERE id = ?1",
    ).get(evidenceId);
    return row ? toWorkEvidence(row) : null;
  }

  listEvidence(query: QueryWorkEvidenceInput): WorkEvidenceRecord[] {
    const clauses: string[] = ["run_id = ?1"];
    const values: unknown[] = [query.runId];
    if (query.workId === null) {
      clauses.push("work_id IS NULL");
    } else if (query.workId !== undefined) {
      values.push(query.workId);
      clauses.push(`work_id = ?${values.length}`);
    }
    if (query.round !== undefined) {
      values.push(query.round);
      clauses.push(`round = ?${values.length}`);
    }
    if (query.kind !== undefined) {
      values.push(query.kind);
      clauses.push(`kind = ?${values.length}`);
    }
    if (!query.includeSuperseded) {
      clauses.push("superseded_by IS NULL");
    }
    const rows = this.database.query<WorkEvidenceRow>(
      `SELECT * FROM work_evidence WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC`,
    ).all(...values);
    return rows.map(toWorkEvidence);
  }

  /** Marks all active evidence for `(runId, workId, round)` superseded when a revision starts. */
  supersedeRound(runId: string, workId: string, round: number, supersededBy: string): number {
    const marker = supersededBy.trim();
    if (!marker) throw new Error("supersededBy marker is required.");
    const result = this.database.query(`
      UPDATE work_evidence
      SET superseded_by = ?1
      WHERE run_id = ?2 AND work_id = ?3 AND round = ?4 AND superseded_by IS NULL
    `).run(marker, runId, workId, round) as { changes?: number } | undefined;
    return result?.changes ?? 0;
  }

  /**
   * Compare-and-set check for operator approvals and downstream step inputs:
   * returns the matching active (non-superseded) evidence record only when
   * `(runId, workId, round, kind, expectedSha256)` all match.
   */
  verifyActiveEvidenceDigest(input: {
    runId: string;
    workId: string | null;
    round: number;
    kind: WorkEvidenceKind;
    expectedSha256: string;
  }): WorkEvidenceRecord | null {
    const digest = input.expectedSha256.trim().toLowerCase();
    if (!SHA256_HEX.test(digest)) return null;
    const row = input.workId === null
      ? this.database.query<WorkEvidenceRow>(`
          SELECT * FROM work_evidence
          WHERE run_id = ?1 AND work_id IS NULL AND round = ?2 AND kind = ?3
            AND sha256 = ?4 AND superseded_by IS NULL
          ORDER BY created_at DESC LIMIT 1
        `).get(input.runId, input.round, input.kind, digest)
      : this.database.query<WorkEvidenceRow>(`
          SELECT * FROM work_evidence
          WHERE run_id = ?1 AND work_id = ?2 AND round = ?3 AND kind = ?4
            AND sha256 = ?5 AND superseded_by IS NULL
          ORDER BY created_at DESC LIMIT 1
        `).get(input.runId, input.workId, input.round, input.kind, digest);
    return row ? toWorkEvidence(row) : null;
  }
}

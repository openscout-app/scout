import { createHash, randomUUID } from "node:crypto";
import {
  defaultWorkStepReplayPolicy,
  WORK_STATION_STEP_KINDS,
  WORK_STATION_STEP_REPLAY_POLICIES,
  type WorkStationStep,
  type WorkStationStepKind,
  type WorkStationStepReplayPolicy,
} from "@openscout/protocol";

import type { ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";
import { WorkRunStore, type RecordWorkEvidenceInput, type WorkEvidenceKind, type WorkEvidenceRecord } from "./work-evidence.js";

export const WORK_STEPS_SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS work_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES work_runs(id) ON DELETE CASCADE,
  connection_id TEXT,
  work_id TEXT NOT NULL,
  station TEXT NOT NULL,
  step_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('agent_turn', 'capture', 'check', 'integrate', 'operator_gate')),
  round INTEGER NOT NULL DEFAULT 1 CHECK (round >= 1),
  input_digest TEXT NOT NULL,
  replay_policy TEXT NOT NULL CHECK (replay_policy IN ('safe', 'reconcile_only')),
  state TEXT NOT NULL CHECK (state IN ('intent', 'running', 'completed', 'failed', 'interrupted')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  action_id TEXT REFERENCES durable_actions(id) ON DELETE SET NULL,
  flight_id TEXT,
  branch_ref TEXT,
  head_sha TEXT,
  result_json TEXT,
  error TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (run_id, work_id, station, step_id, round, input_digest)
);
CREATE INDEX IF NOT EXISTS idx_work_steps_run_state
  ON work_steps (run_id, state);
CREATE INDEX IF NOT EXISTS idx_work_steps_work_round_step
  ON work_steps (work_id, round, step_id);
`;

export const WORK_STEP_STATES = ["intent", "running", "completed", "failed", "interrupted"] as const;
export type WorkStepState = (typeof WORK_STEP_STATES)[number];

export interface WorkStepRecord {
  id: string;
  runId: string;
  connectionId: string | null;
  workId: string;
  station: string;
  stepId: string;
  kind: WorkStationStepKind;
  round: number;
  inputDigest: string;
  replayPolicy: WorkStationStepReplayPolicy;
  state: WorkStepState;
  attempts: number;
  maxAttempts: number;
  actionId: string | null;
  flightId: string | null;
  branchRef: string | null;
  headSha: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
  leaseGeneration: number;
  createdAt: number;
  updatedAt: number;
}

export interface PlanStationStepsInput {
  steps: readonly WorkStationStep[];
  existing: readonly WorkStepRecord[];
  /** Step-scoped input digest per stepId (e.g. headSha + captureSettings for capture). */
  inputDigests: Record<string, string>;
}

export interface PlannedRunnableStep {
  step: WorkStationStep;
  inputDigest: string;
  replayPolicy: WorkStationStepReplayPolicy;
  maxAttempts: number;
  retryOfStepId: string | null;
}

export interface StationStepPlan {
  runnable: PlannedRunnableStep[];
  waiting: Array<{ stepId: string; missingNeeds: string[] }>;
  running: WorkStepRecord[];
  completed: WorkStepRecord[];
  needsReconciliation: WorkStepRecord[];
  exhausted: WorkStepRecord[];
}

export interface RecordStepIntentInput {
  id?: string;
  runId: string;
  connectionId?: string | null;
  workId: string;
  station: string;
  stepId: string;
  kind: WorkStationStepKind;
  round?: number;
  inputDigest: string;
  replayPolicy?: WorkStationStepReplayPolicy;
  maxAttempts?: number;
  authorityCellId?: string;
  flightId?: string | null;
  branchRef?: string | null;
  leaseGeneration?: number;
}

export interface CompleteWorkStepInput {
  headSha?: string | null;
  branchRef?: string | null;
  flightId?: string | null;
  result?: Record<string, unknown> | null;
  /** Optional fencing attempt number returned by `claimRunning`. */
  expectedAttempt?: number;
  /** Set true when adopting a previously `interrupted` `reconcile_only` step whose effect landed. */
  allowInterrupted?: boolean;
  evidence?: Array<Omit<RecordWorkEvidenceInput, "runId" | "producedByStepId">>;
}

export type StepReconciliationOutcome =
  | { action: "adopt"; headSha?: string | null; branchRef?: string | null; result?: Record<string, unknown> | null; evidence?: Array<Omit<RecordWorkEvidenceInput, "runId" | "producedByStepId">> }
  | { action: "still_running" }
  | { action: "interrupt"; reason: string };

export interface ReconcileOnBootResult {
  safeMarkedForRetry: WorkStepRecord[];
  adopted: WorkStepRecord[];
  interrupted: WorkStepRecord[];
  stillRunning: WorkStepRecord[];
}

export interface DecideRoundApprovalInput {
  runId: string;
  workId: string;
  round: number;
  /** Evidence kind being judged (for example `screenshot.after`). */
  proofKind: WorkEvidenceKind;
  /** Exact SHA-256 digest of the proof shown to the operator. */
  expectedProofSha256: string;
  verdict: "approve" | "request_revision";
  decidedBy: string;
  note?: string;
  /** Optional run-level `direction` evidence published atomically on approval (calibration gate). */
  publishDirection?: { ref: string; sha256: string; metadata?: Record<string, unknown> };
  /** Optional operator_gate step record to complete atomically on approval. */
  gateStepRowId?: string;
}

export type DecideRoundApprovalResult =
  | {
      status: "approved";
      round: number;
      approval: WorkEvidenceRecord;
      direction: WorkEvidenceRecord | null;
    }
  | {
      status: "revision_requested";
      supersededRound: number;
      nextRound: number;
      supersededCount: number;
      critique: WorkEvidenceRecord;
    }
  | {
      status: "stale";
      reason: string;
    };

interface WorkStepRow {
  id: string;
  run_id: string;
  connection_id: string | null;
  work_id: string;
  station: string;
  step_id: string;
  kind: WorkStationStepKind;
  round: number;
  input_digest: string;
  replay_policy: WorkStationStepReplayPolicy;
  state: WorkStepState;
  attempts: number;
  max_attempts: number;
  action_id: string | null;
  flight_id: string | null;
  branch_ref: string | null;
  head_sha: string | null;
  result_json: string | null;
  error: string | null;
  lease_generation: number;
  created_at: number;
  updated_at: number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Canonical SHA-256 hex digest over a JSON-serializable step input descriptor. */
export function computeWorkStepInputDigest(payload: unknown): string {
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.keys(value as Record<string, unknown>).sort()
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
        .join(",")}}`;
    }
    return JSON.stringify(value);
  };
  return createHash("sha256").update(canonical(payload)).digest("hex");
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

function toWorkStep(row: WorkStepRow): WorkStepRecord {
  return {
    id: row.id,
    runId: row.run_id,
    connectionId: row.connection_id,
    workId: row.work_id,
    station: row.station,
    stepId: row.step_id,
    kind: row.kind,
    round: row.round,
    inputDigest: row.input_digest,
    replayPolicy: row.replay_policy,
    state: row.state,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    actionId: row.action_id,
    flightId: row.flight_id,
    branchRef: row.branch_ref,
    headSha: row.head_sha,
    result: parseJsonRecord(row.result_json),
    error: row.error,
    leaseGeneration: row.lease_generation,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Pure station step planner. Given a station's declared `steps[]`, persisted
 * `work_steps` rows for the item's current round, and current step-scoped
 * `inputDigests`:
 * - Memoizes any step already `completed` for `(stepId, inputDigest)`.
 * - Holds steps whose `needs[]` are not yet completed.
 * - Schedules retries only for `replayPolicy === "safe"` when `attempts < maxAttempts`.
 * - Surfaces `reconcile_only` steps stuck in `intent`/`running`/`interrupted`
 *   instead of blindly launching a duplicate expensive turn or merge.
 */
export function planStationSteps(input: PlanStationStepsInput): StationStepPlan {
  const byStepAndDigest = new Map<string, WorkStepRecord>();
  const latestByStep = new Map<string, WorkStepRecord>();
  for (const row of input.existing) {
    byStepAndDigest.set(`${row.stepId}\0${row.inputDigest}`, row);
    const prev = latestByStep.get(row.stepId);
    if (!prev || row.updatedAt >= prev.updatedAt) {
      latestByStep.set(row.stepId, row);
    }
  }

  const completedIds = new Set<string>();
  const completed: WorkStepRecord[] = [];
  const running: WorkStepRecord[] = [];
  const needsReconciliation: WorkStepRecord[] = [];
  const exhausted: WorkStepRecord[] = [];
  const runnable: PlannedRunnableStep[] = [];
  const waiting: Array<{ stepId: string; missingNeeds: string[] }> = [];

  // Pass 1: identify steps memoized as completed for their current input digest.
  for (const step of input.steps) {
    const digest = input.inputDigests[step.id];
    const match = digest ? byStepAndDigest.get(`${step.id}\0${digest}`) : undefined;
    if (match?.state === "completed") {
      completedIds.add(step.id);
      completed.push(match);
    }
  }

  // Pass 2: classify remaining steps respecting needs, replayPolicy, and attempt caps.
  for (const step of input.steps) {
    if (completedIds.has(step.id)) continue;

    const missingNeeds = (step.needs ?? []).filter((dep) => !completedIds.has(dep));
    if (missingNeeds.length > 0) {
      waiting.push({ stepId: step.id, missingNeeds });
      continue;
    }

    const digest = input.inputDigests[step.id];
    if (!digest) {
      waiting.push({ stepId: step.id, missingNeeds: ["<input_digest>"] });
      continue;
    }

    const replayPolicy = step.replayPolicy ?? defaultWorkStepReplayPolicy(step.kind);
    const maxAttempts = step.maxAttempts ?? (replayPolicy === "safe" ? 3 : 1);
    const match = byStepAndDigest.get(`${step.id}\0${digest}`) ?? latestByStep.get(step.id);

    if (match && match.inputDigest === digest) {
      if (match.state === "running") {
        running.push(match);
        continue;
      }
      if (match.state === "intent") {
        needsReconciliation.push(match);
        continue;
      }
      if (match.state === "interrupted" || match.state === "failed") {
        if (replayPolicy === "safe" && match.attempts < maxAttempts) {
          runnable.push({ step, inputDigest: digest, replayPolicy, maxAttempts, retryOfStepId: match.id });
        } else if (replayPolicy === "reconcile_only" && match.state === "interrupted") {
          needsReconciliation.push(match);
        } else {
          exhausted.push(match);
        }
        continue;
      }
    }

    runnable.push({ step, inputDigest: digest, replayPolicy, maxAttempts, retryOfStepId: null });
  }

  return { runnable, waiting, running, completed, needsReconciliation, exhausted };
}

/**
 * Runtime-owned memoized step runner and CAS round-approval coordinator backed
 * by `control-plane.sqlite` (`work_steps`, `durable_actions`, `work_runs`, `work_evidence`).
 */
export class WorkStepRunner {
  readonly runs: WorkRunStore;

  constructor(
    private readonly database: ControlPlaneSqliteTransactionalDatabase,
    private readonly now: () => number = Date.now,
    runs?: WorkRunStore,
  ) {
    this.runs = runs ?? new WorkRunStore(database, this.now);
  }

  getStep(stepRowId: string): WorkStepRecord | null {
    const row = this.database.query<WorkStepRow>(
      "SELECT * FROM work_steps WHERE id = ?1",
    ).get(stepRowId);
    return row ? toWorkStep(row) : null;
  }

  findStepByDigest(runId: string, workId: string, station: string, stepId: string, round: number, inputDigest: string): WorkStepRecord | null {
    const row = this.database.query<WorkStepRow>(
      "SELECT * FROM work_steps WHERE run_id = ?1 AND work_id = ?2 AND station = ?3 AND step_id = ?4 AND round = ?5 AND input_digest = ?6",
    ).get(runId, workId, station, stepId, round, inputDigest);
    return row ? toWorkStep(row) : null;
  }

  listSteps(filter: { runId?: string; workId?: string; round?: number; state?: WorkStepState } = {}): WorkStepRecord[] {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (filter.runId !== undefined) {
      values.push(filter.runId);
      clauses.push(`run_id = ?${values.length}`);
    }
    if (filter.workId !== undefined) {
      values.push(filter.workId);
      clauses.push(`work_id = ?${values.length}`);
    }
    if (filter.round !== undefined) {
      values.push(filter.round);
      clauses.push(`round = ?${values.length}`);
    }
    if (filter.state !== undefined) {
      values.push(filter.state);
      clauses.push(`state = ?${values.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.database.query<WorkStepRow>(
      `SELECT * FROM work_steps ${where} ORDER BY created_at ASC, id ASC`,
    ).all(...values);
    return rows.map(toWorkStep);
  }

  /**
   * Commits step intent + backing `durable_actions` row BEFORE executing any
   * side effect. If a matching `(workId, stepId, round, inputDigest)` already
   * completed, returns the memoized record unchanged (`memoized: true`).
   * If a `safe` step previously failed/interrupted with remaining attempts,
   * increments `attempts` and re-arms it to `intent`.
   */
  recordIntent(input: RecordStepIntentInput): { step: WorkStepRecord; memoized: boolean } {
    if (!WORK_STATION_STEP_KINDS.includes(input.kind)) {
      throw new Error(`Invalid work step kind: ${String(input.kind)}`);
    }
    const replayPolicy = input.replayPolicy ?? defaultWorkStepReplayPolicy(input.kind);
    if (!WORK_STATION_STEP_REPLAY_POLICIES.includes(replayPolicy)) {
      throw new Error(`Invalid replay policy: ${String(replayPolicy)}`);
    }
    const round = input.round ?? 1;
    if (!Number.isInteger(round) || round < 1) {
      throw new Error("Step round must be a positive integer.");
    }
    const maxAttempts = input.maxAttempts ?? (replayPolicy === "safe" ? 3 : 1);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new Error("maxAttempts must be a positive integer.");
    }
    const inputDigest = input.inputDigest.trim().toLowerCase();
    if (!SHA256_HEX.test(inputDigest)) {
      throw new Error("Step inputDigest must be a 64-character lowercase SHA-256 hex digest.");
    }

    return this.database.transaction(() => {
      const run = this.runs.getRun(input.runId);
      if (!run) throw new Error(`Work run not found: ${input.runId}`);

      const existing = this.findStepByDigest(input.runId, input.workId, input.station, input.stepId, round, inputDigest);
      if (existing) {
        if (existing.state === "completed") {
          return { step: existing, memoized: true };
        }
        if (run.state !== "active") {
          throw new Error(`Work run ${run.id} is ${run.state}; refusing step execution.`);
        }
        if (existing.state === "running" || existing.state === "intent") {
          return { step: existing, memoized: false };
        }
        if (existing.replayPolicy !== "safe") {
          throw new Error(`Refusing automatic retry for reconcile_only step ${existing.stepId} (${existing.id}).`);
        }
        if (existing.attempts >= existing.maxAttempts) {
          throw new Error(`Step ${existing.stepId} exhausted maxAttempts (${existing.maxAttempts}).`);
        }
        const now = this.now();
        const nextAttempts = existing.attempts + 1;
        this.database.query(`
          UPDATE work_steps
          SET state = 'intent', attempts = ?1, error = NULL,
              flight_id = COALESCE(?2, flight_id), branch_ref = COALESCE(?3, branch_ref),
              lease_generation = ?4, updated_at = ?5
          WHERE id = ?6
        `).run(
          nextAttempts,
          input.flightId?.trim() || null,
          input.branchRef?.trim() || null,
          input.leaseGeneration ?? existing.leaseGeneration,
          now,
          existing.id,
        );
        if (existing.actionId) {
          this.database.query(
            "UPDATE durable_actions SET state = 'pending', updated_at = ?1 WHERE id = ?2",
          ).run(now, existing.actionId);
        }
        return { step: this.getStep(existing.id)!, memoized: false };
      }

      if (run.state !== "active") {
        throw new Error(`Work run ${run.id} is ${run.state}; refusing new step intent.`);
      }

      const now = this.now();
      const stepRowId = input.id?.trim() || `step-${randomUUID()}`;
      const actionId = `act-${stepRowId}`;
      const authorityCellId = input.authorityCellId?.trim() || "local";
      const idempotencyKey = `${input.runId}:${input.workId}:${input.station}:${input.stepId}:r${round}:${inputDigest}`;

      this.database.query(`
        INSERT INTO durable_actions (
          id, kind, subject_id, authority_cell_id, state, idempotency_key,
          lease_owner, lease_generation, lease_expires_at, metadata_json,
          created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, NULL, ?6, NULL, ?7, ?8, ?8)
      `).run(
        actionId,
        `work_step:${input.kind}`,
        input.workId,
        authorityCellId,
        idempotencyKey,
        input.leaseGeneration ?? 0,
        JSON.stringify({ runId: input.runId, station: input.station, stepId: input.stepId, round, inputDigest }),
        now,
      );

      this.database.query(`
        INSERT INTO work_steps (
          id, run_id, connection_id, work_id, station, step_id, kind, round,
          input_digest, replay_policy, state, attempts, max_attempts, action_id,
          flight_id, branch_ref, head_sha, result_json, error, lease_generation,
          created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'intent', 1, ?11, ?12, ?13, ?14, NULL, NULL, NULL, ?15, ?16, ?16)
      `).run(
        stepRowId,
        input.runId,
        input.connectionId?.trim() || run.connectionId,
        input.workId,
        input.station,
        input.stepId,
        input.kind,
        round,
        inputDigest,
        replayPolicy,
        maxAttempts,
        actionId,
        input.flightId?.trim() || null,
        input.branchRef?.trim() || null,
        input.leaseGeneration ?? 0,
        now,
      );

      return { step: this.getStep(stepRowId)!, memoized: false };
    })();
  }

  /**
   * Atomically claims a step transition from `intent -> running`.
   * Only one concurrent worker wins (`claimed: true`); any concurrent loser
   * sees `claimed: false` and must not execute the side effect a second time.
   */
  claimRunning(
    stepRowId: string,
    update: { flightId?: string | null; branchRef?: string | null; leaseGeneration?: number } = {},
  ): { claimed: boolean; step: WorkStepRecord } {
    return this.database.transaction(() => {
      const existing = this.getStep(stepRowId);
      if (!existing) throw new Error(`Work step not found: ${stepRowId}`);
      if (existing.state !== "intent") {
        return { claimed: false, step: existing };
      }
      const now = this.now();
      const result = this.database.query(`
        UPDATE work_steps
        SET state = 'running',
            flight_id = COALESCE(?1, flight_id),
            branch_ref = COALESCE(?2, branch_ref),
            lease_generation = COALESCE(?3, lease_generation),
            updated_at = ?4
        WHERE id = ?5 AND state = 'intent'
      `).run(
        update.flightId?.trim() || null,
        update.branchRef?.trim() || null,
        update.leaseGeneration ?? null,
        now,
        stepRowId,
      ) as { changes?: number } | undefined;
      if ((result?.changes ?? 0) !== 1) {
        return { claimed: false, step: this.getStep(stepRowId)! };
      }
      if (existing.actionId) {
        this.database.query(
          "UPDATE durable_actions SET state = 'running', lease_generation = COALESCE(?1, lease_generation), updated_at = ?2 WHERE id = ?3",
        ).run(update.leaseGeneration ?? null, now, existing.actionId);
      }
      return { claimed: true, step: this.getStep(stepRowId)! };
    })();
  }

  markRunning(
    stepRowId: string,
    update: { flightId?: string | null; branchRef?: string | null; leaseGeneration?: number } = {},
  ): WorkStepRecord {
    const result = this.claimRunning(stepRowId, update);
    if (!result.claimed) {
      throw new Error(`Work step ${stepRowId} is already ${result.step.state} and cannot be claimed for running.`);
    }
    return result.step;
  }

  markCompleted(stepRowId: string, input: CompleteWorkStepInput = {}): { step: WorkStepRecord; evidence: WorkEvidenceRecord[] } {
    return this.database.transaction(() => {
      const existing = this.getStep(stepRowId);
      if (!existing) throw new Error(`Work step not found: ${stepRowId}`);
      if (input.expectedAttempt !== undefined && existing.attempts !== input.expectedAttempt) {
        throw new Error(`Work step ${stepRowId} attempt ${input.expectedAttempt} was superseded by attempt ${existing.attempts}.`);
      }
      const now = this.now();
      const allowedStates = input.allowInterrupted ? "('running', 'intent', 'interrupted')" : "('running', 'intent')";
      const updateResult = this.database.query(`
        UPDATE work_steps
        SET state = 'completed',
            head_sha = COALESCE(?1, head_sha),
            branch_ref = COALESCE(?2, branch_ref),
            flight_id = COALESCE(?3, flight_id),
            result_json = COALESCE(?4, result_json),
            error = NULL,
            updated_at = ?5
        WHERE id = ?6 AND state IN ${allowedStates} AND (?7 IS NULL OR attempts = ?7)
      `).run(
        input.headSha?.trim() || null,
        input.branchRef?.trim() || null,
        input.flightId?.trim() || null,
        input.result ? JSON.stringify(input.result) : null,
        now,
        stepRowId,
        input.expectedAttempt ?? null,
      ) as { changes?: number } | undefined;
      if ((updateResult?.changes ?? 0) !== 1) {
        throw new Error(`Work step ${stepRowId} is not active and cannot be marked completed.`);
      }
      if (existing.actionId) {
        this.database.query(
          "UPDATE durable_actions SET state = 'completed', updated_at = ?1 WHERE id = ?2",
        ).run(now, existing.actionId);
        this.database.query(`
          INSERT INTO durable_checkpoints (action_id, name, payload_json, owner_attempt_id, created_at)
          VALUES (?1, 'completed', ?2, NULL, ?3)
          ON CONFLICT(action_id, name) DO UPDATE SET payload_json = excluded.payload_json, created_at = excluded.created_at
        `).run(existing.actionId, JSON.stringify({ headSha: input.headSha ?? existing.headSha, result: input.result ?? null }), now);
      }
      const recorded: WorkEvidenceRecord[] = [];
      for (const item of input.evidence ?? []) {
        recorded.push(this.runs.recordEvidence({
          ...item,
          runId: existing.runId,
          workId: item.workId === undefined ? existing.workId : item.workId,
          round: item.round ?? existing.round,
          producedByStepId: existing.id,
        }));
      }
      return { step: this.getStep(stepRowId)!, evidence: recorded };
    })();
  }

  markFailed(
    stepRowId: string,
    error: string,
    options: { expectedAttempt?: number } = {},
  ): { step: WorkStepRecord; runPaused: boolean } {
    return this.database.transaction(() => {
      const existing = this.getStep(stepRowId);
      if (!existing) throw new Error(`Work step not found: ${stepRowId}`);
      if (options.expectedAttempt !== undefined && existing.attempts !== options.expectedAttempt) {
        return { step: existing, runPaused: false };
      }
      const now = this.now();
      const message = error.trim().slice(0, 1_000) || "Step failed.";
      const updateResult = this.database.query(
        "UPDATE work_steps SET state = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3 AND state IN ('running', 'intent') AND (?4 IS NULL OR attempts = ?4)",
      ).run(message, now, stepRowId, options.expectedAttempt ?? null) as { changes?: number } | undefined;
      if ((updateResult?.changes ?? 0) !== 1) {
        return { step: this.getStep(stepRowId)!, runPaused: false };
      }
      if (existing.actionId) {
        this.database.query(
          "UPDATE durable_actions SET state = 'failed', updated_at = ?1 WHERE id = ?2",
        ).run(now, existing.actionId);
      }
      const terminalFailure = existing.replayPolicy === "reconcile_only" || existing.attempts >= existing.maxAttempts;
      let runPaused = false;
      if (terminalFailure) {
        runPaused = this.runs.recordFailure(existing.runId).paused;
      }
      return { step: this.getStep(stepRowId)!, runPaused };
    })();
  }

  /** Adopts a landed effect for a previously `interrupted` `reconcile_only` step. */
  adoptInterrupted(
    stepRowId: string,
    input: Omit<CompleteWorkStepInput, "allowInterrupted"> = {},
  ): { step: WorkStepRecord; evidence: WorkEvidenceRecord[] } {
    return this.markCompleted(stepRowId, { ...input, allowInterrupted: true });
  }

  /**
   * Restart/wake recovery for all non-terminal steps in a run:
   * - `safe` steps left in `intent`/`running` transition to `interrupted` so the
   *   planner retries them with backoff without re-running completed upstream steps.
   * - `reconcile_only` steps (`agent_turn`, `integrate`) invoke `reconcile` to
   *   adopt an already-landed flight/commit or mark `interrupted` for inspection.
   */
  reconcileOnBoot(
    runId: string,
    reconcile?: (step: WorkStepRecord) => StepReconciliationOutcome,
    options: { includeInterrupted?: boolean } = {},
  ): ReconcileOnBootResult {
    const safeMarkedForRetry: WorkStepRecord[] = [];
    const adopted: WorkStepRecord[] = [];
    const interrupted: WorkStepRecord[] = [];
    const stillRunning: WorkStepRecord[] = [];

    const inflight = [
      ...this.listSteps({ runId, state: "intent" }),
      ...this.listSteps({ runId, state: "running" }),
      ...(options.includeInterrupted ? this.listSteps({ runId, state: "interrupted" }) : []),
    ];

    for (const step of inflight) {
      if (step.replayPolicy === "safe") {
        const updated = this.markInterrupted(step.id, "Interrupted across runtime restart; safe to retry.");
        safeMarkedForRetry.push(updated);
        continue;
      }

      const outcome: StepReconciliationOutcome = reconcile
        ? reconcile(step)
        : { action: "interrupt", reason: "Outcome unknown after runtime restart; operator reconciliation required." };

      if (outcome.action === "still_running") {
        stillRunning.push(step);
      } else if (outcome.action === "adopt") {
        const { step: completed } = this.markCompleted(step.id, {
          headSha: outcome.headSha,
          branchRef: outcome.branchRef,
          result: outcome.result,
          evidence: outcome.evidence,
          allowInterrupted: true,
        });
        adopted.push(completed);
      } else {
        const updated = this.markInterrupted(step.id, outcome.reason);
        interrupted.push(updated);
      }
    }

    return { safeMarkedForRetry, adopted, interrupted, stillRunning };
  }

  markInterrupted(stepRowId: string, reason: string): WorkStepRecord {
    return this.database.transaction(() => {
      const existing = this.getStep(stepRowId);
      if (!existing) throw new Error(`Work step not found: ${stepRowId}`);
      const now = this.now();
      this.database.query(
        "UPDATE work_steps SET state = 'interrupted', error = ?1, updated_at = ?2 WHERE id = ?3",
      ).run(reason.trim().slice(0, 1_000), now, stepRowId);
      if (existing.actionId) {
        this.database.query(
          "UPDATE durable_actions SET state = 'interrupted', updated_at = ?1 WHERE id = ?2",
        ).run(now, existing.actionId);
      }
      return this.getStep(stepRowId)!;
    })();
  }

  /**
   * Compare-and-set operator approval / revision decision fenced by
   * `(runId, workId, round, expectedProofSha256)`.
   *
   * Clicking an outdated round-1 approval card after round 2 started fails
   * closed with `{ status: "stale" }` and never opens the gate or publishes
   * run-level `direction`.
   */
  decideRoundApproval(input: DecideRoundApprovalInput): DecideRoundApprovalResult {
    return this.database.transaction((): DecideRoundApprovalResult => {
      const run = this.runs.getRun(input.runId);
      if (!run) {
        return { status: "stale", reason: `Work run ${input.runId} no longer exists.` };
      }
      if (run.state === "cancelled") {
        return { status: "stale", reason: `Work run ${input.runId} was cancelled.` };
      }

      const proof = this.runs.verifyActiveEvidenceDigest({
        runId: input.runId,
        workId: input.workId,
        round: input.round,
        kind: input.proofKind,
        expectedSha256: input.expectedProofSha256,
      });
      if (!proof) {
        return {
          status: "stale",
          reason: `Proof for ${input.workId} round ${input.round} (${input.proofKind}) is superseded or does not match expected digest.`,
        };
      }

      // Terminal decision guard: once approved, neither a duplicate approval nor a late revision may reverse it.
      const priorApproval = this.runs.listEvidence({
        runId: input.runId,
        workId: input.workId,
        round: input.round,
        kind: "approval",
      })[0];
      if (priorApproval) {
        return {
          status: "stale",
          reason: `Work ${input.workId} round ${input.round} was already approved (${priorApproval.id}).`,
        };
      }

      if (input.verdict === "request_revision") {
        const nextRound = input.round + 1;
        const critique = this.runs.recordEvidence({
          runId: input.runId,
          workId: input.workId,
          round: input.round,
          kind: "critique",
          ref: `critique:${input.workId}:r${input.round}`,
          sha256: computeWorkStepInputDigest({
            workId: input.workId,
            round: input.round,
            decidedBy: input.decidedBy,
            note: input.note ?? "",
          }),
          metadata: { decidedBy: input.decidedBy, note: input.note ?? null, targetProofId: proof.id },
        });
        const supersededCount = this.runs.supersedeRound(
          input.runId,
          input.workId,
          input.round,
          `revision:round-${nextRound}`,
        );
        return {
          status: "revision_requested",
          supersededRound: input.round,
          nextRound,
          supersededCount,
          critique,
        };
      }

      const approval = this.runs.recordEvidence({
        runId: input.runId,
        workId: input.workId,
        round: input.round,
        kind: "approval",
        ref: `approval:${input.workId}:r${input.round}:${proof.sha256.slice(0, 12)}`,
        sha256: proof.sha256,
        metadata: {
          decidedBy: input.decidedBy,
          note: input.note ?? null,
          approvedProofId: proof.id,
          approvedProofKind: proof.kind,
        },
      });

      let direction: WorkEvidenceRecord | null = null;
      if (input.publishDirection) {
        direction = this.runs.recordEvidence({
          runId: input.runId,
          workId: null,
          round: input.round,
          kind: "direction",
          ref: input.publishDirection.ref,
          sha256: input.publishDirection.sha256,
          supersedePriorForKind: true,
          metadata: {
            ...(input.publishDirection.metadata ?? {}),
            approvedFromWorkId: input.workId,
            approvedRound: input.round,
            approvalEvidenceId: approval.id,
          },
        });
      }

      if (input.gateStepRowId) {
        this.markCompleted(input.gateStepRowId, {
          result: { verdict: "approve", approvalEvidenceId: approval.id, directionEvidenceId: direction?.id ?? null },
        });
      }

      return { status: "approved", round: input.round, approval, direction };
    })();
  }
}

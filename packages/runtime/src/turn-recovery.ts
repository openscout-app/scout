import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { FlightRecord, InvocationRequest } from "@openscout/protocol";

/**
 * Grounded continuation prompts and durable interrupted-turn recovery.
 *
 * Sending a bare `"Continue"` to a finished or interrupted session invites the
 * model to invent hypothetical work or keep rehearsing a finished topic. Every
 * continuation or recovery prompt is grounded in the predecessor flight's
 * actual state, and interrupted-turn recovery is bounded by a persisted state
 * machine so a crashing harness never enters an infinite retry loop.
 */

export const MAX_TURN_RECOVERY_ATTEMPTS = 3;

export type TurnRecoveryState =
  | "pending"
  | "launching"
  | "dispatching"
  | "submitted"
  | "exhausted"
  | "cleared";

export type TurnRecoveryRecord = {
  flightId: string;
  invocationId: string;
  sessionId?: string;
  state: TurnRecoveryState;
  attempts: number;
  maxAttempts: number;
  lastError?: string;
  reason: string;
  createdAt: number;
  updatedAt: number;
};

/**
 * Build a grounded continuation prompt when the operator clicks Continue
 * without typing custom instructions.
 */
export function buildGroundedContinuePrompt(
  flight: Pick<FlightRecord, "id" | "state" | "summary" | "error">,
  invocation?: Pick<InvocationRequest, "id" | "task">,
): string {
  if (flight.state === "failed" || flight.state === "cancelled") {
    return buildInterruptedTurnRecoveryPrompt({
      flightId: flight.id,
      invocationId: invocation?.id,
      summary: flight.error ?? flight.summary,
    });
  }
  if (flight.state === "waiting") {
    return "The operator approved continuing from your checkpoint. Proceed with the next concrete step.";
  }
  return "The operator asked to continue from your last result. Proceed with the next concrete step; if nothing concrete remains, say so concisely rather than inventing new work.";
}

/**
 * Grounded prompt for recovering an interrupted turn after harness/runner loss.
 * Explicitly tells the agent to inspect partial side effects before retrying.
 */
export function buildInterruptedTurnRecoveryPrompt(input: {
  flightId: string;
  invocationId?: string;
  summary?: string;
}): string {
  const ref = input.invocationId ? `task ${input.invocationId} (flight ${input.flightId})` : `flight ${input.flightId}`;
  const detail = input.summary?.trim() ? ` Last recorded status: ${clip(input.summary, 240)}.` : "";
  return `The previous turn for ${ref} was interrupted before completing.${detail} Check the outcome of any interrupted operation before repeating it, then resume from where you left off.`;
}

export type TurnRecoveryTrackerOptions = {
  storePath?: string;
  maxAttempts?: number;
  now?: () => number;
};

/**
 * Durable state machine tracking interrupted-turn recovery across retries:
 * `pending -> launching -> dispatching -> submitted`, bounded by `maxAttempts`
 * before transitioning to `exhausted`.
 */
export class TurnRecoveryTracker {
  private readonly records = new Map<string, TurnRecoveryRecord>();
  private readonly storePath: string | undefined;
  private readonly maxAttempts: number;
  private readonly now: () => number;

  constructor(options: TurnRecoveryTrackerOptions = {}) {
    this.storePath = options.storePath;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? MAX_TURN_RECOVERY_ATTEMPTS);
    this.now = options.now ?? Date.now;
    this.load();
  }

  private load(): void {
    if (!this.storePath || !existsSync(this.storePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { records?: unknown }).records)) return;
      for (const entry of (parsed as { records: TurnRecoveryRecord[] }).records) {
        if (entry && typeof entry.flightId === "string" && typeof entry.invocationId === "string") {
          this.records.set(entry.flightId, entry);
        }
      }
    } catch {
      // Corrupt state file starts empty rather than blocking runtime boot.
    }
  }

  private persist(): void {
    if (!this.storePath) return;
    mkdirSync(dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, records: [...this.records.values()] }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmp, this.storePath);
  }

  get(flightId: string): TurnRecoveryRecord | undefined {
    return this.records.get(flightId);
  }

  list(state?: TurnRecoveryState): TurnRecoveryRecord[] {
    const all = [...this.records.values()];
    return state ? all.filter((entry) => entry.state === state) : all;
  }

  /**
   * Register an interrupted flight for recovery. If it already exists and has
   * exhausted attempts, keeps it exhausted so callers never retry forever.
   */
  schedule(input: {
    flightId: string;
    invocationId: string;
    sessionId?: string;
    reason: string;
  }): TurnRecoveryRecord {
    const existing = this.records.get(input.flightId);
    const now = this.now();
    if (existing) {
      if (existing.state === "exhausted" || existing.state === "submitted") return existing;
      const updated: TurnRecoveryRecord = {
        ...existing,
        state: "pending",
        reason: input.reason,
        updatedAt: now,
      };
      this.records.set(input.flightId, updated);
      this.persist();
      return updated;
    }
    const created: TurnRecoveryRecord = {
      flightId: input.flightId,
      invocationId: input.invocationId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      state: "pending",
      attempts: 0,
      maxAttempts: this.maxAttempts,
      reason: input.reason,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(input.flightId, created);
    this.persist();
    return created;
  }

  /**
   * Advance a pending recovery into `launching` and consume one attempt.
   * Returns `null` when attempts are exhausted or the record is not pending.
   */
  beginAttempt(flightId: string): TurnRecoveryRecord | null {
    const current = this.records.get(flightId);
    if (!current || current.state !== "pending") return null;
    const now = this.now();
    if (current.attempts >= current.maxAttempts) {
      const exhausted: TurnRecoveryRecord = { ...current, state: "exhausted", updatedAt: now };
      this.records.set(flightId, exhausted);
      this.persist();
      return null;
    }
    const next: TurnRecoveryRecord = {
      ...current,
      state: "launching",
      attempts: current.attempts + 1,
      updatedAt: now,
    };
    this.records.set(flightId, next);
    this.persist();
    return next;
  }

  markDispatching(flightId: string): TurnRecoveryRecord | null {
    const current = this.records.get(flightId);
    if (!current || current.state !== "launching") return null;
    const next: TurnRecoveryRecord = { ...current, state: "dispatching", updatedAt: this.now() };
    this.records.set(flightId, next);
    this.persist();
    return next;
  }

  markSubmitted(flightId: string): TurnRecoveryRecord | null {
    const current = this.records.get(flightId);
    if (!current || (current.state !== "launching" && current.state !== "dispatching")) return null;
    const next: TurnRecoveryRecord = { ...current, state: "submitted", lastError: undefined, updatedAt: this.now() };
    this.records.set(flightId, next);
    this.persist();
    return next;
  }

  /**
   * Record a failed recovery attempt. Returns to `pending` while attempts
   * remain, or transitions permanently to `exhausted` once `maxAttempts` is reached.
   */
  markAttemptFailed(flightId: string, error: string): TurnRecoveryRecord | null {
    const current = this.records.get(flightId);
    if (!current) return null;
    const state: TurnRecoveryState = current.attempts >= current.maxAttempts ? "exhausted" : "pending";
    const next: TurnRecoveryRecord = {
      ...current,
      state,
      lastError: clip(error, 300),
      updatedAt: this.now(),
    };
    this.records.set(flightId, next);
    this.persist();
    return next;
  }

  clear(flightId: string): TurnRecoveryRecord | null {
    const current = this.records.get(flightId);
    if (!current) return null;
    const next: TurnRecoveryRecord = { ...current, state: "cleared", updatedAt: this.now() };
    this.records.set(flightId, next);
    this.persist();
    return next;
  }
}

function clip(value: string, max: number): string {
  const cleaned = value.trim().replace(/\s+/gu, " ");
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trimEnd()}…` : cleaned;
}

/**
 * What each watcher last saw. One row per role assignment, rewritten on each
 * look, so a restart keeps the stamp, the open points and the clues.
 */

import type { ScoutId, WatchPoint, WatchStatus } from "@openscout/protocol";

import type { ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import type { WatchStamp } from "./watch-facts.js";

export interface WatchOpenPoint extends WatchPoint {
  since: number;
}

/** The pass now running, saved before it is sent so its answer can be settled after a restart. */
export interface WatchPendingPass {
  passId: string;
  startedAt: number;
  stamp: WatchStamp;
  digest: string;
  /** Digest of the anchors: the baseline a point is told against. */
  baseline: string;
  /** Every fact the pass was shown. It may cite only these. */
  facts: string[];
  sessionId?: string;
}

/** A message to send, kept until the runtime accepts it. The request id makes a resend harmless. */
export interface WatchOutboxMessage {
  requestId: string;
  to: { kind: "agent"; agentId: ScoutId } | { kind: "operator" };
  body: string;
  attempts: number;
}

export interface WatchState {
  version: 1;
  /** Null until the first look has recorded a baseline. */
  stamp: WatchStamp | null;
  digest: string;
  lastCheckedAt: number | null;
  lastPassAt: number | null;
  lastOutcome: WatchStatus["lastOutcome"];
  quietChecks: number;
  pending: WatchPendingPass | null;
  /** Passes in a row that gave no usable answer for the same change. */
  failures: { digest: string; count: number } | null;
  openPoints: WatchOpenPoint[];
  /** Point key to the baseline it was told against. */
  told: Record<string, string>;
  clues: string[];
  outbox: WatchOutboxMessage[];
  /** The last session that looked, for a warm setup. */
  sessionId?: string;
}

export function emptyWatchState(): WatchState {
  return {
    version: 1, stamp: null, digest: "", lastCheckedAt: null, lastPassAt: null, lastOutcome: null, quietChecks: 0,
    pending: null, failures: null, openPoints: [], told: {}, clues: [], outbox: [],
  };
}

function parseState(raw: string): WatchState | null {
  try {
    const value = JSON.parse(raw) as WatchState;
    return value?.version === 1 ? { ...emptyWatchState(), ...value } : null;
  } catch {
    return null;
  }
}

/** The states of these assignments, in one statement. An assignment that has not looked yet is absent. */
export function readWatchStates(db: ControlPlaneSqliteDatabase, assignmentIds: readonly ScoutId[]): Map<ScoutId, WatchState> {
  if (!assignmentIds.length) return new Map();
  const rows = db.query(
    `SELECT assignment_id, state_json FROM watch_states
     WHERE assignment_id IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify(assignmentIds)) as Array<{ assignment_id: string; state_json: string }>;
  return new Map(rows.flatMap((row) => {
    const state = parseState(row.state_json);
    return state ? [[row.assignment_id, state] as const] : [];
  }));
}

export function readWatchState(db: ControlPlaneSqliteDatabase, assignmentId: ScoutId): WatchState {
  return readWatchStates(db, [assignmentId]).get(assignmentId) ?? emptyWatchState();
}

export function writeWatchState(db: ControlPlaneSqliteDatabase, assignmentId: ScoutId, state: WatchState, now: number): void {
  db.query(
    `INSERT INTO watch_states (assignment_id, state_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(assignment_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
  ).run(assignmentId, JSON.stringify(state), now);
}

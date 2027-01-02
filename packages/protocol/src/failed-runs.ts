import type { DeadFlightCause } from "./flight-outcome.js";
import type { FlightRecord } from "./invocations.js";

export const FAILED_RUN_CAUSES = ["superseded", "endpoint_lost", "harness_start", "disk_full", "harness_error", "unknown"] as const;
export type FailedRunCause = typeof FAILED_RUN_CAUSES[number];

/**
 * What a dead flight's `deathCause` means for its work card. Every cause is
 * listed, so a new one cannot reach a card as "unknown" by accident.
 */
const FAILED_RUN_CAUSE_BY_DEATH_CAUSE: Record<DeadFlightCause, FailedRunCause | undefined> = {
  session_moved_on: "superseded",
  session_gone: "endpoint_lost",
  agent_retired: "endpoint_lost",
  handoff_unconfirmed: "endpoint_lost",
  owner_unreachable: "endpoint_lost",
  // The session is still there, so nothing was lost: it ended its turn with
  // an empty reply, or went silent past `deadAfter`. Inspect before a retry.
  no_progress: "harness_error",
  // The old reconcile pass did not record why it closed the run.
  legacy_reconciled: undefined,
};

export function failedRunCauseFromDeathCause(deathCause: unknown): FailedRunCause | undefined {
  return typeof deathCause === "string" && Object.hasOwn(FAILED_RUN_CAUSE_BY_DEATH_CAUSE, deathCause)
    ? FAILED_RUN_CAUSE_BY_DEATH_CAUSE[deathCause as DeadFlightCause]
    : undefined;
}

/**
 * The cause the run reported, else the one its supervisor's `deathCause`
 * implies. Dead flights recorded before `declareDead` wrote `failureCause`
 * carry only the latter.
 */
export function failedRunCause(flight: Pick<FlightRecord, "metadata">): FailedRunCause {
  const cause = flight.metadata?.failureCause ?? failedRunCauseFromDeathCause(flight.metadata?.deathCause);
  return FAILED_RUN_CAUSES.includes(cause as FailedRunCause) ? cause as FailedRunCause : "unknown";
}

/**
 * A hint for the card: causes where a plain retry is likely to help. It never
 * gates an explicit retry; retry is a deliberate fresh ask, never automatic.
 */
export function failedRunRetryable(cause: FailedRunCause): boolean {
  return cause === "endpoint_lost" || cause === "harness_start";
}

export const FAILED_RUN_ACTIONS: Record<FailedRunCause, string> = {
  superseded: "Inspect the newest run; mark done or drop if it belongs to different work.",
  endpoint_lost: "Restore the target's availability, then retry in a fresh session.",
  harness_start: "Check the harness, project directory and login, then retry in a fresh session.",
  disk_full: "Free disk space first. Inspect the failed run, then retry, create a new ask or drop this work.",
  harness_error: "Inspect the harness error and permissions. Retry, create a corrected ask, mark done or drop.",
  unknown: "Inspect the failed run, then retry, create a new ask, mark done or drop this work.",
};

export interface WorkRetryRequest {
  workId: string;
  /**
   * Optional; defaults to the next attempt (or the pending one after an
   * uncertain receipt). An explicit value must be that number, or an earlier
   * accepted attempt to recover its receipt.
   */
  attempt?: number;
}

export interface WorkRetryResponse {
  workId: string;
  attempt: number;
  requestId: string;
  invocationId: string;
  flightId: string;
}

import type { FlightRecord, InvocationRequest } from "@openscout/protocol";

import { scoutAdapter } from "./adapters/scout.js";
import type { LifecycleEvent } from "./types.js";

/**
 * Sessions Scout launched. The broker sees their turns end when the flight
 * completes, and the harness hook reports the same turn. The flight's
 * `turnEnd` is the one kept: it carries the task. A harness `turnEnd` for a
 * session with a running flight, or one that completed within
 * {@link SCOUT_TURN_WINDOW_MS}, is dropped and counted.
 */
export const SCOUT_TURN_WINDOW_MS = 10_000;
const MAX_SESSIONS = 1_000;
const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/** How long a finished flight's ownership is kept for replayed events: the spool's age limit. */
const HISTORY_MS = 24 * 60 * 60 * 1000;
const MAX_FLIGHTS_PER_SESSION = 16;

/**
 * When a session's harness `turnEnd` is a flight's: from the flight's recorded
 * start until the window after its recorded end; `until` is Infinity while it
 * runs. Each flight keeps its own interval, so a replayed turn is matched to
 * the flight it happened under: a turn the operator ran before a flight, or
 * between two, is not Scout's. The window stands in only for a missing time.
 */
type Ownership = { since: number; until: number };
const owned = new Map<string, Map<string, Ownership>>();
let dropped = 0;

export type ScoutFlightInput = {
  previous: Pick<FlightRecord, "state"> | undefined | null;
  flight: Pick<FlightRecord, "id" | "state" | "output" | "summary" | "sessionId" | "metadata"> & Partial<Pick<FlightRecord, "startedAt" | "completedAt">>;
  invocation?: Pick<InvocationRequest, "id"> | null;
  nodeId: string;
  now?: number;
};

function sessionOf(flight: ScoutFlightInput["flight"]): string | null {
  if (typeof flight.sessionId === "string" && flight.sessionId) return flight.sessionId;
  const ack = flight.metadata?.dispatchAck;
  const id = ack && typeof ack === "object" ? (ack as { sessionId?: unknown }).sessionId : undefined;
  return typeof id === "string" && id ? id : null;
}

function prune(now: number): void {
  for (const [session, flights] of owned) {
    for (const [id, { until }] of flights) if (until < now - HISTORY_MS) flights.delete(id);
    while (flights.size > MAX_FLIGHTS_PER_SESSION) flights.delete(flights.keys().next().value as string);
    if (flights.size === 0) owned.delete(session);
  }
  while (owned.size > MAX_SESSIONS) owned.delete(owned.keys().next().value as string);
}

/**
 * Notes a recorded flight. Returns the raw input for the scout adapter's
 * `turnEnd` when the flight has just completed, else null. Never throws.
 */
export function noteScoutFlight(input: ScoutFlightInput): Record<string, unknown> | null {
  try {
    const session = sessionOf(input.flight);
    if (!session) return null;
    const now = input.now ?? Date.now();
    const terminal = TERMINAL.has(input.flight.state);
    const flights = owned.get(session) ?? new Map<string, Ownership>();
    const known = flights.get(input.flight.id);
    const since = input.flight.startedAt ?? known?.since ?? now - SCOUT_TURN_WINDOW_MS;
    const until = terminal ? (input.flight.completedAt ?? now) + SCOUT_TURN_WINDOW_MS : Number.POSITIVE_INFINITY;
    flights.delete(input.flight.id);
    flights.set(input.flight.id, { since, until });
    owned.delete(session);
    owned.set(session, flights);
    prune(now);
    if (input.flight.state !== "completed" || input.previous?.state === "completed") return null;
    return {
      session_id: session,
      last_assistant_message: input.flight.output ?? input.flight.summary ?? "",
      flight_id: input.flight.id,
      ...(input.invocation?.id ? { task_id: input.invocation.id } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * True when this event is a harness's copy of a turn Scout already reports:
 * its time `at` (now for a live event, when it happened for a replayed one)
 * falls inside the session's ownership.
 */
export function isScoutOwnedTurn(event: Pick<LifecycleEvent, "harness" | "point" | "sessionId">, at = Date.now()): boolean {
  if (event.harness === "scout" || event.point !== "turnEnd") return false;
  const flights = owned.get(event.sessionId);
  if (!flights) return false;
  for (const { since, until } of flights.values()) {
    if (since <= at && at <= until) { dropped++; return true; }
  }
  return false;
}

export function scoutTurnDrops(): number { return dropped; }

/** Feeds a recorded flight through the scout adapter. Not awaited by the broker. */
export async function recordScoutFlight(
  input: ScoutFlightInput,
  dispatch: (event: { adapter: ReturnType<typeof scoutAdapter>; point: "turnEnd"; input: unknown; nodeId: string }) => Promise<void>,
): Promise<void> {
  const raw = noteScoutFlight(input);
  if (!raw) return;
  await dispatch({ adapter: scoutAdapter(input.nodeId), point: "turnEnd", input: raw, nodeId: input.nodeId });
}

/** Tests only. */
export function resetScoutFlights(): void { owned.clear(); dropped = 0; }

import { deadFlightCause, flightLastEvidenceAt, flightLiveness, flightOutcome } from "./flight-outcome.js";
import { projectFlightRecord, type FlightRecord } from "./invocations.js";

/** Aggregate the retained inventory locally. Never return prompt, result or error text. */
export function flightFriction(flights: Iterable<FlightRecord>, hours: number, now: number) {
  const since = now - hours * 3_600_000;
  const outcomes = { completed: 0, failed: 0, dead: 0, cancelled: 0 };
  const reasons = new Map<string, number>();
  const oldest: { id: string; target: string; reason: string; silentMs: number | null }[] = [];
  let active = 0;
  let undated = 0;
  let blocked = 0;
  for (const flight of flights) {
    const outcome = flightOutcome(flight);
    if (outcome) {
      if (!flight.completedAt) { undated++; continue; }
      if (flight.completedAt < since || flight.completedAt > now) continue;
      outcomes[outcome]++;
      const cause = deadFlightCause(flight);
      if (cause) reasons.set(cause, (reasons.get(cause) ?? 0) + 1);
      continue;
    }
    active++;
    const lastEvidenceAt = flightLastEvidenceAt(flight);
    const waiting = flight.state === "waiting";
    if (!waiting && (!lastEvidenceAt || flightLiveness({ lastEvidenceAt, now }) !== "stalled")) continue;
    const reason = waiting ? projectFlightRecord(flight).waitingOn?.kind ?? "waiting" : "stalled";
    blocked++;
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    oldest.push({ id: flight.id, target: flight.targetAgentId, reason,
      silentMs: lastEvidenceAt ? Math.max(0, now - lastEvidenceAt) : null });
    oldest.sort((a, b) => (b.silentMs ?? -1) - (a.silentMs ?? -1) || a.id.localeCompare(b.id));
    if (oldest.length > 10) oldest.pop();
  }
  return { schema: "scout.flight-friction/v1", since, now, outcomes, undated, active, blocked,
    reasons: Object.fromEntries([...reasons].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))), oldest };
}

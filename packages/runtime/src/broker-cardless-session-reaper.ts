import { flightFinishedAt, type AgentEndpoint, type FlightRecord } from "@openscout/protocol";

import { isTerminalFlightState } from "./broker-local-invocation-helpers.js";
import { isCardlessSessionEndpoint } from "./broker-cardless-session.js";
import type { RuntimeRegistrySnapshot } from "./registry.js";

export const DEFAULT_CARDLESS_SESSION_IDLE_TTL_MS = 15 * 60_000;

/** Relay flights can address either the bare id or its qualified instance id. */
export function matchesReaperAgentId(candidate: string | undefined, agentId: string): boolean {
  return Boolean(candidate && (candidate === agentId
    || candidate.startsWith(`${agentId}.`) || agentId.startsWith(`${candidate}.`)));
}

export function activeFlightForAgent(flight: FlightRecord, agentId: string): boolean {
  return matchesReaperAgentId(flight.targetAgentId, agentId) && !isTerminalFlightState(flight.state);
}

/**
 * The agent asked something and the answer is still due: an ask to the operator
 * or to another agent, or an open question record.
 */
export function agentAwaitsAnswer(snapshot: RuntimeRegistrySnapshot, agentId: string): boolean {
  return Object.values(snapshot.flights).some((flight) =>
    matchesReaperAgentId(flight.requesterId, agentId) && !isTerminalFlightState(flight.state))
    || Object.values(snapshot.collaborationRecords).some((record) =>
      record.kind === "question" && record.state === "open" && matchesReaperAgentId(record.createdById, agentId));
}

export function endpointActivity(endpoint: AgentEndpoint): number {
  return Math.max(0, ...["startedAt", "lastStartedAt", "lastResumedAt", "lastCompletedAt", "lastFailedAt"].map((key) => {
    const value = Number(endpoint.metadata?.[key]);
    if (!Number.isFinite(value) || value <= 0) return 0;
    return value >= 1e9 && value < 1e10 ? value * 1_000 : value;
  }));
}

export function lastAgentFlightActivity(snapshot: RuntimeRegistrySnapshot, agentId: string): number {
  let latest = 0;
  for (const flight of Object.values(snapshot.flights)) {
    if (matchesReaperAgentId(flight.targetAgentId, agentId)) {
      // The time the supervisor gave up on a dead flight is not agent activity.
      latest = Math.max(latest, flightFinishedAt(flight) ?? flight.startedAt ?? 0);
    }
  }
  return latest;
}

export function lastSessionActivity(snapshot: RuntimeRegistrySnapshot, endpoint: AgentEndpoint): number {
  return Math.max(endpointActivity(endpoint), lastAgentFlightActivity(snapshot, endpoint.agentId));
}

export function isOneOffReaperEndpoint(endpoint: AgentEndpoint): boolean {
  return isCardlessSessionEndpoint(endpoint) || endpoint.metadata?.isolatedExecution === true;
}

/** A managed Claude pane can be recreated around the same provider session. */
export function canResumeOneOffTmuxWorker(endpoint: AgentEndpoint): boolean {
  return isOneOffReaperEndpoint(endpoint) && endpoint.transport === "tmux" && endpoint.harness === "claude"
    && endpoint.metadata?.placement === "background" && endpoint.metadata.pendingExternalSession !== true
    && typeof endpoint.metadata.externalSessionAdoptedAt !== "number"
    && [endpoint.metadata.nativeSessionId, endpoint.metadata.externalSessionId]
      .some((id) => typeof id === "string" && Boolean(id.trim()));
}

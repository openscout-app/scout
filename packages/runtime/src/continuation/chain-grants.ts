/**
 * Chain grants: the operator approves, ahead of time, the permission requests
 * of one orchestrator and of every agent it asks, directly or through other
 * agents. The operator answers for each approval made under the grant: it is
 * recorded with the grant, the operator who made it, and the chain it came
 * through.
 *
 * A chain grant raises the level a request is judged at. It never lifts a
 * deny rule, an ask rule or an escalation signal, and it never writes a
 * project or user "always allow" rule. It is read from the policy file at
 * every request, so a revoke applies at the chain's next request.
 */

import { CONTINUATION_LEVELS, type ContinuationLevel } from "./policy.js";

export type ChainGrant = {
  id: string;
  /** The orchestrator. Its own requests and those of every agent it asks are covered. */
  agentId: string;
  /** The level requests in the chain are judged at. Never `ask`. */
  level: Exclude<ContinuationLevel, "ask">;
  /** The operator who made the grant, and answers for what it approves. */
  grantedBy: string;
  grantedAt: number;
  /** The orchestrator's session when the grant was made. The grant ends with it. */
  sessionId?: string;
  /** When the grant ends on its own, if it does. */
  expiresAt?: number;
};

/** The grant that covers one request, and the chain from the orchestrator to the agent that asked. */
export type ChainGrantMatch = {
  grant: ChainGrant;
  /** Agent ids from the orchestrator to the agent that asked, both included. */
  path: string[];
};

export const CHAIN_GRANT_LEVELS = CONTINUATION_LEVELS.filter((level): level is ChainGrant["level"] => level !== "ask");
export const DEFAULT_CHAIN_GRANT_LEVEL: ChainGrant["level"] = "workspace";
/** How many requesters up the chain walk looks. Deeper chains are not covered. */
export const CHAIN_GRANT_MAX_DEPTH = 8;

export function isChainGrantLevel(value: unknown): value is ChainGrant["level"] {
  return typeof value === "string" && (CHAIN_GRANT_LEVELS as readonly string[]).includes(value);
}

export function parseChainGrants(raw: unknown): ChainGrant[] {
  if (!Array.isArray(raw)) return [];
  const grants: ChainGrant[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const value = entry as Record<string, unknown>;
    const id = typeof value.id === "string" ? value.id.trim() : "";
    const agentId = typeof value.agentId === "string" ? value.agentId.trim() : "";
    const grantedBy = typeof value.grantedBy === "string" ? value.grantedBy.trim() : "";
    const grantedAt = typeof value.grantedAt === "number" && Number.isFinite(value.grantedAt) ? value.grantedAt : NaN;
    if (!id || !agentId || !grantedBy || !Number.isFinite(grantedAt) || !isChainGrantLevel(value.level)) continue;
    const sessionId = typeof value.sessionId === "string" && value.sessionId.trim() ? value.sessionId.trim() : undefined;
    const expiresAt = typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) ? value.expiresAt : undefined;
    grants.push({
      id, agentId, level: value.level, grantedBy, grantedAt,
      ...(sessionId ? { sessionId } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
  }
  return grants;
}

/** The runtime state the chain walk reads. Only live data: nothing is cached between requests. */
export type ChainView = {
  /** Flights, to find who asked each agent. Ended flights do not link a chain. */
  flights: Iterable<{ requesterId: string; targetAgentId: string; state: string }>;
  /** Endpoints, to tell whether a grant's session still runs. */
  endpoints: Iterable<{ agentId: string; sessionId?: string; state?: string; metadata?: Record<string, unknown> }>;
};

const ENDED_FLIGHT_STATES = new Set(["completed", "failed", "cancelled"]);

function endpointCarriesSession(endpoint: { sessionId?: string; metadata?: Record<string, unknown> }, sessionId: string): boolean {
  return endpoint.sessionId === sessionId
    || endpoint.metadata?.nativeSessionId === sessionId
    || endpoint.metadata?.externalSessionId === sessionId;
}

/** Why a grant no longer applies, or null while it does. */
export function chainGrantEndedReason(grant: ChainGrant, view: Pick<ChainView, "endpoints">, now: number): string | null {
  if (grant.expiresAt !== undefined && now >= grant.expiresAt) return "expired";
  const { sessionId } = grant;
  if (sessionId) {
    const live = [...view.endpoints].some((endpoint) => endpoint.agentId === grant.agentId
      && endpoint.state !== "offline" && endpointCarriesSession(endpoint, sessionId));
    if (!live) return "the orchestrator's session ended";
  }
  return null;
}

/**
 * The grant that covers a request from `agentId`, if any: the agent itself is
 * a granted orchestrator, or an active flight links it, through at most
 * {@link CHAIN_GRANT_MAX_DEPTH} requesters, to one. The shortest chain wins.
 */
export function findChainGrant(grants: readonly ChainGrant[], view: ChainView, agentId: string, now: number): ChainGrantMatch | null {
  if (!agentId || grants.length === 0) return null;
  const active = new Map<string, ChainGrant>();
  for (const grant of grants) {
    if (!active.has(grant.agentId) && chainGrantEndedReason(grant, view, now) === null) active.set(grant.agentId, grant);
  }
  if (active.size === 0) return null;
  const requesters = new Map<string, Set<string>>();
  for (const flight of view.flights) {
    if (ENDED_FLIGHT_STATES.has(flight.state) || flight.requesterId === flight.targetAgentId) continue;
    let set = requesters.get(flight.targetAgentId);
    if (!set) requesters.set(flight.targetAgentId, set = new Set());
    set.add(flight.requesterId);
  }
  // Breadth first from the agent that asked; `path` runs asker -> ... -> candidate.
  let frontier: string[][] = [[agentId]];
  const seen = new Set([agentId]);
  for (let depth = 0; depth <= CHAIN_GRANT_MAX_DEPTH && frontier.length; depth += 1) {
    const next: string[][] = [];
    for (const path of frontier) {
      const head = path[path.length - 1];
      const grant = active.get(head);
      if (grant) return { grant, path: [...path].reverse() };
      for (const requester of [...(requesters.get(head) ?? [])].sort()) {
        if (seen.has(requester)) continue;
        seen.add(requester);
        next.push([...path, requester]);
      }
    }
    frontier = next;
  }
  return null;
}

/** The agents whose session a session id names. */
export function agentsForSession(view: Pick<ChainView, "endpoints">, sessionId: string): string[] {
  return [...new Set([...view.endpoints].filter((endpoint) => endpointCarriesSession(endpoint, sessionId)).map((endpoint) => endpoint.agentId))];
}

/**
 * The agents that run under a grant right now: the orchestrator, and every
 * agent an active flight links to it. A stop interrupts these.
 */
export function chainMembers(grant: ChainGrant, view: Pick<ChainView, "flights">): string[] {
  const asked = new Map<string, Set<string>>();
  for (const flight of view.flights) {
    if (ENDED_FLIGHT_STATES.has(flight.state) || flight.requesterId === flight.targetAgentId) continue;
    let set = asked.get(flight.requesterId);
    if (!set) asked.set(flight.requesterId, set = new Set());
    set.add(flight.targetAgentId);
  }
  const members = [grant.agentId];
  const seen = new Set(members);
  for (let index = 0; index < members.length; index += 1) {
    for (const target of asked.get(members[index]) ?? []) {
      if (!seen.has(target)) { seen.add(target); members.push(target); }
    }
  }
  return members;
}

import { workClaimOf, workClaimStatus, type AgentEndpoint, type ScoutDeliverRequest } from "@openscout/protocol";
import { isCardlessSessionEndpoint, isFlatDispatchEndpoint } from "./broker-cardless-session.js";
import { endpointsForSession, isInactiveLocalAgent } from "./broker-endpoint-selection.js";
import { actorDirectory, agentDirectory } from "./registry.js";
import { runtimeSessionReachability } from "./runtime-session-address.js";
import { runtimeSessionHandleForEndpoint } from "./runtime-session-handle.js";
import { resolveBrokerRouteTarget, type RuntimeSnapshot } from "./scout-dispatcher.js";

export function liveHandoffSession(snapshot: RuntimeSnapshot, endpoint: AgentEndpoint, nodeId: string) {
  return endpoint.nodeId === nodeId && isCardlessSessionEndpoint(endpoint) && !isFlatDispatchEndpoint(endpoint)
    && !agentDirectory(snapshot.agents)[endpoint.agentId] && actorDirectory(snapshot.actors)[endpoint.agentId]?.kind === "session"
    && runtimeSessionReachability(snapshot, endpoint) === "live";
}

/** Sender defaults for local work calls. A mailbox, pane or alias alone
 * never identifies a caller. The normal writer still checks the claim. */
export function workSessionActors(
  snapshot: RuntimeSnapshot, nodeId: string, harness: string, sessionId: string,
  lease?: { workId: string; leaseGeneration: number },
): Set<string> {
  const matches = new Set<string>();
  for (const endpoint of endpointsForSession(snapshot, sessionId)) {
    const { agentId, metadata } = endpoint;
    if (endpoint.harness === harness && agentId !== "operator" && liveHandoffSession(snapshot, endpoint, nodeId)
      && [metadata?.externalSessionId, metadata?.threadId, metadata?.nativeSessionId].includes(sessionId)) {
      matches.add(agentId);
    }
  }
  // A standalone chat can publish from another directory. Only reuse the
  // sender for the exact lease this native session already holds.
  if (lease && !matches.size) {
    const record = snapshot.collaborationRecords?.[lease.workId];
    const claim = workClaimOf(record);
    if (record?.kind === "work_item" && claim?.sessionAddress === sessionId && claim.leaseGeneration === lease.leaseGeneration
      && workClaimStatus(claim, Date.now()) === "active" && claim.claimantId !== "operator"
      && actorDirectory(snapshot.actors)[claim.claimantId]?.kind === "agent") {
      matches.add(claim.claimantId);
    }
  }
  return matches;
}

/** Read-only resolution, never the project/session provisioning or wake path.
 * An address is a route, not permission to substitute another actor. */
export function resolveHandoffTarget(
  snapshot: RuntimeSnapshot, nodeId: string, actorId: string, target: ScoutDeliverRequest["target"],
) {
  if (target?.kind !== "agent_id" && target?.kind !== "session_id") return null;
  const route = resolveBrokerRouteTarget(snapshot, { target }, {
    preferLocalNodeId: nodeId, helpers: { isStale: isInactiveLocalAgent },
  });
  if (target.kind === "agent_id") {
    return route.kind === "resolved" && route.agent.id === actorId && route.agent.authorityNodeId === nodeId
      && !isInactiveLocalAgent(route.agent) ? route : null;
  }
  return route.kind === "resolved_session" && route.session.actorId === actorId
    && liveHandoffSession(snapshot, route.session.endpoint, nodeId)
    && runtimeSessionHandleForEndpoint(route.session.endpoint) === target.sessionId ? route : null;
}

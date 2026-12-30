import type { AgentEndpoint, ScoutDeliverRequest } from "@openscout/protocol";
import { isCardlessSessionEndpoint, isFlatDispatchEndpoint } from "./broker-cardless-session.js";
import { isInactiveLocalAgent } from "./broker-endpoint-selection.js";
import { actorDirectory, agentDirectory } from "./registry.js";
import { runtimeSessionReachability } from "./runtime-session-address.js";
import { runtimeSessionHandleForEndpoint } from "./runtime-session-handle.js";
import { resolveBrokerRouteTarget, type RuntimeSnapshot } from "./scout-dispatcher.js";

export function liveHandoffSession(snapshot: RuntimeSnapshot, endpoint: AgentEndpoint, nodeId: string) {
  return endpoint.nodeId === nodeId && isCardlessSessionEndpoint(endpoint) && !isFlatDispatchEndpoint(endpoint)
    && !agentDirectory(snapshot.agents)[endpoint.agentId] && actorDirectory(snapshot.actors)[endpoint.agentId]?.kind === "session"
    && runtimeSessionReachability(snapshot, endpoint) === "live";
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

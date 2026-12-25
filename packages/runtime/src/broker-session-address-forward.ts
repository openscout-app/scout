import {
  AGENT_HARNESSES,
  formatScoutSessionHostAddress,
  isScoutSessionHandle,
  normalizeScoutSessionHost,
  scoutNodeMatchesSessionHost,
  type ActorIdentity,
  type AgentEndpoint,
  type AgentHarness,
  type NodeDefinition,
  type ScoutSessionHandle,
} from "@openscout/protocol";

import type { CardlessSessionRegistry } from "./broker-cardless-session.js";
import { endpointMatchesTargetSession, endpointsForSession } from "./broker-endpoint-selection.js";
import type { MeshPeerFetch } from "./mesh-peer-client.js";
import {
  runtimeSessionReachability,
  sessionHostForNodeId,
  sessionHostNodeIds,
  type RuntimeSessionReachability,
} from "./runtime-session-address.js";
import { resolveBrokerRouteTarget, type DispatcherHelpers, type RuntimeSnapshot } from "./scout-dispatcher.js";

/**
 * Cross-host session-address lookup.
 *
 * A broker that has no projection of `sess.<token>@<host>` asks the host's own
 * broker for that one session over `POST /v1/mesh/sessions/resolve`. The owner
 * answers from its registry and nothing else: it never wakes, starts, forks,
 * or substitutes a session, and it never asks another peer. The caller adopts
 * the single endpoint the owner returned, the same row mesh agent sync would
 * deliver, and delivery then rides normal peer forwarding. No session list
 * crosses hosts.
 */
export const MESH_SESSION_RESOLVE_PATH = "/v1/mesh/sessions/resolve";

/** Bound for one owner lookup. A slow host fails closed instead of stalling the ask. */
export const MESH_SESSION_RESOLVE_TIMEOUT_MS = 5_000;

export type MeshSessionResolveRequest = {
  handle: string;
  host: string;
  harness?: string;
};

export type MeshSessionResolveMissReason =
  | "session_not_found_on_owner"
  | "session_ambiguous_on_owner"
  | "session_host_mismatch";

export type MeshSessionResolveResponse =
  | {
      ok: true;
      address: string;
      reachability: RuntimeSessionReachability;
      endpoint: AgentEndpoint;
      /** Session actor for a cardless session. */
      actor?: ActorIdentity;
      /** Agent card id when the session belongs to a carded agent. */
      agentId?: string;
    }
  | { ok: false; reason: MeshSessionResolveMissReason; detail: string };

const OWNER_MISS_REASONS: ReadonlySet<string> = new Set<MeshSessionResolveMissReason>([
  "session_not_found_on_owner",
  "session_ambiguous_on_owner",
  "session_host_mismatch",
]);

/**
 * Owner side: answer a peer's lookup from this broker's registry. Read-only,
 * and scoped to sessions that run on this node.
 */
export function resolveSessionAddressForPeer(
  snapshot: RuntimeSnapshot,
  localNodeId: string,
  request: MeshSessionResolveRequest,
  helpers: Pick<DispatcherHelpers, "isStale">,
): MeshSessionResolveResponse {
  const handle = request.handle.trim();
  const host = normalizeScoutSessionHost(request.host);
  if (!isScoutSessionHandle(handle) || !host) {
    return { ok: false, reason: "session_not_found_on_owner", detail: `${handle}@${host} is not a session address` };
  }
  const localNode = snapshot.nodes[localNodeId];
  const namesThisNode = localNode
    ? scoutNodeMatchesSessionHost(localNode, host)
    : sessionHostForNodeId(snapshot, localNodeId) === host;
  if (!namesThisNode) {
    return {
      ok: false,
      reason: "session_host_mismatch",
      detail: `${localNodeId} does not answer for host "${host}"`,
    };
  }
  const harness = request.harness && (AGENT_HARNESSES as readonly string[]).includes(request.harness)
    ? request.harness as AgentHarness
    : undefined;
  const address = formatScoutSessionHostAddress({ handle, host });
  const resolution = resolveBrokerRouteTarget(snapshot, {
    target: { kind: "session_id", sessionId: handle, host, ...(harness ? { harness } : {}) },
  }, { preferLocalNodeId: localNodeId, helpers });

  if (resolution.kind === "resolved_session" && resolution.session.nodeId === localNodeId) {
    const actor = snapshot.actors[resolution.session.actorId];
    return {
      ok: true,
      address,
      reachability: runtimeSessionReachability(snapshot, resolution.session.endpoint),
      endpoint: resolution.session.endpoint,
      ...(actor ? { actor } : {}),
    };
  }
  if (resolution.kind === "resolved") {
    const endpoint = endpointsForSession(snapshot, handle)
      .filter((candidate) => candidate.nodeId === localNodeId && candidate.agentId === resolution.agent.id)
      .sort((left, right) => left.id.localeCompare(right.id))[0];
    if (endpoint) {
      return {
        ok: true,
        address,
        reachability: runtimeSessionReachability(snapshot, endpoint),
        endpoint,
        agentId: resolution.agent.id,
      };
    }
  }
  if (resolution.kind === "ambiguous") {
    return {
      ok: false,
      reason: "session_ambiguous_on_owner",
      detail: resolution.detail ?? `${address} names more than one session on ${localNodeId}`,
    };
  }
  return {
    ok: false,
    reason: "session_not_found_on_owner",
    detail: `${address}: ${localNodeId} has no session with that handle`,
  };
}

export type SessionAddressForwardFailureReason =
  | "session_host_offline"
  | "session_host_unreachable"
  | MeshSessionResolveMissReason
  | "session_owner_response_invalid"
  | "session_owner_agent_not_visible";

export type SessionAddressForwardResult =
  /** The owner has the session; its endpoint is now in the local registry. */
  | { kind: "resolved"; nodeId: string; endpoint: AgentEndpoint }
  /** The lookup ran, or could not run, and the address does not resolve. */
  | { kind: "failed"; reason: SessionAddressForwardFailureReason; detail: string }
  /** Forwarding cannot be attempted for this host; the caller keeps `session_host_not_projected`. */
  | { kind: "unavailable"; detail: string };

export type SessionAddressForwardInput = {
  handle: ScoutSessionHandle;
  host: string;
  harness?: AgentHarness;
};

export type SessionAddressForwardDeps = {
  localNodeId: string;
  meshId: string;
  nodes: () => Record<string, NodeDefinition>;
  /** True when this broker holds an enrolled key for the node. */
  isTrustedPeer: (node: NodeDefinition) => boolean;
  /** True when the node advertises a broker this machine can dial. */
  isReachable: (node: NodeDefinition) => boolean;
  /** True when the agent card is visible in the local registry. */
  hasAgent: (agentId: string) => boolean;
  peerFetch: MeshPeerFetch;
  registry: CardlessSessionRegistry;
  timeoutMs?: number;
  log?: (message: string) => void;
};

const FAILURE_RANK: Record<SessionAddressForwardFailureReason, number> = {
  session_not_found_on_owner: 0,
  session_ambiguous_on_owner: 1,
  session_host_mismatch: 2,
  session_owner_agent_not_visible: 3,
  session_owner_response_invalid: 4,
  session_host_unreachable: 5,
  session_host_offline: 6,
};

/**
 * Caller side: ask the node(s) a host label names for one session. A host
 * usually names one node; a legacy `-local` record can add a second, so the
 * loop is bounded by the node records for that host, never by the mesh.
 */
export async function forwardSessionAddressLookup(
  deps: SessionAddressForwardDeps,
  input: SessionAddressForwardInput,
): Promise<SessionAddressForwardResult> {
  const host = normalizeScoutSessionHost(input.host);
  const address = formatScoutSessionHostAddress({ handle: input.handle, host });
  const nodes = deps.nodes();
  const candidates = sessionHostNodeIds({ nodes }, host)
    .filter((id) => id !== deps.localNodeId)
    .map((id) => nodes[id]!)
    .filter((node) => node.meshId === deps.meshId && deps.isTrustedPeer(node));
  if (candidates.length === 0) {
    return {
      kind: "unavailable",
      detail: `${address}: host "${host}" is not a trusted peer on this mesh, so its broker cannot be asked for the session`,
    };
  }

  const timeoutMs = deps.timeoutMs ?? MESH_SESSION_RESOLVE_TIMEOUT_MS;
  let failure: Extract<SessionAddressForwardResult, { kind: "failed" }> | null = null;
  let unsupported: string | null = null;
  const fail = (reason: SessionAddressForwardFailureReason, detail: string) => {
    if (!failure || FAILURE_RANK[reason] < FAILURE_RANK[failure.reason]) {
      failure = { kind: "failed", reason, detail };
    }
  };

  for (const peer of candidates) {
    if (!peer.brokerUrl || !deps.isReachable(peer)) {
      fail("session_host_offline", `${address}: host "${host}" (${peer.id}) is offline or has no reachable broker`);
      continue;
    }
    let response: Response;
    try {
      response = await deps.peerFetch(peer.brokerUrl, MESH_SESSION_RESOLVE_PATH, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          handle: input.handle,
          host,
          ...(input.harness ? { harness: input.harness } : {}),
        } satisfies MeshSessionResolveRequest),
        signal: AbortSignal.timeout(timeoutMs),
        responseTimeoutMs: timeoutMs,
      });
    } catch (error) {
      fail(
        "session_host_unreachable",
        `${address}: could not reach host "${host}" (${peer.id}): ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (response.status === 404) {
      // A peer older than this route. It cannot answer, so nothing is known.
      unsupported = `${address}: host "${host}" (${peer.id}) runs a Scout version without session-address lookup`;
      continue;
    }
    if (!response.ok) {
      fail("session_host_unreachable", `${address}: host "${host}" (${peer.id}) refused the lookup (HTTP ${response.status})`);
      continue;
    }
    const body = await response.json().catch(() => null) as MeshSessionResolveResponse | null;
    if (!body || typeof body !== "object") {
      fail("session_owner_response_invalid", `${address}: host "${host}" (${peer.id}) returned an unreadable answer`);
      continue;
    }
    if (!body.ok) {
      const reason = OWNER_MISS_REASONS.has(body.reason) ? body.reason : "session_not_found_on_owner";
      fail(reason, body.detail || `${address}: host "${host}" (${peer.id}) has no such session`);
      continue;
    }
    const endpoint = body.endpoint;
    // Authority stays with the owner: the endpoint must be its own and must be
    // the session that was asked for.
    if (!endpoint || endpoint.nodeId !== peer.id || !endpointMatchesTargetSession(endpoint, input.handle)) {
      fail(
        "session_owner_response_invalid",
        `${address}: host "${host}" (${peer.id}) answered with a session that is not ${input.handle} on that host`,
      );
      continue;
    }
    if (body.agentId && !deps.hasAgent(body.agentId)) {
      fail(
        "session_owner_agent_not_visible",
        `${address}: the session belongs to agent ${body.agentId} on ${peer.id}, which is not visible on this broker yet`,
      );
      continue;
    }
    if (body.actor && body.actor.id === endpoint.agentId) {
      await deps.registry.upsertActor(body.actor);
    }
    await deps.registry.upsertEndpoint(endpoint);
    deps.log?.(`[openscout-runtime] session address ${address} resolved on ${peer.id}; adopted endpoint ${endpoint.id}`);
    return { kind: "resolved", nodeId: peer.id, endpoint };
  }

  return failure ?? { kind: "unavailable", detail: unsupported ?? `${address}: no broker answers for host "${host}"` };
}

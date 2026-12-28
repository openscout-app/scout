import { selectMessageRecordsAsync } from "./broker-message-records.js";
import { agentDirectory, endpointDirectory, registryValues, type RuntimeRegistrySnapshot } from "./registry.js";
import type { ActivityItem } from "./sqlite-store.js";
import {
  brokerConversationChannel,
  brokerTargetProjectRoot,
  summarizeHomeAgent,
} from "./broker-conversation-helpers.js";
import {
  compareHomeEndpointPreference,
  isInactiveLocalAgent,
  isStaleLocalEndpoint,
} from "./broker-endpoint-selection.js";
import {
  isWorkingFlightState,
  isReconciledStaleFlightActivityItem,
} from "./broker-local-invocation-helpers.js";

export type BrokerHomeAgent = {
  id: string;
  title: string;
  role: string | null;
  summary: string | null;
  projectRoot: string | null;
  /**
   * Node identity, carried so bounded roster consumers can tell a local card
   * from a peer's. The compact projection used to drop it, which made the
   * Network page unable to place any remote agent (#906).
   */
  homeNodeId: string | null;
  authorityNodeId: string | null;
  state: "offline" | "available" | "working";
  reachable: boolean;
  statusLabel: string;
  statusDetail: string | null;
  activeTask: null;
  lastSeenAt: number | null;
};

export type BrokerHomeActivity = {
  id: string;
  kind: "system" | "message";
  actorId: string;
  actorName: string;
  title: string;
  detail: string | null;
  conversationId: string | null;
  channel: string | null;
  timestamp: number;
};

export type BrokerHomePayload = {
  updatedAt: number;
  agents: BrokerHomeAgent[];
  activity: BrokerHomeActivity[];
  activitySource: "sqlite_projection" | "runtime_snapshot";
  activityState: "ready" | "warming" | "degraded" | "disabled";
};

// /api/agents caps its roster at 100. Keep the compact broker home projection
// at the same bound so every list row can receive authoritative flight state;
// truncating this feed used to leave lower-ranked rows stuck on SQLite's stale
// endpoint-derived `working` value.
const BROKER_HOME_AGENT_LIMIT = 100;

type BrokerHomeServiceDeps = {
  runtimeSnapshot: () => RuntimeRegistrySnapshot;
  listActivityItems: (options: { limit: number }) => Promise<ActivityItem[]>;
  projectionStatus?: () => {
    state: BrokerHomePayload["activityState"];
    detail: string | null;
  };
  actorDisplayName: (snapshot: RuntimeRegistrySnapshot, actorId: string) => string;
  operatorActorId: string;
  now?: () => number;
};

export class BrokerHomeService {
  readonly #deps: BrokerHomeServiceDeps;

  constructor(deps: BrokerHomeServiceDeps) {
    this.#deps = deps;
  }

  async read(): Promise<BrokerHomePayload> {
    const snapshot = this.#deps.runtimeSnapshot();
    const projectionStatus = this.#deps.projectionStatus?.() ?? { state: "ready" as const };
    const projectionReady = projectionStatus.state === "ready";
    return {
      updatedAt: this.#now(),
      agents: this.#agents(snapshot),
      activity: projectionReady
        ? this.#activity(snapshot, await this.#deps.listActivityItems({ limit: 96 }))
        : await this.#runtimeActivity(snapshot),
      activitySource: projectionReady ? "sqlite_projection" : "runtime_snapshot",
      activityState: projectionStatus.state,
    };
  }

  #agents(snapshot: RuntimeRegistrySnapshot): BrokerHomeAgent[] {
    const ranked = projectHomeAgents(snapshot, this.#deps.actorDisplayName);
    return withNodeCoverage(ranked, BROKER_HOME_AGENT_LIMIT);
  }

  #activity(
    snapshot: RuntimeRegistrySnapshot,
    items: ActivityItem[],
  ): BrokerHomeActivity[] {
    return items
      .filter((item) => !isReconciledStaleFlightActivityItem(item))
      .filter((item) => Boolean(item.messageId))
      .slice(0, 24)
      .map((item) => {
        const actorId = item.actorId ?? this.#deps.operatorActorId;
        const actorName = this.#deps.actorDisplayName(snapshot, actorId);
        return {
          id: item.messageId ?? item.id,
          kind: item.kind === "status_message" ? "system" : "message",
          actorId,
          actorName,
          title: item.title ?? actorName,
          detail: item.summary ?? item.title ?? null,
          conversationId: item.conversationId ?? null,
          channel: brokerConversationChannel(snapshot, item.conversationId),
          timestamp: item.ts,
        };
      });
  }

  async #runtimeActivity(snapshot: RuntimeRegistrySnapshot): Promise<BrokerHomeActivity[]> {
    return (await selectMessageRecordsAsync(snapshot.messages, 24,
      (left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)))
      .map((message) => {
        const actorName = this.#deps.actorDisplayName(snapshot, message.actorId);
        return {
          id: message.id,
          kind: message.class === "system" || message.class === "status" || message.class === "log"
            ? "system"
            : "message",
          actorId: message.actorId,
          actorName,
          title: actorName,
          detail: message.body || null,
          conversationId: message.conversationId,
          channel: brokerConversationChannel(snapshot, message.conversationId),
          timestamp: message.createdAt,
        };
      });
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }
}

/**
 * Every live agent card this broker knows, ranked working-first.
 *
 * Shared by the local home feed and the compact mesh node-state twin so both
 * report the same lifecycle state for the same agent; the two differ only in
 * how they bound and scope the result.
 */
export function projectHomeAgents(
  snapshot: RuntimeRegistrySnapshot,
  actorDisplayName: (snapshot: RuntimeRegistrySnapshot, actorId: string) => string,
): BrokerHomeAgent[] {
  const workingAgentIds = new Set(
    Object.values(snapshot.flights)
      .filter((flight) => isWorkingFlightState(flight.state))
      .map((flight) => flight.targetAgentId),
  );
  // Enumerating the full registry proxies faults one SQLite record per cold key.
  // Filter on resident routing fields, then batch only the payloads Home uses.
  const active = Object.entries(agentDirectory(snapshot.agents))
    .filter(([, agent]) => !isInactiveLocalAgent(agent));
  const endpointByAgentId = indexHomeEndpoints(snapshot, new Set(active.map(([, agent]) => agent.id)));
  return [...registryValues(snapshot.agents, active.map(([id]) => id))]
    .map((agent) => {
      const endpoint = endpointByAgentId.get(agent.id) ?? null;
      const status = summarizeHomeAgent(endpoint, workingAgentIds.has(agent.id));
      return {
        id: agent.id,
        title: actorDisplayName(snapshot, agent.id),
        role: typeof agent.metadata?.role === "string" ? agent.metadata.role : null,
        summary: typeof agent.metadata?.summary === "string" ? agent.metadata.summary : null,
        projectRoot: brokerTargetProjectRoot(agent, endpoint),
        homeNodeId: agent.homeNodeId ?? null,
        authorityNodeId: agent.authorityNodeId ?? null,
        state: status.state,
        reachable: status.reachable,
        statusLabel: status.statusLabel,
        statusDetail: status.statusDetail,
        activeTask: null,
        lastSeenAt: status.lastSeenAt,
      } satisfies BrokerHomeAgent;
    })
    .sort((left, right) => agentHomeRank(left.state) - agentHomeRank(right.state)
      || left.title.localeCompare(right.title));
}

function indexHomeEndpoints(
  snapshot: RuntimeRegistrySnapshot,
  active: ReadonlySet<string>,
): Map<string, RuntimeRegistrySnapshot["endpoints"][string]> {
  const endpointByAgentId = new Map<
    string,
    RuntimeRegistrySnapshot["endpoints"][string]
  >();
  const ids = Object.entries(endpointDirectory(snapshot.endpoints))
    .filter(([, endpoint]) => active.has(endpoint.agentId))
    .map(([id]) => id);
  for (const endpoint of registryValues(snapshot.endpoints, ids)) {
    if (isStaleLocalEndpoint(snapshot, endpoint)) continue;
    const current = endpointByAgentId.get(endpoint.agentId);
    if (!current || compareHomeEndpointPreference(endpoint, current) < 0) {
      endpointByAgentId.set(endpoint.agentId, endpoint);
    }
  }
  return endpointByAgentId;
}

/**
 * Bound the roster without erasing a whole machine.
 *
 * The compact home feed is capped, and the cap used to be a plain slice: a
 * busy local broker filled every slot and the one card standing for a peer
 * node fell off the end, so consumers could not tell the peer existed (#906).
 * One representative per distinct home node is reserved first — highest-ranked
 * card on that node — and the remaining slots keep the original ranking.
 */
export function withNodeCoverage(
  ranked: readonly BrokerHomeAgent[],
  limit: number,
): BrokerHomeAgent[] {
  if (ranked.length <= limit) return [...ranked];

  const representatives = new Map<string, BrokerHomeAgent>();
  for (const agent of ranked) {
    const nodeId = agent.homeNodeId;
    if (!nodeId || representatives.has(nodeId)) continue;
    representatives.set(nodeId, agent);
  }

  const kept = new Set<string>();
  const covered: BrokerHomeAgent[] = [];
  for (const agent of representatives.values()) {
    if (covered.length >= limit) break;
    if (kept.has(agent.id)) continue;
    kept.add(agent.id);
    covered.push(agent);
  }
  for (const agent of ranked) {
    if (covered.length >= limit) break;
    if (kept.has(agent.id)) continue;
    kept.add(agent.id);
    covered.push(agent);
  }
  // Restore the caller-visible ranking; reservation decides membership only.
  const order = new Map(ranked.map((agent, index) => [agent.id, index]));
  return covered.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
}

function agentHomeRank(state: BrokerHomeAgent["state"]): number {
  switch (state) {
    case "working":
      return 0;
    case "available":
      return 1;
    case "offline":
    default:
      return 2;
  }
}

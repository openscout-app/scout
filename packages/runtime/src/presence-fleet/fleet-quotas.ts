import type {
  AgentEndpoint,
  FleetHostQuotaSnapshot,
  FleetProviderQuotasResponse,
  NodeDefinition,
} from "@openscout/protocol";
import {
  readProviderQuotas,
  summarizeLocalHarnessReadiness,
  type MeshProviderQuotasPayload,
} from "../broker-provider-quota-read.js";

export interface FleetPeerQuotaFetcher {
  (peer: NodeDefinition, querySuffix: string, timeoutMs: number): Promise<MeshProviderQuotasPayload>;
}

export interface AggregateFleetProviderQuotasInput {
  localNodeId: string;
  localNodeName?: string;
  endpoints: Record<string, AgentEndpoint>;
  peers: NodeDefinition[];
  url: URL;
  fetchPeerQuotas?: FleetPeerQuotaFetcher;
  timeoutMs?: number;
  /** Skip network probing for remote peers whose `lastSeenAt` is older than this (default: 10 minutes), unless `?refresh=1` is set. */
  stalePeerThresholdMs?: number;
  now?: number;
}

const DEFAULT_PEER_TIMEOUT_MS = 1_500;
const DEFAULT_STALE_PEER_THRESHOLD_MS = 10 * 60_000;

/**
 * Aggregates provider quotas and harness readiness across this host and every
 * paired trusted peer. An offline or slow peer degrades to `{ reachability: "offline" }`
 * without failing the overall fleet response.
 */
export async function aggregateFleetProviderQuotas(
  input: AggregateFleetProviderQuotasInput,
): Promise<FleetProviderQuotasResponse> {
  const now = input.now ?? Date.now();
  const timeoutMs = input.timeoutMs ?? DEFAULT_PEER_TIMEOUT_MS;
  const stalePeerThresholdMs = input.stalePeerThresholdMs ?? DEFAULT_STALE_PEER_THRESHOLD_MS;
  const forceProbe = input.url.searchParams.get("refresh") === "1" || input.url.searchParams.get("refresh") === "true";
  const localQuotas = readProviderQuotas(input.endpoints, input.localNodeId, input.url, now);
  const localHarnesses = summarizeLocalHarnessReadiness(input.endpoints, input.localNodeId);

  const localHost: FleetHostQuotaSnapshot = {
    nodeId: input.localNodeId,
    name: input.localNodeName,
    local: true,
    reachability: "online",
    generatedAt: localQuotas.generatedAt,
    quotas: localQuotas,
    harnesses: localHarnesses,
  };

  const query = input.url.searchParams.toString();
  const querySuffix = query ? `?${query}` : "";
  const remotePeers = input.peers.filter((peer) => peer.id !== input.localNodeId);

  const remoteHosts = await Promise.all(
    remotePeers.map(async (peer): Promise<FleetHostQuotaSnapshot> => {
      if (!peer.brokerUrl || !input.fetchPeerQuotas) {
        return {
          nodeId: peer.id,
          name: peer.name,
          local: false,
          reachability: "offline",
          staleAt: peer.lastSeenAt,
          error: peer.brokerUrl ? "peer_fetcher_unavailable" : "peer_missing_broker_url",
          harnesses: [],
        };
      }
      if (
        !forceProbe &&
        typeof peer.lastSeenAt === "number" &&
        Number.isFinite(peer.lastSeenAt) &&
        now - peer.lastSeenAt > stalePeerThresholdMs
      ) {
        return {
          nodeId: peer.id,
          name: peer.name,
          local: false,
          reachability: "offline",
          staleAt: peer.lastSeenAt,
          error: "peer_stale_offline",
          harnesses: [],
        };
      }
      try {
        const remote = await input.fetchPeerQuotas(peer, querySuffix, timeoutMs);
        const { nodeId: _ignoredNodeId, harnesses, ...quotas } = remote;
        return {
          nodeId: peer.id,
          name: peer.name,
          local: false,
          reachability: "online",
          generatedAt: quotas.generatedAt ?? now,
          quotas,
          harnesses: Array.isArray(harnesses) ? harnesses : [],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 200) : "Peer unreachable.";
        return {
          nodeId: peer.id,
          name: peer.name,
          local: false,
          reachability: "offline",
          staleAt: peer.lastSeenAt,
          error: message,
          harnesses: [],
        };
      }
    }),
  );

  remoteHosts.sort((a, b) => (a.name ?? a.nodeId).localeCompare(b.name ?? b.nodeId));

  return {
    schema: "scout.fleet-provider-quotas/v1",
    generatedAt: now,
    localNodeId: input.localNodeId,
    hosts: [localHost, ...remoteHosts],
  };
}

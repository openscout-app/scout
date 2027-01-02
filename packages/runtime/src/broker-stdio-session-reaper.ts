import type { AgentEndpoint } from "@openscout/protocol";

import { activeFlightForAgent, isOneOffReaperEndpoint, lastSessionActivity } from "./broker-cardless-session-reaper.js";
import { matchingEndpoints, registryValues, type RuntimeRegistrySnapshot } from "./registry.js";

export const DEFAULT_MAX_IDLE_WORKERS = 4;

export type IdleWorker = {
  /** Stable process owner key, not an alias for a registration. */
  key: string;
  idleMs: number;
  ttlMs: number;
  sleep: () => Promise<boolean>;
};

export function planIdleWorkerSleeps(workers: IdleWorker[], maxIdleWorkers: number): IdleWorker[] {
  const oldestFirst = [...workers].sort((a, b) => b.idleMs - a.idleMs || a.key.localeCompare(b.key));
  const remaining = oldestFirst.filter((worker) => worker.idleMs < worker.ttlMs).length;
  let excess = Math.max(0, remaining - maxIdleWorkers);
  return oldestFirst.filter((worker) => {
    if (worker.idleMs >= worker.ttlMs) return true;
    if (excess === 0) return false;
    excess--;
    return true;
  });
}

/** The part of stdioReaperEndpoint that an index row can answer. */
function localStdioTransport(endpoint: Pick<AgentEndpoint, "nodeId" | "transport">, nodeId: string): boolean {
  return endpoint.nodeId === nodeId
    && (endpoint.transport === "codex_app_server" || endpoint.transport === "claude_stream_json" || endpoint.transport === "pi_rpc"
      || endpoint.transport.endsWith("_acp"));
}

export function stdioReaperEndpoint(endpoint: AgentEndpoint, nodeId: string): boolean {
  return localStdioTransport(endpoint, nodeId)
    && !endpoint.pane && endpoint.metadata?.placement !== "attached"
    && endpoint.metadata?.placement !== "foreground" && endpoint.metadata?.codexConnection !== "attach";
}

export async function idleStdioWorkers(input: {
  snapshot: () => RuntimeRegistrySnapshot;
  nodeId: string;
  now: number;
  oneOffTtlMs: number;
  relayTtlMs: number;
  // Only adapters with a live, broker-owned, idle process return a handle.
  owner: (endpoint: AgentEndpoint) => Promise<Pick<IdleWorker, "key"> & {
    sleep: (stillCurrent: () => boolean) => Promise<boolean>;
  } | undefined>;
  /** Called right after the process is parked so bound endpoints transition to offline. */
  onSlept?: (endpoints: AgentEndpoint[]) => Promise<void> | void;
}): Promise<IdleWorker[]> {
  const snapshot = input.snapshot();
  const workers = new Map<string, IdleWorker>();
  const aliases = new Map<string, AgentEndpoint[]>();
  // Read every page before the first await, so the loop sees one version of the registry.
  const candidates = [...matchingEndpoints(snapshot.endpoints, (endpoint) => localStdioTransport(endpoint, input.nodeId))];
  for (const endpoint of candidates) {
    if (!stdioReaperEndpoint(endpoint, input.nodeId)) continue;
    const owner = await input.owner(endpoint);
    if (!owner) continue;
    const records = aliases.get(owner.key) ?? [];
    records.push(endpoint);
    aliases.set(owner.key, records);
    const lastActivity = lastSessionActivity(snapshot, endpoint);
    if (lastActivity <= 0) continue;
    const worker: IdleWorker = {
      key: owner.key,
      idleMs: Math.max(0, input.now - lastActivity),
      ttlMs: isOneOffReaperEndpoint(endpoint) ? input.oneOffTtlMs : input.relayTtlMs,
      sleep: async () => {
        const slept = await owner.sleep(() => {
          const current = input.snapshot();
          return records.every((record) => {
            const latest = current.endpoints[record.id];
            return latest && stdioReaperEndpoint(latest, input.nodeId)
              && lastSessionActivity(current, latest) <= lastActivity
              && !Object.values(current.flights).some((flight) => activeFlightForAgent(flight, latest.agentId));
          });
        });
        if (slept && input.onSlept) {
          const currentRecords = [...registryValues(input.snapshot().endpoints, records.map((record) => record.id))];
          if (currentRecords.length > 0) await input.onSlept(currentRecords);
        }
        return slept;
      },
    };
    // Multiple endpoint records may name the same process. Use its latest activity.
    const previous = workers.get(worker.key);
    if (!previous || previous.idleMs > worker.idleMs) workers.set(worker.key, worker);
  }
  const flights = Object.values(input.snapshot().flights);
  return [...workers.values()].filter(({ key }) => !aliases.get(key)?.some((endpoint) =>
    flights.some((flight) => activeFlightForAgent(flight, endpoint.agentId))));
}

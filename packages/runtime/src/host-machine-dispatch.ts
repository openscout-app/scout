/**
 * The machines a dispatch lands on, read as it is made: `scout work --swarm`
 * previews and starts, and `scout ask` receipts.
 *
 * These readings go into the HTTP answer only. They describe one moment, so
 * they are never part of a stored run or delivery, and a machine that cannot
 * be read never delays or fails the dispatch by more than the limits below.
 */
import {
  scoutSessionHostForNode,
  type HostMachineReading,
  type HostMachineState,
  type NodeDefinition,
  type WorkPlanMachine,
  type WorkStartResponse,
} from "@openscout/protocol";
import type { MeshHostResolution } from "./broker-session-wake.js";
import type { MeshPeerFetch } from "./mesh-peer-client.js";

const PLAN_PEER_TIMEOUT_MS = 2_500;
/** An ask already waits on its peer, so its receipt waits only a little longer. */
const ASK_PEER_TIMEOUT_MS = 800;
/** A lead sending several asks in a row reads each peer once. */
const PEER_CACHE_MS = 10_000;

export interface HostMachineDispatchDeps {
  nodeId: string;
  node: (nodeId: string) => NodeDefinition | undefined;
  readLocal: (options?: { waitForWork?: boolean }) => Promise<HostMachineState>;
  peerFetch: MeshPeerFetch;
  resolveHost: (host: string) => MeshHostResolution;
  /** The node an existing agent runs on, by the name a plan uses for it. */
  nodeForAgent: (target: string) => string | undefined;
  now?: () => number;
}

function unavailableReason(resolution: MeshHostResolution): string {
  switch (resolution.kind) {
    case "ambiguous": return "more than one machine has this name";
    case "not_trusted": return "not a trusted machine";
    case "unreachable": return "not reachable";
    default: return "unknown machine";
  }
}

export function createHostMachineDispatch(deps: HostMachineDispatchDeps) {
  const now = deps.now ?? Date.now;
  const peers = new Map<string, { at: number; reading: HostMachineReading }>();

  const readPeer = async (node: NodeDefinition, timeoutMs: number): Promise<HostMachineReading> => {
    const cached = peers.get(node.id);
    if (cached && now() - cached.at < PEER_CACHE_MS) return cached.reading;
    const identity = { host: scoutSessionHostForNode(node), nodeId: node.id, local: false };
    if (!node.brokerUrl) return { ...identity, unavailable: "not reachable" };
    try {
      const response = await deps.peerFetch(node.brokerUrl, "/v1/mesh/node-state", {
        headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return { ...identity, unavailable: `node-state HTTP ${response.status}` };
      const report = await response.json() as { nodeId?: unknown; machine?: HostMachineState };
      if (report.nodeId !== node.id) return { ...identity, unavailable: "another machine answered" };
      const reading: HostMachineReading = report.machine
        ? { ...identity, state: report.machine }
        : { ...identity, unavailable: "that machine runs an older Scout" };
      peers.set(node.id, { at: now(), reading });
      return reading;
    } catch {
      return { ...identity, unavailable: "no answer in time" };
    }
  };

  const readNode = async (nodeId: string, options: { timeoutMs: number; waitForWork: boolean }): Promise<HostMachineReading | null> => {
    const node = deps.node(nodeId);
    if (nodeId !== deps.nodeId) return node ? readPeer(node, options.timeoutMs) : null;
    return {
      host: node ? scoutSessionHostForNode(node) : nodeId,
      nodeId,
      local: true,
      state: await deps.readLocal({ waitForWork: options.waitForWork }),
    };
  };

  return {
    /** Every machine a plan places members on, busiest placement first. */
    async forPlan(plan: Pick<WorkStartResponse, "workers" | "synthesizer">): Promise<WorkPlanMachine[]> {
      const members = new Map<string, number>();
      const unresolved = new Map<string, WorkPlanMachine>();
      for (const worker of [...plan.workers, ...(plan.synthesizer ? [plan.synthesizer] : [])]) {
        let nodeId: string | undefined = deps.nodeId;
        if (worker.host) {
          const resolution = deps.resolveHost(worker.host);
          if (resolution.kind !== "local" && resolution.kind !== "peer") {
            const row = unresolved.get(worker.host)
              ?? { host: worker.host, nodeId: "", local: false, members: 0, unavailable: unavailableReason(resolution) };
            unresolved.set(worker.host, { ...row, members: row.members + 1 });
            continue;
          }
          if (resolution.kind === "peer") nodeId = resolution.node.id;
        } else if (worker.agentTarget) {
          // An agent this runtime cannot place is left out, not counted here.
          nodeId = deps.nodeForAgent(worker.agentTarget);
        }
        if (nodeId) members.set(nodeId, (members.get(nodeId) ?? 0) + 1);
      }
      const read = await Promise.all([...members].map(async ([nodeId, count]) => {
        const reading = await readNode(nodeId, { timeoutMs: PLAN_PEER_TIMEOUT_MS, waitForWork: true }).catch(() => null);
        return reading ? { ...reading, members: count } : null;
      }));
      return [...read.filter((row): row is WorkPlanMachine => row !== null), ...unresolved.values()]
        .sort((a, b) => b.members - a.members || a.host.localeCompare(b.host));
    },

    /** The machine one accepted ask runs on, or null when it cannot be read quickly. */
    async forNode(nodeId: string): Promise<HostMachineReading | null> {
      const reading = await readNode(nodeId, { timeoutMs: ASK_PEER_TIMEOUT_MS, waitForWork: false }).catch(() => null);
      return reading?.state ? reading : null;
    },
  };
}

export type HostMachineDispatch = ReturnType<typeof createHostMachineDispatch>;

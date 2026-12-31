import { redactDiagnosticText } from "@openscout/runtime/diagnostic-report";
import {
  isDormantMeshNode,
  visibleMeshNodes,
  httpMeshUrlsForNode,
  MESH_NODE_STATE_ROSTER_LIMIT,
  MESH_NODE_STATE_SESSION_LIMIT,
  MESH_NODE_STATE_WORK_LIMIT,
  type MeshNodeStateReport,
  type MeshNodeStateWork,
} from "@openscout/runtime/mesh";
import { epochMs, type NodeDefinition } from "@openscout/protocol";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";
import { createMeshPeerFetch, isMeshPeerTrustError, type MeshPeerFetch } from "@openscout/runtime/mesh-peer-client";
import { resolveScoutBrokerUrl } from "../broker/url.ts";
import { resolveScoutMachines } from "./machine-selector.ts";
import { createRelayedPeerFetch, wasReadByRuntime } from "./peer-read.ts";

export const RECENT_TIMEOUT_MS = 3_000;
export const SINGLE_HOST_PROBE_TIMEOUT_MS = 5_000;
export const LOCAL_INVENTORY_TIMEOUT_MS = 5_000;
const STALE_PEER_SKIP_MS = 60 * 60_000;
export const RECENT_SCOPE = "Node-state only: sessions and work must belong to a home agent; sessions without an agent are out of scope. Sessions have no timestamp.";
const NODE_STATE_PATH = "/v1/mesh/node-state";

export type ScoutRecentEntry = {
  kind: "agent" | "session" | "work";
  id: string;
  agentId: string;
  nodeId: string;
  nodeName: string | null;
  projectRoot: string | null;
  harness: string | null;
  sessionId: string | null;
  state: string;
  timestamp: number | null;
  timestampKind: "lastSeenAt" | "startedAt" | "completedAt" | null;
  workId: string | null;
  workTitle: string | null;
  workState: string | null;
};

type Coverage = { returned: number; total: number; truncated: boolean };
export type ScoutRecentMachine = {
  nodeId: string;
  nodeName: string | null;
  local: boolean;
} & ({
  status: "ok";
  observedAt: number;
  coverage: { agents: Coverage; sessions: Coverage; work: Coverage };
  entries: ScoutRecentEntry[];
  noTimestamp: ScoutRecentEntry[];
} | {
  status: "unavailable";
  error: string;
});

export type ScoutRecentReport = {
  since: number | null;
  scope: string;
  machines: ScoutRecentMachine[];
};

function recentTimestamp(value: unknown): number | null {
  const timestamp = epochMs(value);
  return timestamp !== null && Number.isFinite(new Date(timestamp).getTime()) ? timestamp : null;
}

function workTime(work: MeshNodeStateWork | undefined): Pick<ScoutRecentEntry, "timestamp" | "timestampKind"> {
  const completedAt = recentTimestamp(work?.completedAt);
  const startedAt = recentTimestamp(work?.startedAt);
  if (completedAt !== null && (startedAt === null || completedAt >= startedAt)) {
    return { timestamp: completedAt, timestampKind: "completedAt" };
  }
  return { timestamp: startedAt, timestampKind: startedAt === null ? null : "startedAt" };
}

/** Join only this live response, never second-hand snapshot activity. */
export function projectScoutRecentEntries(report: MeshNodeStateReport): ScoutRecentEntry[] {
  // Prefer in-flight work, then the latest reported work time. Old peers need
  // not return these in priority order. Collapse only exact agent-id joins.
  const workByAgent = new Map<string, MeshNodeStateWork>();
  const working = (work: MeshNodeStateWork) => ["queued", "waking", "running", "waiting"].includes(work.state);
  for (const work of [...report.work.items].sort((a, b) =>
    Number(working(b)) - Number(working(a)) || (workTime(b).timestamp ?? 0) - (workTime(a).timestamp ?? 0))) {
    if (!workByAgent.has(work.targetAgentId)) workByAgent.set(work.targetAgentId, work);
  }
  const rosterIds = new Set(report.roster.map((agent) => agent.id));
  const sessionsComplete = !coverage(report.sessions.items.length, report.sessions.total, report.sessions.truncated, MESH_NODE_STATE_SESSION_LIMIT).truncated;
  const base = (agentId: string) => {
    const agent = report.roster.find((item) => item.id === agentId);
    const sessions = report.sessions.items.filter((item) => item.agentId === agentId);
    // A cap may hide additional sessions; never infer uniqueness from that subset.
    const session = sessionsComplete && sessions.length === 1 ? sessions[0] : undefined;
    const work = workByAgent.get(agentId);
    return {
      agentId, nodeId: report.nodeId, nodeName: report.name,
      projectRoot: agent?.projectRoot ?? session?.projectRoot ?? null,
      harness: session?.harness ?? null, sessionId: session?.sessionId ?? null,
      workId: work?.id ?? null, workTitle: work?.summary ?? null, workState: work?.state ?? null,
    };
  };
  return [
    ...report.roster.map((agent): ScoutRecentEntry => {
      const lastSeenAt = recentTimestamp(agent.lastSeenAt);
      const work = workTime(workByAgent.get(agent.id));
      return {
        ...base(agent.id), kind: "agent", id: agent.id, state: agent.state,
        ...(lastSeenAt === null || (work.timestamp !== null && work.timestamp > lastSeenAt)
          ? work
          : { timestamp: lastSeenAt, timestampKind: "lastSeenAt" }),
      };
    }),
    ...report.sessions.items.map((session): ScoutRecentEntry => ({
      ...base(session.agentId), kind: "session", id: session.id, state: session.state,
      projectRoot: session.projectRoot ?? base(session.agentId).projectRoot,
      harness: session.harness, sessionId: session.sessionId,
      // observedAt and the owning agent's lastSeenAt are not session activity.
      timestamp: null, timestampKind: null,
      workId: null, workTitle: null, workState: null,
    })),
    ...report.work.items.filter((work) => !rosterIds.has(work.targetAgentId)).map((work): ScoutRecentEntry => ({
      ...base(work.targetAgentId), kind: "work", id: work.id, state: work.state,
      ...workTime(work), workId: work.id, workTitle: work.summary, workState: work.state,
    })),
  ];
}

function coverage(returned: number, total: number, truncated: boolean, cap: number): Coverage {
  // Older peers report false at exactly the cap. Never present that as complete.
  return { returned, total, truncated: truncated || total > returned || returned >= cap };
}

function requireNodeState(value: unknown, nodeId: string): MeshNodeStateReport {
  const report = value as MeshNodeStateReport | undefined;
  if (report?.kind !== "mesh-node-state" || report.version !== 1
    || !Array.isArray(report.roster) || !Array.isArray(report.sessions?.items)
    || !Array.isArray(report.work?.items) || typeof report.workload?.total !== "number") {
    throw new Error("invalid or unsupported node-state response");
  }
  if (report.nodeId !== nodeId) {
    throw new Error(`node-state identity mismatch: expected ${nodeId}, received ${report.nodeId}`);
  }
  return report;
}

export function isTimeoutError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; current = (current as { cause?: unknown }).cause, depth += 1) {
    const name = (current as { name?: unknown }).name;
    if (name === "TimeoutError") return true;
    if (current instanceof Error && /^no answer in \d/.test(current.message)) return true;
  }
  return false;
}

/** Bound the whole machine read, including card probes, URL retries and JSON. */
export async function withinDeadline<T>(timeoutMs: number, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`no answer in ${timeoutMs / 1_000}s`);
      reject(error);
      controller.abort(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([read(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** What a machine answered, and the address that answered. */
export type ScoutMeshRefusal = { status: number; detail: string | null; url: string };

/** A peer's non-2xx answer, with the reason its gate gave when it was read. */
export class MeshPeerHttpError extends Error {
  override readonly name = "MeshPeerHttpError";
  constructor(message: string, readonly status: number, readonly detail: string | null, readonly url: string) {
    super(message);
  }
}

/**
 * One signed GET to a peer broker, trying each advertised URL in dial order
 * inside the caller's deadline. Trust errors stop the walk: another URL of the
 * same host would fail the same pin. Non-2xx answers carry `label`.
 */
export async function readMeshPeerJson<T>(
  node: NodeDefinition,
  path: string,
  options: {
    peerFetch: MeshPeerFetch;
    signal: AbortSignal;
    timeoutMs: number;
    label: string;
    /** Runs per URL, so an invalid answer moves on to the next route. */
    parse: (value: unknown, response: Response) => T;
    /** Append the peer's `detail` or `error` to a non-2xx message. */
    errorDetail?: boolean;
  },
): Promise<T> {
  const { peerFetch, signal, timeoutMs, label, parse } = options;
  const urls = httpMeshUrlsForNode(node);
  let error: unknown = new Error("no mesh broker URL advertised");
  const deadline = performance.now() + timeoutMs;
  for (const [index, url] of urls.entries()) {
    signal.throwIfAborted();
    // Reserve a fair share of the existing whole-machine deadline for
    // every remaining route, including card verification and body reads.
    const remaining = urls.length - index;
    const candidateMs = Math.max(1, Math.floor((deadline - performance.now()) / remaining));
    try {
      const readCandidate = async (candidateSignal: AbortSignal) => {
        const response = await peerFetch(url, path, {
          signal: candidateSignal,
          headers: { accept: "application/json" },
        });
        if (!response.ok) {
          const detail = options.errorDetail
            ? await response.json().then((body) => (body as { detail?: unknown })?.detail ?? (body as { error?: unknown })?.error).catch(() => null)
            : await response.body?.cancel();
          // Redacted before it is cut, so no part of a token survives the cut.
          const reason = typeof detail === "string" && detail ? redactDiagnosticText(detail).slice(0, 200) : null;
          throw new MeshPeerHttpError(
            `${label} HTTP ${response.status}${response.status === 403 || response.status === 404 ? " (denied or unsupported)" : ""}${reason ? `: ${reason}` : ""}`,
            response.status,
            reason,
            url,
          );
        }
        return parse(await response.json(), response);
      };
      return remaining === 1 ? await readCandidate(signal)
        : await withinDeadline(candidateMs, (candidateSignal) => readCandidate(AbortSignal.any([signal, candidateSignal])));
    } catch (cause) {
      if (isMeshPeerTrustError(cause)) throw cause;
      // A refusal says more than a later address that did not connect.
      if (!(error instanceof MeshPeerHttpError) || cause instanceof MeshPeerHttpError) error = cause;
    }
  }
  throw error;
}

export type ScoutRecentDeps = {
  brokerUrl?: string;
  readLocal?: (path: string, signal: AbortSignal) => Promise<unknown>;
  peerFetch?: MeshPeerFetch;
  timeoutMs?: number;
  inventory?: ScoutMachineInventory;
};

export type ScoutMachineInventory = { localNode: NodeDefinition; knownNodes: Record<string, NodeDefinition> };

export function recentReader(deps: ScoutRecentDeps) {
  const brokerUrl = deps.brokerUrl ?? resolveScoutBrokerUrl();
  return deps.readLocal ?? ((path: string, signal: AbortSignal) => requestScoutBrokerJson(brokerUrl, path, {
    signal, socketPath: resolveBrokerSocketPathForBaseUrl(brokerUrl),
  }));
}

export async function loadScoutMachineInventory(deps: ScoutRecentDeps = {}): Promise<ScoutMachineInventory> {
  if (deps.inventory) return deps.inventory;
  const readLocal = recentReader(deps);
  const inventoryTimeoutMs = deps.timeoutMs ?? LOCAL_INVENTORY_TIMEOUT_MS;
  let localNode: NodeDefinition;
  let knownNodes: Record<string, NodeDefinition>;
  try {
    [localNode, knownNodes] = await withinDeadline(inventoryTimeoutMs, (signal) => Promise.all([
      readLocal("/v1/node", signal) as Promise<NodeDefinition>,
      readLocal("/v1/mesh/nodes", signal) as Promise<Record<string, NodeDefinition>>,
    ]));
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new Error(`Local runtime inventory did not answer in ${inventoryTimeoutMs / 1_000}s; it may be busy or starting.`);
    }
    throw error;
  }
  if (!localNode?.id || !knownNodes || typeof knownNodes !== "object") {
    throw new Error("Local broker returned no machine inventory; check coverage is unknown.");
  }
  return { localNode, knownNodes };
}

export type ScoutMachineNodeState = {
  node: NodeDefinition;
  nodeId: string;
  nodeName: string | null;
  local: boolean;
} & ({
  status: "ok";
  report: MeshNodeStateReport;
  /**
   * The tier the peer says this machine holds there. Set only when the local
   * runtime made the read, so the peer also proved the key this machine trusts.
   */
  grantedTier?: "observe" | "control";
} | { status: "unavailable"; error: string; http?: ScoutMeshRefusal });

export type ScoutMachineNodeStateOptions = {
  all?: boolean;
  machine?: string;
  /** When true with `machine`, skip peer probes unless `machine` uniquely matches one node. */
  requireUnique?: boolean;
  /** When true with `machine`, skip network probes for stale/dormant peers (used by speculative lookups like agent_search). */
  skipStale?: boolean;
  nodeIds?: string[];
  projectRoot?: string;
  agentId?: string;
  /** Called as the read of another machine starts, for work that can run beside it. */
  onPeerRead?: (node: NodeDefinition, nodes: NodeDefinition[]) => void;
};

/**
 * Read node-state from every machine this broker knows (or the selected ones),
 * each under its own deadline. Shared by `scout check`, `scout hosts` and
 * route_context through the mesh overview. This is the owner of their 3s
 * per-host probe; inventory evidence shaping never performs this request.
 * Dormant records stay in the inventory but only an explicit name probes them.
 */
export async function loadMachineNodeStates(
  options: ScoutMachineNodeStateOptions = {},
  deps: ScoutRecentDeps = {},
): Promise<{ localNodeId: string; nodes: NodeDefinition[]; machines: ScoutMachineNodeState[] }> {
  const timeoutMs = deps.timeoutMs ?? (options.machine ? SINGLE_HOST_PROBE_TIMEOUT_MS : RECENT_TIMEOUT_MS);
  const readLocal = recentReader(deps);
  // A state read reports a machine whose key changed as answering, and the ask
  // check beside it says why an ask is blocked. So a refusal is read directly.
  const peerFetch = deps.peerFetch
    ?? createRelayedPeerFetch(readLocal, () => createMeshPeerFetch({ log: () => {} }), { refused: "direct" });
  const { localNode, knownNodes } = await loadScoutMachineInventory(deps);
  const nodes = Object.values({ ...knownNodes, [localNode.id]: localNode });
  // A machine named explicitly is always probed; otherwise dormant hosts and
  // duplicate records of one host are left out of the 3s-per-host fan-out.
  let candidates: NodeDefinition[];
  if (options.machine) {
    try {
      candidates = resolveScoutMachines(nodes, options.machine);
    } catch (error) {
      if (options.requireUnique) {
        return { localNodeId: localNode.id, nodes, machines: [] };
      }
      throw error;
    }
  } else {
    candidates = Object.values(visibleMeshNodes(
      Object.fromEntries(nodes.map((node) => [node.id, node])),
      { localNodeId: localNode.id, all: options.all },
    ));
  }
  const selected = candidates.filter((node) => !options.nodeIds || options.nodeIds.includes(node.id));
  if (options.machine && options.requireUnique && selected.length !== 1) {
    return { localNodeId: localNode.id, nodes, machines: [] };
  }
  const query = new URLSearchParams();
  if (options.projectRoot) query.set("projectRoot", options.projectRoot);
  if (options.agentId) query.set("agentId", options.agentId);
  const path = NODE_STATE_PATH + (query.size ? `?${query}` : "");
  const machines = await Promise.all(selected.map(async (node): Promise<ScoutMachineNodeState> => {
    const identity = { node, nodeId: node.id, nodeName: node.name ?? null, local: node.id === localNode.id };
    const allowStaleSkip = !options.machine || options.skipStale === true;
    if (allowStaleSkip && !identity.local && isDormantMeshNode(node)) {
      const days = Math.floor((Date.now() - (node.lastSeenAt ?? node.registeredAt ?? 0)) / 86_400_000);
      return { ...identity, status: "unavailable", error: `dormant: last seen ${days} days ago; probe it with scout hosts ${node.name ?? node.id}` };
    }
    if (
      allowStaleSkip &&
      !options.all &&
      !identity.local &&
      typeof node.lastSeenAt === "number" &&
      Number.isFinite(node.lastSeenAt) &&
      Date.now() - node.lastSeenAt > STALE_PEER_SKIP_MS
    ) {
      const hours = Math.max(1, Math.floor((Date.now() - node.lastSeenAt) / 3_600_000));
      return { ...identity, status: "unavailable", error: `stale: last seen ${hours}h ago; probe it with scout hosts ${node.name ?? node.id}` };
    }
    if (!identity.local) options.onPeerRead?.(node, nodes);
    try {
      const read = await withinDeadline(timeoutMs, async (signal) => {
        if (identity.local) return { report: requireNodeState(await readLocal(path, signal), node.id) };
        return await readMeshPeerJson(node, path, {
          peerFetch, signal, timeoutMs, label: "node-state", errorDetail: true,
          parse: (value, response) => {
            const report = requireNodeState(value, node.id);
            return { report, ...(report.callerTier && wasReadByRuntime(response) ? { grantedTier: report.callerTier } : {}) };
          },
        });
      });
      return { ...identity, status: "ok", ...read };
    } catch (error) {
      // An inner timeout (card probe, route candidate) is still this machine's
      // deadline. Report one stable message, not whichever timer fired first.
      const reported = isTimeoutError(error) ? new Error(`no answer in ${timeoutMs / 1_000}s`) : error;
      return { ...identity, status: "unavailable", error: (reported instanceof Error ? reported.message : String(reported)).replace(/\s+/g, " ").slice(0, 240),
        ...(reported instanceof MeshPeerHttpError ? { http: { status: reported.status, detail: reported.detail, url: reported.url } } : {}) };
    }
  }));
  return { localNodeId: localNode.id, nodes, machines };
}

export type ScoutRecentOptions = ScoutMachineNodeStateOptions & { since?: number };
export async function loadScoutRecent(
  options: ScoutRecentOptions = {},
  deps: ScoutRecentDeps = {},
): Promise<ScoutRecentReport> {
  const { machines: states } = await loadMachineNodeStates(options, deps);
  const scoped = Boolean(options.projectRoot || options.agentId);
  const machines = states.map((state): ScoutRecentMachine => {
    const identity = { nodeId: state.nodeId, nodeName: state.nodeName, local: state.local };
    if (state.status === "unavailable") return { ...identity, status: "unavailable", error: state.error };
    const report = state.report;
    // Older brokers can ignore query parameters. Never relabel an unrelated
    // row as this topic; projectless orphan work remains outside a scoped read.
    const entries = projectScoutRecentEntries(report).filter((entry) =>
      (!options.projectRoot || entry.projectRoot === options.projectRoot)
      && (!options.agentId || entry.agentId === options.agentId));
    return {
      ...identity, status: "ok", observedAt: report.observedAt,
      coverage: {
        agents: coverage(report.roster.length, report.workload.total, report.workload.truncated, MESH_NODE_STATE_ROSTER_LIMIT),
        sessions: coverage(report.sessions.items.length, report.sessions.total, report.sessions.truncated, MESH_NODE_STATE_SESSION_LIMIT),
        work: coverage(report.work.items.length, report.work.total, report.work.truncated, MESH_NODE_STATE_WORK_LIMIT),
      },
      entries: entries.filter((entry) => entry.timestamp !== null && (options.since === undefined || entry.timestamp >= options.since))
        .sort((a, b) => Number(b.timestamp) - Number(a.timestamp)),
      noTimestamp: entries.filter((entry) => entry.timestamp === null),
    };
  });
  return { since: options.since ?? null, scope: RECENT_SCOPE + (scoped ? " Scoped by exact project/agent; older peers may cap before filtering." : ""), machines };
}

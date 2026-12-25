import {
  flightSessionTrace,
  projectFlightRecord,
  type FlightRecord,
  type FlightState,
  type FlightWaitingOn,
  type InvocationRequest,
} from "@openscout/protocol";
import type { ObservedHarnessTopology } from "@openscout/agent-sessions/protocol/primitives";
import type { HarnessTopologySnapshot } from "./harness-topology/types.js";
import { tailEventMatchesSessionRef } from "./tail/recent-filter.js";
import type { DiscoveredTranscript, DiscoverySnapshot } from "./tail/types.js";

const LIVE_FLIGHT_STATES = new Set<FlightState>(["queued", "waking", "running", "waiting"]);
const DEFAULT_FLIGHT_QUERY_LIMIT = 50;
const MAX_FLIGHT_QUERY_LIMIT = 200;

export type SessionGraphAskEdge = {
  invocationId: string;
  flightId: string | null;
  direction: "inbound" | "outbound";
  requesterId: string;
  requesterNodeId: string;
  targetAgentId: string;
  targetNodeId: string | null;
  targetHarness: string | null;
  targetSessionId: string | null;
  originSessionAddress: string | null;
  originFlightId: string | null;
  traceId: string | null;
  spanId: string | null;
  parentSpanId: string | null;
  conversationId: string | null;
  task: string;
  state: FlightState | "unknown";
  live: boolean;
  waitingOn: FlightWaitingOn | null;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  summary: string | null;
  error: string | null;
};

export type SessionGraphSubagentNode = {
  sessionId: string;
  source: string;
  harness: string;
  title: string | null;
  agentNickname: string | null;
  parentSessionId: string | null;
  status: string | null;
  live: boolean;
  mtimeMs: number;
  project: string;
  cwd: string | null;
  relation: "child" | "parent" | "peer";
  evidence: "transcript_parent" | "harness_topology";
};

export type SessionCausalGraph = {
  schema: "openscout.session-graph/v1";
  generatedAt: number;
  sessionRef: string;
  inbound: SessionGraphAskEdge | null;
  outbound: SessionGraphAskEdge[];
  parent: SessionGraphSubagentNode | null;
  subagents: SessionGraphSubagentNode[];
  peers: SessionGraphSubagentNode[];
  counts: {
    totalRelated: number;
    live: number;
    waiting: number;
    outbound: number;
    subagents: number;
    peers: number;
    hasInbound: boolean;
  };
};

export type SessionGraphReadDeps = {
  knownInvocations: import("./broker-residency.js").InvocationLookup;
  flights: Readonly<Record<string, FlightRecord>>;
  flightForInvocation: (invocationId: string) => FlightRecord | undefined;
  discovery?: DiscoverySnapshot | null;
  topology?: HarnessTopologySnapshot | null;
  now?: () => number;
};

export type FlightOriginFilter = {
  requesterSessionId?: string;
  traceId?: string;
  originFlightId?: string;
  flightId?: string;
  state?: FlightState;
  limit?: number;
};

function trimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function flightCandidateSessions(flight: FlightRecord): string[] {
  const out = new Set<string>();
  const projected = projectFlightRecord(flight);
  if (projected.sessionId) out.add(projected.sessionId);
  for (const entry of flightSessionTrace(projected)) {
    if (entry.sessionId) out.add(entry.sessionId);
  }
  const meta = projected.metadata;
  if (meta) {
    for (const key of ["sessionId", "nativeSessionId", "externalSessionId", "providerSessionId", "threadId"]) {
      const value = trimmed(meta[key]);
      if (value) out.add(value);
    }
  }
  return [...out];
}

function flightMatchesSessionRef(flight: FlightRecord, sessionRef: string): boolean {
  if (flight.id === sessionRef) return true;
  return flightCandidateSessions(flight).some((candidate) => tailEventMatchesSessionRef(candidate, sessionRef));
}

function flightTargetDetails(
  invocation: InvocationRequest | undefined,
  flight: FlightRecord | undefined,
): { targetSessionId: string | null; targetHarness: string | null; targetNodeId: string | null } {
  const projected = flight ? projectFlightRecord(flight) : undefined;
  const traceEntries = projected ? flightSessionTrace(projected) : [];
  const latestTrace = traceEntries.at(-1);
  const meta = projected?.metadata;
  const targetSessionId = latestTrace?.sessionId
    ?? projected?.sessionId
    ?? trimmed(meta?.nativeSessionId)
    ?? trimmed(meta?.externalSessionId)
    ?? trimmed(meta?.providerSessionId)
    ?? trimmed(invocation?.execution?.targetSessionId)
    ?? null;
  const targetHarness = latestTrace?.harness
    ?? trimmed(meta?.harness)
    ?? invocation?.executionResolution?.harness.resolved
    ?? invocation?.execution?.harness
    ?? null;
  const targetNodeId = latestTrace?.nodeId
    ?? trimmed(meta?.targetNodeId)
    ?? invocation?.targetNodeId
    ?? null;
  return { targetSessionId, targetHarness, targetNodeId };
}

function buildAskEdge(
  direction: "inbound" | "outbound",
  invocation: InvocationRequest,
  flight: FlightRecord | undefined,
): SessionGraphAskEdge {
  const projected = flight ? projectFlightRecord(flight) : undefined;
  const { targetSessionId, targetHarness, targetNodeId } = flightTargetDetails(invocation, projected);
  const state: FlightState | "unknown" = projected?.state ?? "unknown";
  return {
    invocationId: invocation.id,
    flightId: projected?.id ?? null,
    direction,
    requesterId: invocation.requesterId,
    requesterNodeId: invocation.requesterNodeId,
    targetAgentId: invocation.targetAgentId,
    targetNodeId,
    targetHarness,
    targetSessionId,
    originSessionAddress: trimmed(invocation.origin?.sessionAddress),
    originFlightId: trimmed(invocation.origin?.runningFlightId),
    traceId: trimmed(invocation.trace?.traceId),
    spanId: trimmed(invocation.trace?.spanId),
    parentSpanId: trimmed(invocation.trace?.parentSpanId),
    conversationId: trimmed(invocation.conversationId),
    task: invocation.task,
    state,
    live: projected ? LIVE_FLIGHT_STATES.has(projected.state) : false,
    waitingOn: projected?.waitingOn ?? null,
    createdAt: invocation.createdAt,
    startedAt: projected?.startedAt ?? null,
    completedAt: projected?.completedAt ?? null,
    summary: trimmed(projected?.summary),
    error: trimmed(projected?.error),
  };
}

function allFlightsByInvocation(
  flights: Readonly<Record<string, FlightRecord>>,
  flightForInvocation: (invocationId: string) => FlightRecord | undefined,
): { byInvocationId: Map<string, FlightRecord>; allFlights: FlightRecord[] } {
  const byInvocationId = new Map<string, FlightRecord>();
  const allFlights = Object.values(flights);
  for (const flight of allFlights) {
    byInvocationId.set(flight.invocationId, flight);
  }
  return {
    byInvocationId,
    allFlights,
  };
}

function invocationMatchesOrigin(
  invocation: InvocationRequest,
  sessionRef: string | null,
  matchingFlightIds: ReadonlySet<string>,
  matchingTraceSpans: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (sessionRef) {
    if (tailEventMatchesSessionRef(invocation.origin?.sessionAddress, sessionRef)) return true;
    if (tailEventMatchesSessionRef(invocation.execution?.lineage?.parentSessionId, sessionRef)) return true;
    if (tailEventMatchesSessionRef(invocation.execution?.lineage?.parentHarnessThreadId, sessionRef)) return true;
    if (tailEventMatchesSessionRef(invocation.execution?.forkFromSessionId, sessionRef)) return true;
    if (tailEventMatchesSessionRef(trimmed(invocation.metadata?.replyToSessionId), sessionRef)) return true;
  }
  const originFlightId = trimmed(invocation.origin?.runningFlightId);
  if (originFlightId && matchingFlightIds.has(originFlightId)) return true;

  const traceId = trimmed(invocation.trace?.traceId);
  const parentSpanId = trimmed(invocation.trace?.parentSpanId);
  if (traceId && parentSpanId) {
    const spans = matchingTraceSpans.get(traceId);
    if (spans?.has(parentSpanId)) return true;
  }
  return false;
}

export function queryFlightsByOrigin(
  deps: Pick<SessionGraphReadDeps, "knownInvocations" | "flights" | "flightForInvocation">,
  filter: FlightOriginFilter,
): { flights: FlightRecord[]; invocations: InvocationRequest[]; totalMatched: number } {
  const requesterSessionId = trimmed(filter.requesterSessionId);
  const traceIdFilter = trimmed(filter.traceId);
  const originFlightIdFilter = trimmed(filter.originFlightId);
  const flightIdFilter = trimmed(filter.flightId);
  const stateFilter = filter.state;
  const limit = Math.max(1, Math.min(MAX_FLIGHT_QUERY_LIMIT, filter.limit ?? DEFAULT_FLIGHT_QUERY_LIMIT));

  const { byInvocationId, allFlights } = allFlightsByInvocation(deps.flights, deps.flightForInvocation);
  const current = (invocation: InvocationRequest) => deps.knownInvocations.pageFlight
    ? deps.knownInvocations.pageFlight(invocation)
    : byInvocationId.get(invocation.id) ?? deps.flightForInvocation(invocation.id);

  const matchingFlightIds = new Set<string>();
  const matchingTraceSpans = new Map<string, Set<string>>();
  if (originFlightIdFilter) matchingFlightIds.add(originFlightIdFilter);

  if (requesterSessionId) {
    for (const flight of allFlights) {
      if (!flightMatchesSessionRef(flight, requesterSessionId)) continue;
      matchingFlightIds.add(flight.id);
      const inv = deps.knownInvocations.get(flight.invocationId);
      const traceId = trimmed(inv?.trace?.traceId);
      const spanId = trimmed(inv?.trace?.spanId);
      if (traceId && spanId) {
        let spans = matchingTraceSpans.get(traceId);
        if (!spans) {
          spans = new Set();
          matchingTraceSpans.set(traceId, spans);
        }
        spans.add(spanId);
      }
    }
  }

  let totalMatched = 0;
  const matchedInvocations: InvocationRequest[] = [];
  const repository = deps.knownInvocations;
  const traces = traceIdFilter ? [traceIdFilter] : matchingTraceSpans.keys();
  const candidates = repository.listForSession?.(requesterSessionId, matchingFlightIds, traces)
    ?? (repository as ReadonlyMap<string, InvocationRequest>).values();
  for (const invocation of candidates) {
    if (traceIdFilter && trimmed(invocation.trace?.traceId) !== traceIdFilter) continue;
    if (originFlightIdFilter && trimmed(invocation.origin?.runningFlightId) !== originFlightIdFilter) continue;
    const flight = current(invocation);
    if (requesterSessionId) {
      // Do not include the session's own inbound flight as an outbound flight.
      if (flight && matchingFlightIds.has(flight.id)) continue;
      if (!invocationMatchesOrigin(invocation, requesterSessionId, matchingFlightIds, matchingTraceSpans)) continue;
    }
    if (flightIdFilter && (!flight || flight.id !== flightIdFilter)) continue;
    if (stateFilter && (!flight || flight.state !== stateFilter)) continue;
    totalMatched++;
    matchedInvocations.push(invocation);
    if (matchedInvocations.length > 2 * limit) {
      matchedInvocations.sort((a, b) => b.createdAt - a.createdAt);
      matchedInvocations.length = limit;
    }
  }

  matchedInvocations.sort((a, b) => b.createdAt - a.createdAt);
  const boundedInvocations = matchedInvocations.slice(0, limit);
  const matchedFlights: FlightRecord[] = [];
  for (const invocation of boundedInvocations) {
    const flight = current(invocation);
    if (flight) matchedFlights.push(projectFlightRecord(flight));
  }

  return {
    flights: matchedFlights,
    invocations: boundedInvocations,
    totalMatched,
  };
}

function transcriptToSubagentNode(
  transcript: DiscoveredTranscript,
  relation: SessionGraphSubagentNode["relation"],
  nowMs: number,
): SessionGraphSubagentNode {
  const sessionId = transcript.sessionId?.trim() || transcript.transcriptPath;
  const lastActiveMs = Math.max(transcript.lastEventAt ?? 0, transcript.mtimeMs);
  const live = transcript.status === "busy"
    || transcript.status === "waiting"
    || (transcript.status == null && nowMs - lastActiveMs <= 2 * 60_000);
  return {
    sessionId,
    source: transcript.source,
    harness: transcript.source,
    title: transcript.title ?? transcript.sessionName ?? null,
    agentNickname: transcript.agentNickname ?? null,
    parentSessionId: transcript.parentSessionId ?? null,
    status: transcript.status ?? (live ? "working" : "idle"),
    live,
    mtimeMs: transcript.mtimeMs,
    project: transcript.project,
    cwd: transcript.cwd ?? null,
    relation,
    evidence: "transcript_parent",
  };
}

function collectTopologyNeighbors(
  topologySnapshot: HarnessTopologySnapshot | null | undefined,
  sessionRef: string,
  seenSessionIds: Set<string>,
): { subagents: SessionGraphSubagentNode[]; peers: SessionGraphSubagentNode[] } {
  const subagents: SessionGraphSubagentNode[] = [];
  const peers: SessionGraphSubagentNode[] = [];
  if (!topologySnapshot) return { subagents, peers };

  for (const obs of topologySnapshot.observations) {
    const topo: ObservedHarnessTopology = obs.topology;
    const agentsById = new Map(topo.agents.map((agent) => [agent.id, agent]));
    const matchingAgents = topo.agents.filter((agent) =>
      tailEventMatchesSessionRef(agent.externalSessionId, sessionRef)
      || tailEventMatchesSessionRef(agent.id, sessionRef),
    );
    if (matchingAgents.length === 0) continue;

    const matchingIds = new Set(matchingAgents.map((agent) => agent.id));
    const matchingGroups = new Set<string>();
    for (const rel of topo.relationships) {
      if ((rel.kind === "member_of" || rel.kind === "leads") && matchingIds.has(rel.fromId)) {
        matchingGroups.add(rel.toId);
      }
    }

    const pushAgent = (
      agentId: string,
      relation: "child" | "peer",
    ) => {
      if (matchingIds.has(agentId)) return;
      const agent = agentsById.get(agentId);
      if (!agent) return;
      const sid = agent.externalSessionId?.trim() || agent.id;
      const key = sid.toLowerCase();
      if (seenSessionIds.has(key)) return;
      seenSessionIds.add(key);
      const live = agent.status === "working" || agent.status === "active";
      const node: SessionGraphSubagentNode = {
        sessionId: sid,
        source: topo.source,
        harness: topo.source.startsWith("claude") ? "claude" : topo.source.startsWith("codex") ? "codex" : topo.source,
        title: agent.name ?? null,
        agentNickname: agent.role ?? agent.name ?? null,
        parentSessionId: relation === "child" ? sessionRef : null,
        status: agent.status ?? null,
        live,
        mtimeMs: obs.changedAt,
        project: "",
        cwd: agent.cwd ?? null,
        relation,
        evidence: "harness_topology",
      };
      if (relation === "child") subagents.push(node);
      else peers.push(node);
    };

    for (const rel of topo.relationships) {
      if (rel.kind === "spawned" && matchingIds.has(rel.fromId)) {
        pushAgent(rel.toId, "child");
      } else if ((rel.kind === "member_of" || rel.kind === "leads") && matchingGroups.has(rel.toId)) {
        pushAgent(rel.fromId, "peer");
      }
    }
  }

  return { subagents, peers };
}

/**
 * Build the unified causal graph for one session: its inbound Scout ask,
 * every outbound Scout ask/flight it initiated, its parent/child same-harness
 * subagents, and observed topology peers.
 */
export function readSessionCausalGraph(
  deps: SessionGraphReadDeps,
  sessionRef: string,
): SessionCausalGraph {
  const nowMs = (deps.now ?? (() => Date.now()))();
  const normalizedRef = sessionRef.trim();
  const { byInvocationId, allFlights } = allFlightsByInvocation(deps.flights, deps.flightForInvocation);
  const current = (invocation: InvocationRequest) => deps.knownInvocations.pageFlight
    ? deps.knownInvocations.pageFlight(invocation)
    : byInvocationId.get(invocation.id) ?? deps.flightForInvocation(invocation.id);

  // 1. Find inbound flight(s) targeting this session.
  const inboundFlights = allFlights
    .filter((flight) => flightMatchesSessionRef(flight, normalizedRef))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));

  let inbound: SessionGraphAskEdge | null = null;
  for (const flight of inboundFlights) {
    const invocation = deps.knownInvocations.get(flight.invocationId);
    if (invocation) {
      inbound = buildAskEdge("inbound", invocation, flight);
      break;
    }
  }

  // 2. Find outbound asks/flights originated by this session.
  const { invocations: outboundInvocations } = queryFlightsByOrigin(deps, {
    requesterSessionId: normalizedRef,
    limit: MAX_FLIGHT_QUERY_LIMIT,
  });
  const outbound = outboundInvocations
    .map((invocation) => {
      const flight = current(invocation);
      return buildAskEdge("outbound", invocation, flight);
    })
    .sort((a, b) => a.createdAt - b.createdAt);

  // 3. Find same-harness subagents & parent from tail discovery.
  const transcripts = deps.discovery?.transcripts ?? [];
  const seenSessionIds = new Set<string>([normalizedRef.toLowerCase()]);
  let parent: SessionGraphSubagentNode | null = null;
  const subagents: SessionGraphSubagentNode[] = [];

  const selfTranscript = transcripts.find((transcript) =>
    tailEventMatchesSessionRef(transcript.sessionId, normalizedRef)
    || tailEventMatchesSessionRef(transcript.transcriptPath, normalizedRef),
  );
  if (selfTranscript?.parentSessionId) {
    const parentTranscript = transcripts.find((candidate) =>
      tailEventMatchesSessionRef(candidate.sessionId, selfTranscript.parentSessionId),
    );
    if (parentTranscript) {
      parent = transcriptToSubagentNode(parentTranscript, "parent", nowMs);
      seenSessionIds.add(parent.sessionId.toLowerCase());
    }
  }

  for (const transcript of transcripts) {
    if (!transcript.parentSessionId) continue;
    if (!tailEventMatchesSessionRef(transcript.parentSessionId, normalizedRef)) continue;
    const sid = (transcript.sessionId?.trim() || transcript.transcriptPath).toLowerCase();
    if (seenSessionIds.has(sid)) continue;
    seenSessionIds.add(sid);
    subagents.push(transcriptToSubagentNode(transcript, "child", nowMs));
  }

  // 4. Merge harness topology children & team peers.
  const topoNeighbors = collectTopologyNeighbors(deps.topology, normalizedRef, seenSessionIds);
  subagents.push(...topoNeighbors.subagents);
  const peers = topoNeighbors.peers;

  subagents.sort((a, b) => b.mtimeMs - a.mtimeMs);
  peers.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let live = 0;
  let waiting = 0;
  for (const edge of outbound) {
    if (edge.live) live += 1;
    if (edge.state === "waiting") waiting += 1;
  }
  for (const node of [...subagents, ...peers]) {
    if (node.live) live += 1;
    if (node.status === "waiting") waiting += 1;
  }

  const totalRelated = (inbound ? 1 : 0) + (parent ? 1 : 0) + outbound.length + subagents.length + peers.length;

  return {
    schema: "openscout.session-graph/v1",
    generatedAt: nowMs,
    sessionRef: normalizedRef,
    inbound,
    outbound,
    parent,
    subagents,
    peers,
    counts: {
      totalRelated,
      live,
      waiting,
      outbound: outbound.length,
      subagents: subagents.length,
      peers: peers.length,
      hasInbound: Boolean(inbound),
    },
  };
}

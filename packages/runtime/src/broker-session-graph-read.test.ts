import { describe, expect, test } from "bun:test";
import type { FlightRecord, InvocationRequest } from "@openscout/protocol";

import {
  queryFlightsByOrigin,
  readSessionCausalGraph,
} from "./broker-session-graph-read.js";
import type { HarnessTopologySnapshot } from "./harness-topology/types.js";
import type { DiscoverySnapshot } from "./tail/types.js";

function makeInvocation(overrides: Partial<InvocationRequest> & { id: string }): InvocationRequest {
  return {
    origin: { source: "unknown" },
    requesterId: "operator",
    requesterNodeId: "node-local",
    targetAgentId: "agent-target",
    action: "execute",
    task: "Do work",
    ensureAwake: true,
    stream: true,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeFlight(overrides: Partial<FlightRecord> & { id: string; invocationId: string }): FlightRecord {
  return {
    requesterId: "operator",
    targetAgentId: "agent-target",
    state: "running",
    startedAt: 1_700_000_001_000,
    ...overrides,
  };
}

describe("session causal graph and origin flight queries", () => {
  test("joins inbound ask, outbound asks by origin/runningFlight/trace/lineage, subagents, and topology peers", () => {
    const parentSession = "parent-sess-001";
    const inboundInv = makeInvocation({
      id: "inv-inbound",
      requesterId: "operator",
      targetAgentId: "opus.main",
      task: "Design OG copy across five agents",
      createdAt: 1_700_000_000_000,
      trace: { traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", spanId: "1111111111111111" },
    });
    const inboundFlight = makeFlight({
      id: "flt-inbound",
      invocationId: "inv-inbound",
      targetAgentId: "opus.main",
      state: "running",
      startedAt: 1_700_000_000_500,
      metadata: {
        sessionTrace: [{
          sessionId: parentSession,
          harness: "claude",
          nodeId: "node-local",
          startedAt: 1_700_000_000_500,
          lastAcknowledgedAt: 1_700_000_000_500,
        }],
      },
    });

    const outboundBySession = makeInvocation({
      id: "inv-out-1",
      requesterId: "opus.main",
      targetAgentId: "fable.copy",
      targetNodeId: "node-archie",
      task: "Draft hero headline options",
      createdAt: 1_700_000_010_000,
      origin: { sessionAddress: `session:claude:${parentSession}`, source: "verified" },
    });
    const outboundFlight1 = makeFlight({
      id: "flt-out-1",
      invocationId: "inv-out-1",
      requesterId: "opus.main",
      targetAgentId: "fable.copy",
      state: "completed",
      startedAt: 1_700_000_010_200,
      completedAt: 1_700_000_045_000,
      summary: "Delivered 3 options",
      metadata: {
        nativeSessionId: "fable-sess-1",
        harness: "codex",
        targetNodeId: "node-archie",
      },
    });

    const outboundByFlight = makeInvocation({
      id: "inv-out-2",
      requesterId: "opus.main",
      targetAgentId: "codex.review",
      task: "Audit layout contrast",
      createdAt: 1_700_000_020_000,
      origin: { runningFlightId: "flt-inbound", source: "verified" },
    });
    const outboundFlight2 = makeFlight({
      id: "flt-out-2",
      invocationId: "inv-out-2",
      requesterId: "opus.main",
      targetAgentId: "codex.review",
      state: "waiting",
      startedAt: 1_700_000_020_500,
      metadata: {
        nativeSessionId: "codex-sess-2",
        harness: "codex",
        waitingOn: { kind: "permission", summary: "Run screenshot capture", since: 1_700_000_030_000 },
      },
    });

    const outboundByTrace = makeInvocation({
      id: "inv-out-3",
      requesterId: "opus.main",
      targetAgentId: "kimi.audit",
      task: "Check mobile viewport",
      createdAt: 1_700_000_025_000,
      trace: {
        traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        spanId: "2222222222222222",
        parentSpanId: "1111111111111111",
      },
    });
    const outboundFlight3 = makeFlight({
      id: "flt-out-3",
      invocationId: "inv-out-3",
      requesterId: "opus.main",
      targetAgentId: "kimi.audit",
      state: "running",
      startedAt: 1_700_000_025_100,
    });

    const unrelated = makeInvocation({
      id: "inv-other",
      requesterId: "someone-else",
      targetAgentId: "other.agent",
      task: "Unrelated task",
      createdAt: 1_700_000_005_000,
      origin: { sessionAddress: "session:claude:other-session", source: "verified" },
    });

    const knownInvocations = new Map<string, InvocationRequest>([
      [inboundInv.id, inboundInv],
      [outboundBySession.id, outboundBySession],
      [outboundByFlight.id, outboundByFlight],
      [outboundByTrace.id, outboundByTrace],
      [unrelated.id, unrelated],
    ]);
    const flights: Record<string, FlightRecord> = {
      [inboundFlight.id]: inboundFlight,
      [outboundFlight1.id]: outboundFlight1,
      [outboundFlight2.id]: outboundFlight2,
      [outboundFlight3.id]: outboundFlight3,
    };

    const discovery: DiscoverySnapshot = {
      generatedAt: 1_700_000_050_000,
      processes: [],
      transcripts: [
        {
          source: "claude",
          sessionId: parentSession,
          transcriptPath: `/tmp/${parentSession}.jsonl`,
          mtimeMs: 1_700_000_049_000,
          size: 1000,
          project: "openscout",
          cwd: "/tmp/openscout",
          harness: "scout-managed",
          status: "busy",
        },
        {
          source: "claude",
          sessionId: "sub-child-1",
          parentSessionId: parentSession,
          agentNickname: "researcher",
          transcriptPath: "/tmp/sub-child-1.jsonl",
          mtimeMs: 1_700_000_048_000,
          size: 500,
          project: "openscout",
          cwd: "/tmp/openscout",
          harness: "unattributed",
          status: "busy",
        },
      ],
      totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: 2 },
    };

    const topology: HarnessTopologySnapshot = {
      generatedAt: 1_700_000_050_000,
      totals: { sources: 1, groups: 1, agents: 2, tasks: 0, relationships: 2 },
      observations: [{
        id: "claude-team:1",
        source: "claude-code-agent-teams",
        observedAt: new Date(1_700_000_050_000).toISOString(),
        changedAt: 1_700_000_050_000,
        fingerprint: "fp1",
        summary: { groups: 1, agents: 2, tasks: 0, relationships: 2 },
        topology: {
          schemaVersion: "openscout.observed-harness-topology.v1",
          source: "claude-code-agent-teams",
          observedAt: new Date(1_700_000_050_000).toISOString(),
          groups: [{ id: "team:alpha", name: "alpha", kind: "team", sourceRefIds: [] }],
          agents: [
            { id: "agent:lead", name: "lead", role: "team-lead", externalSessionId: parentSession, status: "working" },
            { id: "agent:peer-1", name: "stylist", role: "worker", externalSessionId: "peer-sess-9", status: "working" },
          ],
          tasks: [],
          relationships: [
            { id: "rel:1", kind: "leads", fromId: "agent:lead", toId: "team:alpha" },
            { id: "rel:2", kind: "member_of", fromId: "agent:peer-1", toId: "team:alpha" },
          ],
          sourceRefs: [],
          limitations: [],
        },
      }],
    };

    const deps = {
      knownInvocations,
      flights,
      flightForInvocation: (id: string) => Object.values(flights).find((f) => f.invocationId === id),
      discovery,
      topology,
      now: () => 1_700_000_050_000,
    };

    const graph = readSessionCausalGraph(deps, `session:claude:${parentSession}`);
    expect(graph.schema).toBe("openscout.session-graph/v1");
    expect(graph.inbound?.invocationId).toBe("inv-inbound");
    expect(graph.outbound.map((edge) => edge.invocationId)).toEqual(["inv-out-1", "inv-out-2", "inv-out-3"]);
    expect(graph.outbound[0]?.targetNodeId).toBe("node-archie");
    expect(graph.outbound[0]?.targetSessionId).toBe("fable-sess-1");
    expect(graph.outbound[1]?.waitingOn?.kind).toBe("permission");
    expect(graph.subagents).toHaveLength(1);
    expect(graph.subagents[0]?.sessionId).toBe("sub-child-1");
    expect(graph.peers).toHaveLength(1);
    expect(graph.peers[0]?.sessionId).toBe("peer-sess-9");
    expect(graph.counts).toEqual({
      totalRelated: 6,
      live: 4, // flt-out-2 (waiting), flt-out-3 (running), sub-child-1 (busy), peer-sess-9 (working)
      waiting: 1,
      outbound: 3,
      subagents: 1,
      peers: 1,
      hasInbound: true,
    });

    // Verify queryFlightsByOrigin directly matches the 3 outbound flights and excludes inbound/unrelated
    const byRequester = queryFlightsByOrigin(deps, { requesterSessionId: parentSession });
    expect(byRequester.invocations.map((inv) => inv.id)).toEqual(["inv-out-3", "inv-out-2", "inv-out-1"]);
    expect(byRequester.flights.map((flight) => flight.id)).toEqual(["flt-out-3", "flt-out-2", "flt-out-1"]);
    expect(byRequester.totalMatched).toBe(3);

    // Verify bare MCP metadata.replyToSessionId matches queryFlightsByOrigin too
    const bareSessionId = "claude-bare-session-42";
    const bareInv = makeInvocation({
      id: "inv-bare-mcp",
      requesterId: "claude-agent",
      targetAgentId: "codex-agent",
      createdAt: 4_500,
      metadata: { source: "scout-mcp", replyToSessionId: bareSessionId, replyToSessionHarness: "claude" },
    });
    const bareFlight = makeFlight({
      id: "flt-bare-mcp",
      invocationId: "inv-bare-mcp",
      requesterId: "claude-agent",
      targetAgentId: "codex-agent",
      state: "running",
      startedAt: 4_505,
    });
    deps.knownInvocations.set(bareInv.id, bareInv);
    deps.flights[bareFlight.id] = bareFlight;
    const byBareSession = queryFlightsByOrigin(deps, { requesterSessionId: bareSessionId });
    expect(byBareSession.flights.map((flight) => flight.id)).toEqual(["flt-bare-mcp"]);
    expect(byBareSession.totalMatched).toBe(1);

    const byTrace = queryFlightsByOrigin(deps, { traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    expect(byTrace.invocations.map((inv) => inv.id)).toEqual(["inv-out-3", "inv-inbound"]);
  });
});

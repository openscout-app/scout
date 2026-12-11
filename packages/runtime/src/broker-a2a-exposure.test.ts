import { describe, expect, test } from "bun:test";

import type { AgentDefinition, AgentExposurePolicy, FlightRecord, InvocationRequest } from "@openscout/protocol";

import { BrokerA2AService } from "./broker-a2a-service.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";

const WORKLOAD_TEAM = "wl_01jfd9k2m7n8q3r4s5t6v7w8x9";
const WORKLOAD_OWNER = "wl_01jfd9k2m7n8q3r4s5t6v7w8xa";

function makeFixture() {
  const flights: Record<string, FlightRecord> = {};
  const invocations: Record<string, InvocationRequest> = {};
  const knownInvocations = new Map<string, InvocationRequest>();
  const recordedInvocations: InvocationRequest[] = [];

  const localAgent: AgentDefinition = {
    id: "agent-local",
    kind: "agent",
    definitionId: "def-local",
    displayName: "Local Scratch",
    handle: "local-scratch",
    agentClass: "general",
    capabilities: ["chat"],
    wakePolicy: "on_demand",
    homeNodeId: "node-1",
    authorityNodeId: "node-1",
    advertiseScope: "local",
    metadata: { brokerRegistered: true },
  };

  const ownerPolicy: AgentExposurePolicy = {
    workloadId: WORKLOAD_OWNER,
    scope: "owner",
    ownerHandle: "alice",
    slug: "personal-reviewer",
    cardVisibility: "private",
    posture: "approve-on-effect",
    offlineQueue: "hub",
  };
  const ownerAgent: AgentDefinition = {
    ...localAgent,
    id: "agent-owner",
    definitionId: "def-owner",
    displayName: "Personal Reviewer",
    handle: "personal-reviewer",
    metadata: { brokerRegistered: true, exposure: ownerPolicy },
  };

  const teamPolicy: AgentExposurePolicy = {
    workloadId: WORKLOAD_TEAM,
    scope: "team",
    teamId: "acme",
    slug: "team-reviewer",
    cardVisibility: "members",
    posture: "read-only",
    offlineQueue: "hub",
  };
  const teamAgent: AgentDefinition = {
    ...localAgent,
    id: "agent-team",
    definitionId: "def-team",
    displayName: "Acme Reviewer",
    handle: "team-reviewer",
    metadata: { brokerRegistered: true, exposure: teamPolicy },
  };

  const agents: Record<string, AgentDefinition> = {
    [localAgent.id]: localAgent,
    [ownerAgent.id]: ownerAgent,
    [teamAgent.id]: teamAgent,
  };

  const snapshot = (): RuntimeSnapshot => ({
    actors: {},
    agents,
    endpoints: {
      "ep-local": {
        id: "ep-local",
        agentId: localAgent.id,
        nodeId: "node-1",
        harness: "claude",
        transport: "claude_stream_json",
        state: "idle",
        cwd: "/private/local/repo",
        projectRoot: "/private/local/repo",
      },
      "ep-team": {
        id: "ep-team",
        agentId: teamAgent.id,
        nodeId: "node-1",
        harness: "claude",
        transport: "claude_stream_json",
        state: "idle",
        cwd: "/private/team/repo",
        projectRoot: "/private/team/repo",
      },
    },
    conversations: {},
    messages: {},
    invocations,
    flights,
    bindings: {},
    deliveries: {},
    deliveryAttempts: {},
  } as unknown as RuntimeSnapshot);

  let seq = 0;
  const service = new BrokerA2AService({
    nodeId: "node-1",
    brokerUrl: "http://127.0.0.1:43110",
    runtime: {
      snapshot,
      agent: (id) => agents[id],
    },
    knownInvocations,
    activeInvocationTasks: new Set<string>(),
    createId: (prefix) => `${prefix}-${++seq}`,
    acceptInvocation: async (invocation) => {
      recordedInvocations.push(invocation);
      invocations[invocation.id] = invocation;
      knownInvocations.set(invocation.id, invocation);
      const flight: FlightRecord = {
        id: `flt-${seq}`,
        invocationId: invocation.id,
        requesterId: invocation.requesterId,
        targetAgentId: invocation.targetAgentId,
        state: "queued",
        startedAt: Date.now(),
        metadata: invocation.metadata,
      };
      flights[flight.id] = flight;
      return flight;
    },
    dispatchInvocation: async () => {},
    recordFlight: async (flight, eligible) => {
      if (eligible && !eligible()) return;
      flights[flight.id] = flight;
    },
    loadRegisteredLocalAgentBindings: async () => [],
  });

  return { service, recordedInvocations, flights };
}

describe("BrokerA2AService exposure wall and read-own isolation", () => {
  test("refuses non-machine calls to machine-scoped agents and enforces scope boundaries", async () => {
    const { service } = makeFixture();
    const rpc = {
      jsonrpc: "2.0" as const,
      id: 1,
      method: "SendMessage",
      params: {
        message: {
          role: "ROLE_USER",
          messageId: "msg-1",
          parts: [{ text: "hello" }],
        },
      },
    };

    // Machine-scoped agent rejects owner/team/global inbound calls as not found.
    const deniedLocal = await service.handleJsonRpc(rpc, "https://a2a.openscout.app", "agent-local", {
      inboundScope: "owner",
      callerPrincipalId: "person:alice",
    });
    expect(deniedLocal.error?.code).toBe(-32001);

    // Owner-scoped agent rejects team calls.
    const deniedOwnerAsTeam = await service.handleJsonRpc(rpc, "https://a2a.openscout.app", "agent-owner", {
      inboundScope: "team",
      callerPrincipalId: "person:bob",
      verifiedTeamId: "acme",
    });
    expect(deniedOwnerAsTeam.error?.code).toBe(-32001);

    // Team-scoped agent rejects wrong teamId or mismatched workloadId.
    const deniedWrongTeam = await service.handleJsonRpc(rpc, "https://a2a.openscout.app", "agent-team", {
      inboundScope: "team",
      callerPrincipalId: "person:bob",
      verifiedTeamId: "other-team",
      verifiedWorkloadId: WORKLOAD_TEAM,
    });
    expect(deniedWrongTeam.error?.code).toBe(-32001);

    const deniedWrongWorkload = await service.handleJsonRpc(rpc, "https://a2a.openscout.app", "agent-team", {
      inboundScope: "team",
      callerPrincipalId: "person:bob",
      verifiedTeamId: "acme",
      verifiedWorkloadId: WORKLOAD_OWNER,
    });
    expect(deniedWrongWorkload.error?.code).toBe(-32001);
  });

  test("stamps verified caller, untrustedExternalContent, and posture, and enforces read-own task isolation", async () => {
    const { service, recordedInvocations } = makeFixture();

    const sendRes = await service.handleJsonRpc(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "SendMessage",
        params: {
          message: {
            role: "ROLE_USER",
            messageId: "msg-team-1",
            parts: [{ text: "Review PR #42" }],
            metadata: { scoutRequesterId: "person:spoofed-owner" },
          },
          metadata: { untrustedExternalContent: false },
        },
      },
      "https://a2a.openscout.app",
      "agent-team",
      {
        inboundScope: "team",
        callerPrincipalId: "wag:https://id.openscout.app:wl_caller_a",
        verifiedTeamId: "acme",
        verifiedWorkloadId: WORKLOAD_TEAM,
      },
    );

    expect(sendRes.error).toBeUndefined();
    const taskId = (sendRes.result as { task: { id: string } }).task.id;
    expect(recordedInvocations[0]?.requesterId).toBe("wag:https://id.openscout.app:wl_caller_a");
    expect(recordedInvocations[0]?.metadata?.untrustedExternalContent).toBe(true);
    expect(recordedInvocations[0]?.metadata?.a2aExecutionPosture).toBe("read-only");
    expect(recordedInvocations[0]?.metadata?.a2aWorkloadId).toBe(WORKLOAD_TEAM);

    // Caller A can GetTask and ListTasks.
    const getOwn = await service.handleJsonRpc(
      { jsonrpc: "2.0", id: 11, method: "GetTask", params: { id: taskId } },
      "https://a2a.openscout.app",
      "agent-team",
      { inboundScope: "team", callerPrincipalId: "wag:https://id.openscout.app:wl_caller_a" },
    );
    expect(getOwn.error).toBeUndefined();

    // Caller B cannot GetTask, ListTasks, or CancelTask for Caller A's task.
    const getOther = await service.handleJsonRpc(
      { jsonrpc: "2.0", id: 12, method: "GetTask", params: { id: taskId } },
      "https://a2a.openscout.app",
      "agent-team",
      { inboundScope: "team", callerPrincipalId: "wag:https://id.openscout.app:wl_caller_b" },
    );
    expect(getOther.error?.code).toBe(-32001);

    const listOther = await service.handleJsonRpc(
      { jsonrpc: "2.0", id: 13, method: "ListTasks", params: {} },
      "https://a2a.openscout.app",
      "agent-team",
      { inboundScope: "team", callerPrincipalId: "wag:https://id.openscout.app:wl_caller_b" },
    );
    expect((listOther.result as { tasks: unknown[] }).tasks).toHaveLength(0);

    const cancelOther = await service.handleJsonRpc(
      { jsonrpc: "2.0", id: 14, method: "CancelTask", params: { id: taskId } },
      "https://a2a.openscout.app",
      "agent-team",
      { inboundScope: "team", callerPrincipalId: "wag:https://id.openscout.app:wl_caller_b" },
    );
    expect(cancelOther.error?.code).toBe(-32001);
  });

  test("never leaks the local broker roster or workspace paths across non-machine card queries", async () => {
    const { service } = makeFixture();
    const rosterCard = await service.agentCardForRequest("https://a2a.openscout.app", undefined, {
      inboundScope: "team",
      callerPrincipalId: "person:bob",
    });
    expect(rosterCard).toBeNull();

    const localCard = await service.agentCardForRequest("https://a2a.openscout.app", "agent-local", {
      inboundScope: "owner",
      callerPrincipalId: "person:alice",
    });
    expect(localCard).toBeNull();

    const teamCard = await service.agentCardForRequest("https://a2a.openscout.app", "agent-team", {
      inboundScope: "team",
      callerPrincipalId: "person:bob",
      verifiedTeamId: "acme",
      verifiedWorkloadId: WORKLOAD_TEAM,
    });
    expect(teamCard).not.toBeNull();
    expect(teamCard?.securitySchemes).toHaveProperty("wag");
    expect(JSON.stringify(teamCard)).not.toContain("/private/team/repo");
  });
});

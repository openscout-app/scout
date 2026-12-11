import { describe, expect, test } from "bun:test";

import type {
  AgentDefinition,
  AgentExecutionPosture,
  AgentExposurePolicy,
  FlightRecord,
  HostResource,
  InvocationRequest,
  Principal,
} from "@openscout/protocol";

import { BrokerA2AService, type BrokerA2ARemoteCallContext } from "./broker-a2a-service.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";

const WORKLOAD_TEAM = "wl_01jfd9k2m7n8q3r4s5t6v7w8x9";
const WORKLOAD_OWNER = "wl_01jfd9k2m7n8q3r4s5t6v7w8xa";
const CALLER_A = "wag:https://id.openscout.app:wl_caller_a";
const CALLER_B = "wag:https://id.openscout.app:wl_caller_b";

function makeMemberPrincipal(id: string): { principal: Principal; hostResource: HostResource } {
  return {
    principal: { kind: "person", id, hostRole: "member" },
    hostResource: {
      kind: "host",
      id: WORKLOAD_TEAM,
      grants: { [id]: ["discover", "request", "read-own"] },
    },
  };
}

function makeFixture(options: { canEnforcePosture?: (posture: AgentExecutionPosture, agentId: string) => boolean } = {}) {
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
    canEnforcePosture: options.canEnforcePosture ?? (() => true),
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

  return { service, recordedInvocations, flights, agents };
}

function remoteTeamContext(
  callerPrincipalId: string,
  overrides: Partial<BrokerA2ARemoteCallContext> = {},
): BrokerA2ARemoteCallContext {
  const { principal, hostResource } = makeMemberPrincipal(callerPrincipalId);
  return {
    kind: "remote",
    inboundScope: "team",
    callerPrincipalId,
    verifiedWorkloadId: WORKLOAD_TEAM,
    verifiedTeamId: "acme",
    principal,
    hostResource,
    ...overrides,
  };
}

describe("BrokerA2AService exposure wall, can() evaluation, and workload-bound read-own isolation", () => {
  test("fails closed on machine targets, incomplete remote context, missing grants, and wrong workload/team", async () => {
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

    // Machine-scoped agent rejects remote calls.
    const deniedLocal = await service.handleJsonRpc(
      rpc,
      "https://a2a.openscout.app",
      "agent-local",
      remoteTeamContext(CALLER_A, { inboundScope: "owner", verifiedWorkloadId: WORKLOAD_OWNER }),
    );
    expect(deniedLocal.error?.code).toBe(-32001);

    // Owner-scoped agent rejects team calls.
    const deniedOwnerAsTeam = await service.handleJsonRpc(
      rpc,
      "https://a2a.openscout.app",
      "agent-owner",
      remoteTeamContext(CALLER_B, { verifiedWorkloadId: WORKLOAD_OWNER }),
    );
    expect(deniedOwnerAsTeam.error?.code).toBe(-32001);

    // Missing verifiedTeamId on a team call fails closed (H2).
    const deniedMissingTeam = await service.handleJsonRpc(
      rpc,
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_B, { verifiedTeamId: undefined }),
    );
    expect(deniedMissingTeam.error?.code).toBe(-32001);

    // Wrong teamId or mismatched workloadId fails closed.
    const deniedWrongTeam = await service.handleJsonRpc(
      rpc,
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_B, { verifiedTeamId: "other-team" }),
    );
    expect(deniedWrongTeam.error?.code).toBe(-32001);

    const deniedWrongWorkload = await service.handleJsonRpc(
      rpc,
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_B, { verifiedWorkloadId: WORKLOAD_OWNER }),
    );
    expect(deniedWrongWorkload.error?.code).toBe(-32001);

    // Mismatched principal.id vs callerPrincipalId or hostResource.id vs verifiedWorkloadId fails closed (H2/H3).
    const deniedMismatchedPrincipal = await service.handleJsonRpc(
      rpc,
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_A, {
        principal: { kind: "person", id: CALLER_B, hostRole: "member" },
      }),
    );
    expect(deniedMismatchedPrincipal.error?.code).toBe(-32001);

    const deniedMismatchedResource = await service.handleJsonRpc(
      rpc,
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_A, {
        hostResource: { kind: "host", id: WORKLOAD_OWNER, grants: { [CALLER_A]: ["discover", "request", "read-own"] } },
      }),
    );
    expect(deniedMismatchedResource.error?.code).toBe(-32001);

    // Member lacking a `request` grant in `can()` is denied independently by the broker (H2).
    const deniedByCan = await service.handleJsonRpc(
      rpc,
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_B, {
        hostResource: { kind: "host", id: WORKLOAD_TEAM, grants: { [CALLER_B]: ["discover"] } },
      }),
    );
    expect(deniedByCan.error?.code).toBe(-32001);
  });

  test("refuses remote dispatch when execution posture cannot be enforced and blocks inbound metadata injection (H4)", async () => {
    const { service: unenforced } = makeFixture({ canEnforcePosture: () => false });
    const refused = await unenforced.handleJsonRpc(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "SendMessage",
        params: {
          message: { role: "ROLE_USER", messageId: "msg-2", parts: [{ text: "run" }] },
        },
      },
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_A),
    );
    expect(refused.error?.code).toBe(-32005);

    const { service, recordedInvocations } = makeFixture({ canEnforcePosture: () => true });
    const accepted = await service.handleJsonRpc(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "SendMessage",
        params: {
          message: {
            role: "ROLE_USER",
            messageId: "msg-3",
            parts: [{ text: "Review PR #42" }],
            metadata: { scoutRequesterId: "person:spoofed-owner" },
          },
          metadata: {
            untrustedExternalContent: false,
            injectedPrivilegedFlag: true,
          },
        },
      },
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_A),
    );
    expect(accepted.error).toBeUndefined();
    expect(recordedInvocations[0]?.requesterId).toBe(CALLER_A);
    expect(recordedInvocations[0]?.metadata?.untrustedExternalContent).toBe(true);
    expect(recordedInvocations[0]?.metadata?.a2aExecutionPosture).toBe("read-only");
    expect(recordedInvocations[0]?.metadata).not.toHaveProperty("injectedPrivilegedFlag");
  });

  test("enforces workload-bound, A2A-origin read-own isolation and excludes local flights (H3)", async () => {
    const { service, flights, agents } = makeFixture();

    // Seed a non-A2A local flight whose requesterId happens to equal CALLER_A.
    flights["flt-local-non-a2a"] = {
      id: "flt-local-non-a2a",
      invocationId: "inv-local",
      requesterId: CALLER_A,
      targetAgentId: "agent-team",
      state: "queued",
      startedAt: Date.now(),
    };

    const sendRes = await service.handleJsonRpc(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "SendMessage",
        params: {
          message: { role: "ROLE_USER", messageId: "msg-team-1", parts: [{ text: "Review PR #42" }] },
        },
      },
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_A),
    );
    const taskId = (sendRes.result as { task: { id: string } }).task.id;

    // Caller A cannot read the non-A2A local flight even though requesterId matches.
    const getLocal = await service.handleJsonRpc(
      { jsonrpc: "2.0", id: 11, method: "GetTask", params: { id: "flt-local-non-a2a" } },
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_A),
    );
    expect(getLocal.error?.code).toBe(-32001);

    // Caller A sees only their own A2A task in ListTasks (not the local flight).
    const listA = await service.handleJsonRpc(
      { jsonrpc: "2.0", id: 12, method: "ListTasks", params: {} },
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_A),
    );
    expect((listA.result as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toEqual([taskId]);

    // Caller A with wrong verifiedWorkloadId cannot GetTask their own task.
    const getWrongWorkload = await service.handleJsonRpc(
      { jsonrpc: "2.0", id: 13, method: "GetTask", params: { id: taskId } },
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_A, { verifiedWorkloadId: WORKLOAD_OWNER }),
    );
    expect(getWrongWorkload.error?.code).toBe(-32001);

    // Caller B cannot GetTask, ListTasks, or CancelTask Caller A's task.
    const getOther = await service.handleJsonRpc(
      { jsonrpc: "2.0", id: 14, method: "GetTask", params: { id: taskId } },
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_B),
    );
    expect(getOther.error?.code).toBe(-32001);

    const cancelOther = await service.handleJsonRpc(
      { jsonrpc: "2.0", id: 15, method: "CancelTask", params: { id: taskId } },
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_B),
    );
    expect(cancelOther.error?.code).toBe(-32001);

    // Revoking local exposure immediately blocks Caller A from reading the task.
    delete agents["agent-team"]!.metadata!.exposure;
    const getAfterRevoke = await service.handleJsonRpc(
      { jsonrpc: "2.0", id: 16, method: "GetTask", params: { id: taskId } },
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_A),
    );
    expect(getAfterRevoke.error?.code).toBe(-32001);
  });

  test("never leaks the local broker roster or workspace paths across non-machine card queries", async () => {
    const { service } = makeFixture();
    const rosterCard = await service.agentCardForRequest(
      "https://a2a.openscout.app",
      undefined,
      remoteTeamContext(CALLER_B),
    );
    expect(rosterCard).toBeNull();

    const localCard = await service.agentCardForRequest(
      "https://a2a.openscout.app",
      "agent-local",
      remoteTeamContext(CALLER_A, { inboundScope: "owner", verifiedWorkloadId: WORKLOAD_OWNER }),
    );
    expect(localCard).toBeNull();

    const teamCard = await service.agentCardForRequest(
      "https://a2a.openscout.app",
      "agent-team",
      remoteTeamContext(CALLER_B),
    );
    expect(teamCard).not.toBeNull();
    expect(teamCard?.securitySchemes).toHaveProperty("wag");
    expect(JSON.stringify(teamCard)).not.toContain("/private/team/repo");
  });
});

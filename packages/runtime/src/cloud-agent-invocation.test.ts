import { describe, expect, test } from "bun:test";
import type { AgentEndpoint, InvocationRequest } from "@openscout/protocol";

import { invokeCloudAgentEndpoint } from "./cloud-agent-invocation.js";
import { CloudSteerApprovalStore } from "./cloud-steer-approvals.js";
import {
  cloudProviderAcceptsHarness,
  isCloudAgentEndpoint,
  isCloudHost,
  makeCodexCloudSessionEndpoint,
  resolveCloudProviderForHarness,
} from "./harness-adapter/runtime-descriptors.js";
import { makeManagedAgentsSessionEndpoint } from "./broker-turn-actuator.js";

function makeInvocation(overrides: Partial<InvocationRequest> = {}): InvocationRequest {
  return {
    id: "inv-cloud-1",
    requesterId: "claude-coordinator",
    requesterNodeId: "node-local",
    targetAgentId: "cloud-session-1",
    action: "consult",
    task: "Reply with exactly: CLOUD-DISPATCH-OK",
    ensureAwake: true,
    stream: false,
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeFreshCloudEndpoint(provider: "codex-cloud" | "managed-agents"): AgentEndpoint {
  const transport = provider === "codex-cloud" ? "codex_cloud" : "managed_agents";
  return {
    id: `endpoint.cloud-1.node-local.${transport}`,
    agentId: "cloud-session-1",
    nodeId: "node-local",
    harness: provider as AgentEndpoint["harness"],
    transport: transport as AgentEndpoint["transport"],
    state: "idle",
    sessionId: "cloud-placeholder-1",
    metadata: {
      cardless: true,
      cloud: true,
      cloudProvider: provider,
      origin: "scout",
    },
  };
}

describe("cloud-agent-invocation", () => {
  test("matches a requested harness to its cloud provider", () => {
    expect(cloudProviderAcceptsHarness("codex-cloud", "codex")).toBe(true);
    expect(cloudProviderAcceptsHarness("managed-agents", "claude")).toBe(true);
    expect(cloudProviderAcceptsHarness("codex-cloud", undefined)).toBe(true);
    expect(cloudProviderAcceptsHarness("codex-cloud", "claude")).toBe(false);
    expect(cloudProviderAcceptsHarness("managed-agents", "grok")).toBe(false);
  });

  test("recognizes cloud host sentinel and cloud endpoints", () => {
    expect(isCloudHost("cloud")).toBe(true);
    expect(isCloudHost("  CLOUD ")).toBe(true);
    expect(isCloudHost("build-host")).toBe(false);
    expect(isCloudAgentEndpoint(makeFreshCloudEndpoint("codex-cloud"))).toBe(true);
    expect(isCloudAgentEndpoint(makeFreshCloudEndpoint("managed-agents"))).toBe(true);
    expect(isCloudAgentEndpoint(makeCodexCloudSessionEndpoint({ sessionId: "t1", nodeId: "n1" }))).toBe(true);
    expect(isCloudAgentEndpoint(makeManagedAgentsSessionEndpoint({ sessionId: "sesn_1", nodeId: "n1" }))).toBe(true);
  });

  test("resolves cloud providers cleanly from harness and availability", () => {
    expect(resolveCloudProviderForHarness("codex", { claude: true, codex: true })).toEqual({
      ok: true,
      provider: "codex-cloud",
      transport: "codex_cloud",
      harness: "codex-cloud",
    });
    expect(resolveCloudProviderForHarness("claude", { claude: true, codex: true })).toEqual({
      ok: true,
      provider: "managed-agents",
      transport: "managed_agents",
      harness: "managed-agents",
    });
    expect(resolveCloudProviderForHarness(undefined, { claude: false, codex: true })).toEqual({
      ok: true,
      provider: "codex-cloud",
      transport: "codex_cloud",
      harness: "codex-cloud",
    });
    const unsupported = resolveCloudProviderForHarness("grok", { claude: true, codex: true });
    expect(unsupported.ok).toBe(false);
    const missingAuth = resolveCloudProviderForHarness("codex", { claude: true, codex: false });
    expect(missingAuth.ok).toBe(false);
  });

  test("spawns a fresh Codex Cloud thread, reports observed session ID, and returns reply", async () => {
    const observed: Array<Record<string, unknown>> = [];
    const result = await invokeCloudAgentEndpoint(
      makeFreshCloudEndpoint("codex-cloud"),
      makeInvocation({ execution: { harness: "codex", model: "gpt-5.3-codex" } }),
      { onSessionObserved: (meta) => { observed.push(meta); } },
      {
        startCodexCloudTask: async (input) => {
          expect(input.model).toBe("gpt-5.3-codex");
          await input.onSessionStarted?.("6b308bad-014c-83e9-98cc-69b0aa51f0c2");
          return {
            ok: true,
            taskId: "6b308bad-014c-83e9-98cc-69b0aa51f0c2",
            title: "Reply",
            envId: null,
            branch: null,
            url: null,
            label: "openai",
            reply: "CLOUD-DISPATCH-OK",
          };
        },
      },
    );

    expect(result.output).toBe("CLOUD-DISPATCH-OK");
    expect(result.externalSessionId).toBe("6b308bad-014c-83e9-98cc-69b0aa51f0c2");
    expect(observed).toHaveLength(1);
    expect(observed[0]?.externalSessionId).toBe("6b308bad-014c-83e9-98cc-69b0aa51f0c2");
  });

  test("steers existing Scout-owned cloud session instead of double-spawning on retry", async () => {
    let startCalls = 0;
    let steerCalls = 0;
    const existingEndpoint = makeCodexCloudSessionEndpoint({
      sessionId: "6b308bad-014c-83e9-98cc-69b0aa51f0c2",
      nodeId: "node-local",
      origin: "scout",
    });

    const result = await invokeCloudAgentEndpoint(
      existingEndpoint,
      makeInvocation({ task: "Follow-up steer" }),
      {},
      {
        startCodexCloudTask: async () => {
          startCalls += 1;
          throw new Error("should not double-spawn");
        },
        steerCodexCloudSession: async (id, prompt) => {
          steerCalls += 1;
          expect(id).toBe("6b308bad-014c-83e9-98cc-69b0aa51f0c2");
          expect(prompt).toBe("Follow-up steer");
          return { ok: true, sessionId: id, reply: "STEER-OK" };
        },
      },
    );

    expect(startCalls).toBe(0);
    expect(steerCalls).toBe(1);
    expect(result.output).toBe("STEER-OK");
  });

  test("blocks autonomous agent (even with spoofed requesterId/context) from steering externally-initiated cloud sessions, allows broker-verified local-admin", async () => {
    const externalEndpoint = makeManagedAgentsSessionEndpoint({
      sessionId: "sesn_external_123",
      nodeId: "node-local",
      origin: "external",
    });

    await expect(
      invokeCloudAgentEndpoint(
        externalEndpoint,
        makeInvocation({
          requesterId: "operator",
          context: { operatorInitiated: true, allowExternalCloudSteer: true },
          metadata: { externalCloudSteerApproved: true },
        }),
        {},
        {
          steerManagedAgentsSession: async () => { throw new Error("should not reach provider"); },
        },
      ),
    ).rejects.toThrow(/started outside Scout/u);

    const allowed = await invokeCloudAgentEndpoint(
      externalEndpoint,
      makeInvocation({
        requesterId: "operator",
        task: "Operator steer",
        metadata: {
          attribution: {
            actorId: "operator",
            rootActorId: "operator",
            source: "local-admin",
          },
        },
      }),
      {},
      {
        countManagedAgentsMirrorLines: () => 4,
        steerManagedAgentsSession: async (id) => ({ ok: true, sessionId: id, code: "accepted", detail: "sent", httpStatus: 200 }),
        waitForManagedAgentsTurn: async (id) => ({ ok: true, sessionId: id, status: "idle", reply: "OPERATOR-STEER-OK" }),
      },
    );
    expect(allowed.output).toBe("OPERATOR-STEER-OK");
  });

  describe("operator approval for an external cloud session", () => {
    const operator = { actorId: "operator", rootActorId: "operator", source: "local-admin" as const };
    const subject = { requesterId: "claude-coordinator", sessionId: "sesn_external_123", prompt: "Rebase the branch" };

    function steerer(steerApprovals: CloudSteerApprovalStore) {
      const sent: string[] = [];
      const steer = (overrides: Partial<InvocationRequest> = {}, sessionId = subject.sessionId) => invokeCloudAgentEndpoint(
        makeManagedAgentsSessionEndpoint({ sessionId, nodeId: "node-local", origin: "external" }),
        makeInvocation({ requesterId: subject.requesterId, task: subject.prompt, ...overrides }),
        {},
        {
          steerApprovals,
          countManagedAgentsMirrorLines: () => 0,
          steerManagedAgentsSession: async (id, prompt) => {
            sent.push(`${id}: ${prompt}`);
            return { ok: true, sessionId: id, code: "accepted", detail: "sent", httpStatus: 200 };
          },
          waitForManagedAgentsTurn: async (id) => ({ ok: true, sessionId: id, status: "idle", reply: "done" }),
        },
      );
      return { sent, steer };
    }

    test("covers one turn: a replay is refused", async () => {
      const approvals = new CloudSteerApprovalStore();
      approvals.mint(subject, operator);
      const { sent, steer } = steerer(approvals);
      expect((await steer()).output).toBe("done");
      await expect(steer()).rejects.toThrow("external_cloud_approval_required");
      expect(sent).toEqual(["sesn_external_123: Rebase the branch"]);
    });

    test("two simultaneous turns cannot share it", async () => {
      const approvals = new CloudSteerApprovalStore();
      approvals.mint(subject, operator);
      const { sent, steer } = steerer(approvals);
      const outcomes = await Promise.allSettled([steer(), steer()]);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(sent).toHaveLength(1);
    });

    test("covers only its requester, session and prompt, and a mismatch does not use it up", async () => {
      const approvals = new CloudSteerApprovalStore();
      approvals.mint(subject, operator);
      const { sent, steer } = steerer(approvals);
      await expect(steer({ requesterId: "another-agent" })).rejects.toThrow("started outside Scout");
      await expect(steer({}, "sesn_external_456")).rejects.toThrow("started outside Scout");
      await expect(steer({ task: "Force-push the branch" })).rejects.toThrow("started outside Scout");
      expect(sent).toEqual([]);
      expect((await steer()).output).toBe("done");
    });

    test("expires", async () => {
      let now = 1_000;
      const approvals = new CloudSteerApprovalStore(() => now);
      approvals.mint(subject, operator, 500);
      now = 1_500;
      const { sent, steer } = steerer(approvals);
      await expect(steer()).rejects.toThrow("started outside Scout");
      expect(sent).toEqual([]);
    });

    test("only the local operator mints one, with a bounded life", () => {
      const approvals = new CloudSteerApprovalStore();
      for (const source of ["unverified", "scoped", "turn", "system"] as const) {
        expect(() => approvals.mint(subject, { ...operator, source })).toThrow("Only the local operator");
      }
      for (const ttl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 60 * 60_000 + 1]) {
        expect(() => approvals.mint(subject, operator, ttl)).toThrow("ttlMs");
      }
      expect(approvals.consume(subject)).toBeNull();
    });

    test("approving twice still covers one turn, whichever form names the session", () => {
      const approvals = new CloudSteerApprovalStore();
      approvals.mint(subject, operator);
      approvals.mint({ ...subject, sessionId: "session:managed-agents:sesn_external_123" }, operator);
      expect(approvals.consume(subject)).not.toBeNull();
      expect(approvals.consume(subject)).toBeNull();
    });
  });

  test("creates Claude Managed Agents session and waits for async turn settlement", async () => {
    const observed: Array<Record<string, unknown>> = [];
    const result = await invokeCloudAgentEndpoint(
      makeFreshCloudEndpoint("managed-agents"),
      makeInvocation({ execution: { harness: "claude", model: "claude-opus-5-5" } }),
      { onSessionObserved: (meta) => { observed.push(meta); } },
      {
        createManagedAgentsSession: async () => ({
          ok: true,
          sessionId: "sesn_live_999",
          title: "Cloud task",
          agentId: "agent_1",
          agentName: "Scout Cloud",
          model: "claude-opus-5-5",
        }),
        waitForManagedAgentsTurn: async (id) => ({
          ok: true,
          sessionId: id,
          status: "idle",
          reply: "CMA-SETTLED-OK",
        }),
      },
    );

    expect(observed[0]?.externalSessionId).toBe("sesn_live_999");
    expect(result.output).toBe("CMA-SETTLED-OK");
    expect(result.externalSessionId).toBe("sesn_live_999");
  });

  test("endpointSessionAliasValues indexes cloud-prefixed aliases for exact session routing", async () => {
    const { endpointSessionAliasValues } = await import("./broker-endpoint-selection.ts");
    const { makeManagedAgentsSessionEndpoint } = await import("./broker-turn-actuator.ts");

    const codexAliases = endpointSessionAliasValues(
      makeCodexCloudSessionEndpoint({ sessionId: "6b308bad-014c-83e9-98cc-69b0aa51f0c2", nodeId: "node-1" }),
    );
    expect(codexAliases).toContain("6b308bad-014c-83e9-98cc-69b0aa51f0c2");
    expect(codexAliases).toContain("codex-cloud:6b308bad-014c-83e9-98cc-69b0aa51f0c2");

    const cmaAliases = endpointSessionAliasValues(
      makeManagedAgentsSessionEndpoint({ sessionId: "sesn_014ymJaV6VrVE4b3ErmXizRi", nodeId: "node-1" }),
    );
    expect(cmaAliases).toContain("sesn_014ymJaV6VrVE4b3ErmXizRi");
    expect(cmaAliases).toContain("managed-agents:sesn_014ymJaV6VrVE4b3ErmXizRi");
  });
});

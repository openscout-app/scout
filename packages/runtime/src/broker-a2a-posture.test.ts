import { describe, expect, test } from "bun:test";

import type { AgentEndpoint, InvocationRequest } from "@openscout/protocol";

import { assertEnforcedA2APostureOnEndpoint, resolveA2APostureExecution } from "./broker-a2a-posture.js";

function makeInvocation(posture: "read-only" | "approve-on-effect" | "sandboxed" | "auto"): InvocationRequest {
  return {
    origin: { source: "unknown" },
    id: "inv-1",
    requesterId: "wag:caller",
    requesterNodeId: "node-1",
    targetAgentId: "reviewer",
    action: "consult",
    task: "Check diff",
    ensureAwake: true,
    stream: false,
    createdAt: Date.now(),
    metadata: {
      a2aInboundScope: "team",
      a2aExecutionPosture: posture,
    },
  };
}

function makeEndpoint(overrides: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id: "ep-1",
    agentId: "reviewer",
    nodeId: "node-1",
    harness: "codex",
    transport: "codex_app_server",
    state: "idle",
    metadata: {
      sandbox: "read-only",
      approvalPolicy: "on-request",
    },
    ...overrides,
  };
}

describe("broker-a2a-posture enforcement (C1)", () => {
  test("read-only requires native Codex enforcement; approve-on-effect fails closed honestly until mandatory pre-effect gating lands", () => {
    const codexRo = resolveA2APostureExecution("read-only", {
      targetHarness: "codex",
      hasEnforcedSandbox: false,
      hasGitWorkspace: false,
    }, { inboundScope: "team", workloadId: "wl_1111111111111111" });
    expect(codexRo.enforceable).toBe(true);
    if (codexRo.enforceable) {
      expect(codexRo.execution.harness).toBe("codex");
      expect(codexRo.execution.permissionProfile).toBe("observe");
      expect(codexRo.execution.session).toBe("new");
      expect(codexRo.execution.executionMode).toBe("workload");
    }

    const claudeRo = resolveA2APostureExecution("read-only", {
      targetHarness: "claude",
      hasEnforcedSandbox: false,
      hasGitWorkspace: true,
    }, { inboundScope: "team" });
    expect(claudeRo.enforceable).toBe(false);

    // C1: approve-on-effect must fail closed for both Codex and Claude because
    // Codex workspace-write + on-request still permits in-workspace writes without approval.
    const codexApprove = resolveA2APostureExecution("approve-on-effect", {
      targetHarness: "codex",
      hasEnforcedSandbox: false,
      hasGitWorkspace: true,
    }, { inboundScope: "owner" });
    expect(codexApprove.enforceable).toBe(false);

    const claudeApprove = resolveA2APostureExecution("approve-on-effect", {
      targetHarness: "claude",
      hasEnforcedSandbox: false,
      hasGitWorkspace: true,
    }, { inboundScope: "owner" });
    expect(claudeApprove.enforceable).toBe(false);
  });

  test("sandboxed requires enforced container/VM provider and git workspace", () => {
    const ok = resolveA2APostureExecution("sandboxed", {
      targetHarness: "claude",
      hasEnforcedSandbox: true,
      hasGitWorkspace: true,
    }, { inboundScope: "global", workloadId: "wl_2222222222222222" });
    expect(ok.enforceable).toBe(true);
    if (ok.enforceable) {
      expect(ok.execution.placement).toBe("sandboxed");
      expect(ok.execution.permissionProfile).toBe("external_sandbox");
      expect(ok.execution.session).toBe("new");
      expect(ok.execution.sandbox?.require?.boundary).toEqual(["container", "vm", "remote_vm"]);
    }

    const noSandbox = resolveA2APostureExecution("sandboxed", {
      targetHarness: "claude",
      hasEnforcedSandbox: false,
      hasGitWorkspace: true,
    }, { inboundScope: "global" });
    expect(noSandbox.enforceable).toBe(false);

    const noGit = resolveA2APostureExecution("sandboxed", {
      targetHarness: "codex",
      hasEnforcedSandbox: true,
      hasGitWorkspace: false,
    }, { inboundScope: "global" });
    expect(noGit.enforceable).toBe(false);
  });

  test("assertEnforcedA2APostureOnEndpoint enforces native Codex read-only and refuses approve-on-effect & sandboxed host fallback", () => {
    expect(() =>
      assertEnforcedA2APostureOnEndpoint(makeInvocation("read-only"), makeEndpoint()),
    ).not.toThrow();

    expect(() =>
      assertEnforcedA2APostureOnEndpoint(
        makeInvocation("read-only"),
        makeEndpoint({ metadata: { sandbox: "workspace-write", approvalPolicy: "on-request" } }),
      ),
    ).toThrow(/not enforced/);

    expect(() =>
      assertEnforcedA2APostureOnEndpoint(
        makeInvocation("approve-on-effect"),
        makeEndpoint({ metadata: { sandbox: "workspace-write", approvalPolicy: "on-request" } }),
      ),
    ).toThrow(/explicit local operator approval/);

    const approvedDecision = resolveA2APostureExecution(
      "approve-on-effect",
      { targetHarness: "claude", hasEnforcedSandbox: false, hasGitWorkspace: true },
      { inboundScope: "team", workloadId: "wl_1111111111111111", operatorApproved: true, approvalId: "a2a_apr_123456" },
    );
    expect(approvedDecision.enforceable).toBe(true);
    if (approvedDecision.enforceable) {
      expect(approvedDecision.execution.session).toBe("new");
    }

    const approvedInvocation: InvocationRequest = {
      ...makeInvocation("approve-on-effect"),
      metadata: {
        ...makeInvocation("approve-on-effect").metadata,
        a2aOperatorApproved: true,
        a2aApprovalId: "a2a_apr_123456",
      },
    };
    expect(() =>
      assertEnforcedA2APostureOnEndpoint(
        approvedInvocation,
        makeEndpoint({ harness: "claude", metadata: {} }),
      ),
    ).not.toThrow();

    expect(() =>
      assertEnforcedA2APostureOnEndpoint(makeInvocation("sandboxed"), makeEndpoint()),
    ).toThrow(/cannot fall back/);
  });
});

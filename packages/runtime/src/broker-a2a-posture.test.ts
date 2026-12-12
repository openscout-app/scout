import { describe, expect, test } from "bun:test";

import { resolveA2APostureExecution } from "./broker-a2a-posture.js";

describe("broker-a2a-posture enforcement", () => {
  test("read-only requires native read-only enforcement (codex or explicit capability)", () => {
    const codex = resolveA2APostureExecution("read-only", {
      targetHarness: "codex",
      hasEnforcedSandbox: false,
      hasGitWorkspace: false,
      hasManagedPermissionHandler: false,
    }, { inboundScope: "team", workloadId: "wl_1111111111111111" });
    expect(codex.enforceable).toBe(true);
    if (codex.enforceable) {
      expect(codex.execution.permissionProfile).toBe("observe");
      expect(codex.execution.session).toBe("new");
      expect(codex.execution.executionMode).toBe("workload");
    }

    const claudeWithoutReadOnly = resolveA2APostureExecution("read-only", {
      targetHarness: "claude",
      hasEnforcedSandbox: false,
      hasGitWorkspace: true,
      hasManagedPermissionHandler: true,
    }, { inboundScope: "team" });
    expect(claudeWithoutReadOnly.enforceable).toBe(false);
  });

  test("approve-on-effect enforces managed permission handler or codex on-request approval", () => {
    const allowed = resolveA2APostureExecution("approve-on-effect", {
      targetHarness: "claude",
      hasEnforcedSandbox: false,
      hasGitWorkspace: true,
      hasManagedPermissionHandler: true,
    }, { inboundScope: "owner" });
    expect(allowed.enforceable).toBe(true);
    if (allowed.enforceable) {
      expect(allowed.execution.permissionProfile).toBe("workspace_write");
    }

    const denied = resolveA2APostureExecution("approve-on-effect", {
      targetHarness: "claude",
      hasEnforcedSandbox: false,
      hasGitWorkspace: true,
      hasManagedPermissionHandler: false,
    }, { inboundScope: "owner" });
    expect(denied.enforceable).toBe(false);
  });

  test("sandboxed requires enforced container/VM provider and git workspace", () => {
    const ok = resolveA2APostureExecution("sandboxed", {
      targetHarness: "claude",
      hasEnforcedSandbox: true,
      hasGitWorkspace: true,
      hasManagedPermissionHandler: false,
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
      hasManagedPermissionHandler: true,
    }, { inboundScope: "global" });
    expect(noSandbox.enforceable).toBe(false);

    const noGit = resolveA2APostureExecution("sandboxed", {
      targetHarness: "codex",
      hasEnforcedSandbox: true,
      hasGitWorkspace: false,
      hasManagedPermissionHandler: true,
    }, { inboundScope: "global" });
    expect(noGit.enforceable).toBe(false);
  });
});

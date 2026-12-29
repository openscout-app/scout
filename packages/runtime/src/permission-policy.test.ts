import { describe, expect, test } from "bun:test";

import { buildCodexEndpointSessionOptions } from "./local-agents.js";
import { compileCodexPermissionProfile, isolatedCodexPermissionMetadata } from "./permission-policy.js";
import { readOnlySessionLaunch } from "./harness-adapter/read-only-session.js";

describe("permission policy", () => {
  test("defaults unspecified Codex posture to workspace-write + on-request, keeping trusted_local opt-in", () => {
    expect(compileCodexPermissionProfile(undefined)).toMatchObject({
      profile: "workspace_write",
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      enforcement: "native",
    });
    expect(compileCodexPermissionProfile("trusted_local")).toMatchObject({
      profile: "trusted_local",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      enforcement: "native",
    });
  });

  test("a read-only session gets no writing tool, no MCP server and nobody to ask, or does not start", () => {
    const codex = readOnlySessionLaunch("codex", "codex_app_server");
    expect(buildCodexEndpointSessionOptions({
      id: "endpoint.watcher", agentId: "session-watcher", nodeId: "node-1", harness: "codex", transport: "codex_app_server", state: "idle",
      cwd: "/tmp/openscout", metadata: { placement: "background", ...codex.permissions },
    })).toMatchObject({ sandbox: "read-only", approvalPolicy: "never", noMcp: true });

    const { launchArgs } = readOnlySessionLaunch("claude", "claude_stream_json");
    expect(launchArgs).toEqual([
      "--tools", "Read,Grep,Glob", "--allowedTools", "Read,Grep,Glob", "--permission-mode", "dontAsk", "--strict-mcp-config",
    ]);
    expect(() => readOnlySessionLaunch("claude", "tmux")).toThrow("read-only");
    expect(() => readOnlySessionLaunch("kimi", "kimi_acp")).toThrow("read-only");
  });

  test("compiles Scout profiles into native Codex thread parameters", () => {
    expect(compileCodexPermissionProfile("observe")).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "read-only",
      enforcement: "native",
    });
    expect(compileCodexPermissionProfile("workspace_write")).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      enforcement: "native",
    });
  });
});


describe("isolated Codex permission inheritance", () => {
  const base = { harness: "codex", metadata: { permissionProfile: "observe", approvalPolicy: "on-request", sandbox: "read-only", threadId: "do-not-inherit" } };
  test("keeps read-only approval policy when placement or model creates an isolated session", () => {
    expect(isolatedCodexPermissionMetadata("codex", base)).toEqual({ permissionProfile: "observe", approvalPolicy: "on-request", sandbox: "read-only" });
  });
  test("compiles an explicitly requested profile", () => {
    expect(isolatedCodexPermissionMetadata("codex", base, "workspace_write")).toMatchObject({ permissionProfile: "workspace_write", approvalPolicy: "on-request", sandbox: "workspace-write" });
  });
  test("does not transfer a different harness's metadata", () => {
    expect(isolatedCodexPermissionMetadata("claude", base)).toEqual({});
    expect(isolatedCodexPermissionMetadata("codex", { ...base, harness: "claude" })).toEqual({});
  });
});

test("required external placement cannot become a local launch or be weakened on inheritance", () => {
  expect(() => compileCodexPermissionProfile("external-sandbox")).toThrow("external placement");
  const card = { harness: "codex", metadata: { permissionProfile: "external_sandbox", sandbox: "workspace-write" } };
  expect(() => isolatedCodexPermissionMetadata("codex", card, "trusted_local")).toThrow("external placement");
  expect(() => isolatedCodexPermissionMetadata("claude", null, "external_sandbox")).toThrow("external placement");
  expect(compileCodexPermissionProfile("sandboxed_write").enforcement).toBe("advisory");
});

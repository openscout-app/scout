import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildCodexAgentSessionOptions, buildCodexEndpointSessionOptions } from "./local-agents.js";
import {
  capCodexPosture,
  compileCodexPermissionProfile,
  configuredCodexPermissionMetadata,
  isolatedCodexPermissionMetadata,
  readConfiguredCodexPosture,
  type CodexThreadPosture,
} from "./permission-policy.js";
import { readOnlySessionLaunch } from "./harness-adapter/read-only-session.js";

describe("the operator's own Codex posture", () => {
  const scoutDefault = { sandbox: "workspace-write", approvalPolicy: "on-request" } as const;
  const open = { sandbox: "danger-full-access", approvalPolicy: "never" } as const;
  let codexHome = "";
  let previousSource: string | undefined;
  const config = (text: string, name = "config.toml") => writeFileSync(join(codexHome, name), text);

  beforeEach(() => {
    codexHome = mkdtempSync(join(tmpdir(), "scout-codex-posture-"));
    previousSource = process.env.OPENSCOUT_CODEX_HOME_SOURCE;
    process.env.OPENSCOUT_CODEX_HOME_SOURCE = codexHome;
  });
  afterEach(() => {
    if (previousSource === undefined) delete process.env.OPENSCOUT_CODEX_HOME_SOURCE;
    else process.env.OPENSCOUT_CODEX_HOME_SOURCE = previousSource;
    rmSync(codexHome, { recursive: true, force: true });
  });

  test("is Scout's default when Codex has no config, one that says nothing, or one that cannot be read", () => {
    expect(readConfiguredCodexPosture(codexHome)).toEqual(scoutDefault);
    for (const text of [`model = "gpt-5"\n`, "sandbox_mode = ", `sandbox_mode = "everything"\napproval_policy = { granular = {} }\n`]) {
      config(text);
      expect(readConfiguredCodexPosture(codexHome)).toEqual(scoutDefault);
    }
  });

  test("comes from the launch args, then the active profile, then the config file", () => {
    config(`sandbox_mode = "danger-full-access"\napproval_policy = "never"\n\n[profiles.old]\napproval_policy = "untrusted"\n`);
    expect(readConfiguredCodexPosture(codexHome)).toEqual(open);
    expect(readConfiguredCodexPosture(codexHome, ["--profile", "old"])).toEqual({ ...open, approvalPolicy: "untrusted" });
    config(`sandbox_mode = "read-only"\n`, "careful.config.toml");
    expect(readConfiguredCodexPosture(codexHome, ["-p", "careful"])).toEqual({ sandbox: "read-only", approvalPolicy: "never" });
    expect(readConfiguredCodexPosture(codexHome, ["-p", "careful", "-c", `sandbox_mode="workspace-write"`])).toEqual({ sandbox: "workspace-write", approvalPolicy: "never" });
  });

  test("a managed agent with no Scout profile follows it; an explicit profile does not", () => {
    config(`sandbox_mode = "danger-full-access"\napproval_policy = "never"\n`);
    const record = { project: "app", projectRoot: codexHome, cwd: codexHome, harness: "codex", transport: "codex_app_server", launchArgs: [] };
    const options = (permissionProfile?: string) => buildCodexAgentSessionOptions("parity-agent", { ...record, ...(permissionProfile ? { permissionProfile } : {}) } as never, "test") as
      ReturnType<typeof buildCodexAgentSessionOptions> & { configuredPosture?: () => CodexThreadPosture };
    expect(options().configuredPosture?.()).toEqual(open);
    expect(options("observe").configuredPosture).toBeUndefined();
    expect(options("observe")).toMatchObject({ sandbox: "read-only", approvalPolicy: "on-request" });
    expect(() => options("external_sandbox")).toThrow("external placement");
  });

  test("an endpoint built from it reads the config again, and says where its posture came from", () => {
    config(`sandbox_mode = "danger-full-access"\napproval_policy = "never"\n`);
    const metadata = configuredCodexPermissionMetadata(readConfiguredCodexPosture(codexHome));
    expect(metadata).toEqual({ ...open, permissionEnforcement: "native", permissionSource: "codex-config" });
    expect(configuredCodexPermissionMetadata(scoutDefault)).toMatchObject({ permissionProfile: "workspace_write", permissionSource: "codex-config" });
    const options = buildCodexEndpointSessionOptions({
      id: "endpoint.parity", agentId: "parity", nodeId: "node-1", harness: "codex", transport: "codex_app_server", state: "idle",
      cwd: "/tmp/openscout", metadata,
    }) as { configuredPosture?: () => CodexThreadPosture };
    expect(options.configuredPosture?.()).toEqual(open);
    config(`sandbox_mode = "read-only"\napproval_policy = "untrusted"\n`);
    expect(options.configuredPosture?.()).toEqual({ sandbox: "read-only", approvalPolicy: "untrusted" });
  });
});

describe("a policy ceiling over a Codex posture", () => {
  const open: CodexThreadPosture = { sandbox: "danger-full-access", approvalPolicy: "never" };

  test.each([
    ["ask", { sandbox: "read-only", approvalPolicy: "untrusted" }],
    ["workspace", { sandbox: "workspace-write", approvalPolicy: "on-request" }],
    ["unattended", { sandbox: "workspace-write", approvalPolicy: "never" }],
    ["silent", open],
  ] as const)("%s caps an open posture", (ceiling, capped) => {
    expect(capCodexPosture(open, ceiling)).toEqual(capped);
  });

  test("never raises a stricter posture, and no ceiling changes nothing", () => {
    const strict: CodexThreadPosture = { sandbox: "read-only", approvalPolicy: "untrusted" };
    expect(capCodexPosture(strict, "unattended")).toEqual(strict);
    expect(capCodexPosture({ sandbox: "read-only", approvalPolicy: "on-request" }, "workspace")).toEqual({ sandbox: "read-only", approvalPolicy: "on-request" });
    expect(capCodexPosture(open, undefined)).toEqual(open);
  });

  test("leaves a thread that only reads and never asks as it is", () => {
    const readOnly: CodexThreadPosture = { sandbox: "read-only", approvalPolicy: "never" };
    expect(capCodexPosture(readOnly, "ask")).toEqual(readOnly);
  });
});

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

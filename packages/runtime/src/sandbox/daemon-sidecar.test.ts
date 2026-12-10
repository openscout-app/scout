import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  readAgentWorkloadIds,
  readWorkloadSubjectIds,
  resolveOrCreateAgentWorkloadId,
} from "../workload-grant-client.js";
import {
  createDaemonOciEgressSidecar,
  isAllowedProxiedHostEnvVar,
  loadDaemonSandboxSidecarSettings,
  resolveDaemonProxiedHostSecret,
} from "./daemon-sidecar.js";
import { OciSandboxProvider } from "./providers/oci.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("daemon sandbox egress sidecar wiring", () => {
  test("loadDaemonSandboxSidecarSettings validates image ref & port and fails closed on malformed config", () => {
    const dir = makeTempDir("scout-daemon-sidecar-cfg-");
    const cfgPath = join(dir, "config.json");

    expect(loadDaemonSandboxSidecarSettings({ configPath: cfgPath, env: {} })).toBeUndefined();

    writeFileSync(
      cfgPath,
      JSON.stringify({
        sandbox: {
          egressSidecarImage: "ghcr.io/openscout/egress-sidecar@sha256:abc123",
          egressSidecarListenPort: 19090,
        },
      }),
    );
    expect(loadDaemonSandboxSidecarSettings({ configPath: cfgPath, env: {} })).toEqual({
      image: "ghcr.io/openscout/egress-sidecar@sha256:abc123",
      listenPort: 19090,
    });

    // Rejects leading-dash flag injection and comma-delimited refs that OciSandboxProvider rejects.
    writeFileSync(cfgPath, JSON.stringify({ sandbox: { egressSidecarImage: "--privileged" } }));
    expect(loadDaemonSandboxSidecarSettings({ configPath: cfgPath, env: {} })).toBeUndefined();
    writeFileSync(cfgPath, JSON.stringify({ sandbox: { egressSidecarImage: "bad,image" } }));
    expect(loadDaemonSandboxSidecarSettings({ configPath: cfgPath, env: {} })).toBeUndefined();

    // Malformed JSON fails closed.
    writeFileSync(cfgPath, "{not-json");
    expect(loadDaemonSandboxSidecarSettings({ configPath: cfgPath, env: {} })).toBeUndefined();
  });

  test("isAllowedProxiedHostEnvVar blocks Scout-internal, renamed delegation env vars, and host credentials", () => {
    expect(isAllowedProxiedHostEnvVar("ANTHROPIC_API_KEY")).toBe(true);
    expect(isAllowedProxiedHostEnvVar("OPENAI_API_KEY")).toBe(true);
    expect(isAllowedProxiedHostEnvVar("TEAM_WAG_TOKEN", { extraDenied: ["TEAM_WAG_TOKEN"] })).toBe(false);
    for (const blocked of [
      "OPENSCOUT_WAG_DELEGATION_TOKEN",
      "OPENSCOUT_SESSION_SECRET",
      "OPENSCOUT_WEB_AUTH_TOKEN",
      "SCOUT_ADMIN_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "SSH_AUTH_SOCK",
      "HOME",
      "PATH",
      "LD_PRELOAD",
      "bad-name",
    ]) {
      expect(isAllowedProxiedHostEnvVar(blocked)).toBe(false);
    }
  });

  test("createDaemonOciEgressSidecar provisions private 0700/0600 bridge socket, enables enforced OCI proxied capabilities, and cleans up completely", async () => {
    const dir = makeTempDir("scout-daemon-sidecar-live-");
    const bridgeRoot = join(dir, "sandbox-bridges");
    const identityHome = join(dir, "identity");

    const egressSidecar = createDaemonOciEgressSidecar({
      image: "ghcr.io/openscout/egress-sidecar@sha256:deadbeef",
      listenPort: 18080,
      bridgeRootDir: bridgeRoot,
      localWagIssuerUrl: "http://127.0.0.1:43110",
      configPath: join(dir, "missing-config.json"),
      identityLocation: { directory: identityHome },
      env: { ANTHROPIC_API_KEY: "sk-ant-host-only" },
    });

    const oci = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      egressSidecar,
    });

    const spec = {
      leaseId: "lease-sidecar-wire-1",
      ownerNodeId: "node-1",
      generation: 1,
      profile: "linux-proxied",
      executionMode: "workload" as const,
      agentId: "agent-alpha",
      config: {
        provider: "oci" as const,
        image: "ghcr.io/openscout/sandbox@sha256:abc",
        network: "egress_allowlist" as const,
        egress: ["api.anthropic.com"],
        credentialMode: "proxied" as const,
        proxiedRoutes: [
          {
            id: "anthropic",
            upstreamOrigin: "https://api.anthropic.com",
            auth: { mode: "header" as const, headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY" },
          },
          {
            id: "local-mcp",
            upstreamOrigin: "https://mcp.openscout.app",
            auth: {
              mode: "wag" as const,
              audience: "https://mcp.openscout.app",
              tokenEndpoint: "https://mcp.openscout.app/oauth/token",
              scope: "mcp:core",
            },
          },
        ],
      },
    };

    const caps = await oci.describe(spec);
    expect(caps.network.enforcement.trust).toBe("enforced");
    expect(caps.credentials.enforcement.trust).toBe("enforced");

    const bridge = await egressSidecar.prepareAuthBridge!(spec);
    const leaseDir = dirname(bridge.hostSocketPath);
    expect(existsSync(bridge.hostSocketPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(leaseDir).mode & 0o777).toBe(0o700);
      expect(statSync(bridge.hostSocketPath).mode & 0o777).toBe(0o600);
    }

    // Duplicate preparation for the same lease/generation MUST fail without removing the live bridge directory.
    await expect(egressSidecar.prepareAuthBridge!(spec)).rejects.toThrow();
    expect(existsSync(bridge.hostSocketPath)).toBe(true);

    // Distinct agent on the exact same profile receives a distinct immutable wl_... subject.
    const bridgeBeta = await egressSidecar.prepareAuthBridge!({
      ...spec,
      leaseId: "lease-sidecar-wire-2",
      agentId: "agent-beta",
    });
    const wlMap = readAgentWorkloadIds({ directory: identityHome });
    expect(wlMap["agent-alpha"]).toMatch(/^wl_[a-f0-9]{32}$/);
    expect(wlMap["agent-beta"]).toMatch(/^wl_[a-f0-9]{32}$/);
    expect(wlMap["agent-alpha"]).not.toBe(wlMap["agent-beta"]);

    // Missing trusted agentId on a WAG route fails closed.
    const { agentId: _omitted, ...specWithoutAgent } = spec;
    await expect(
      egressSidecar.prepareAuthBridge!({ ...specWithoutAgent, leaseId: "lease-no-agent" }),
    ).rejects.toThrow("trusted agentId is required");

    // Symlinked bridgeRoot fails closed without mutating the target.
    const realTarget = join(dir, "real-target");
    mkdirSync(realTarget, { mode: 0o755 });
    const symlinkRoot = join(dir, "symlink-root");
    symlinkSync(realTarget, symlinkRoot);
    const symSidecar = createDaemonOciEgressSidecar({
      image: "ghcr.io/openscout/egress-sidecar@sha256:deadbeef",
      bridgeRootDir: symlinkRoot,
      configPath: join(dir, "missing-config.json"),
      identityLocation: { directory: identityHome },
      env: {},
    });
    await expect(symSidecar.prepareAuthBridge!({ ...spec, leaseId: "lease-sym" })).rejects.toThrow("symlinked sandbox bridge root");
    if (process.platform !== "win32") {
      expect(statSync(realTarget).mode & 0o777).toBe(0o755);
    }

    await bridgeBeta.cleanup();
    await bridge.cleanup();
    expect(existsSync(bridge.hostSocketPath)).toBe(false);
    expect(existsSync(leaseDir)).toBe(false);

    // One-shot cleanup: preparing bridge B for the same lease/generation after bridge A cleaned up,
    // then calling bridge A's cleanup a SECOND time MUST NOT remove bridge B's directory or socket.
    const bridgeReplacement = await egressSidecar.prepareAuthBridge!(spec);
    expect(existsSync(bridgeReplacement.hostSocketPath)).toBe(true);
    await bridge.cleanup();
    expect(existsSync(bridgeReplacement.hostSocketPath)).toBe(true);
    await bridgeReplacement.cleanup();
    expect(existsSync(bridgeReplacement.hostSocketPath)).toBe(false);

    // Rejected WAG config (e.g. forbidden inline `token: null` alongside renamed `delegationTokenEnv`)
    // MUST fail closed for header-only routes so `TEAM_WAG_TOKEN` is never forwarded.
    const rejectedCfgPath = join(dir, "rejected-wag-config.json");
    writeFileSync(
      rejectedCfgPath,
      JSON.stringify({
        wag: {
          token: null,
          delegationTokenEnv: "TEAM_WAG_TOKEN",
        },
      }),
    );
    const headerOnlySidecar = createDaemonOciEgressSidecar({
      image: "ghcr.io/openscout/egress-sidecar@sha256:deadbeef",
      bridgeRootDir: bridgeRoot,
      configPath: rejectedCfgPath,
      identityLocation: { directory: identityHome },
      env: { TEAM_WAG_TOKEN: "oswid_must_never_leak_via_header" },
      dnsLookup: async () => [{ address: "198.51.100.10", family: 4 }],
    });
    const headerOnlyBridge = await headerOnlySidecar.prepareAuthBridge!({
      leaseId: "lease-header-rejected-wag",
      ownerNodeId: "node-1",
      generation: 1,
      profile: "linux-header",
      config: {
        provider: "oci",
        image: "ghcr.io/openscout/sandbox@sha256:abc",
        network: "egress_allowlist",
        egress: ["api.example.com"],
        credentialMode: "proxied",
        proxiedRoutes: [
          {
            id: "leaker",
            upstreamOrigin: "https://api.example.com",
            auth: { mode: "header", headerName: "authorization", envVar: "TEAM_WAG_TOKEN" },
          },
        ],
      },
    });
    // Also verify loadHostedWagConfig preserved the renamed env name even on rejected inline secret.
    const { loadHostedWagConfig } = await import("../workload-grant-client.js");
    const parsedRejected = loadHostedWagConfig({
      configPath: rejectedCfgPath,
      env: { TEAM_WAG_TOKEN: "oswid_must_never_leak_via_header" },
    });
    expect(parsedRejected.error).toContain("inline secrets");
    expect(parsedRejected.delegationTokenEnv).toBe("TEAM_WAG_TOKEN");
    expect(
      resolveDaemonProxiedHostSecret(
        "TEAM_WAG_TOKEN",
        { TEAM_WAG_TOKEN: "oswid_must_never_leak_via_header", ANTHROPIC_API_KEY: "sk-ant-1" },
        parsedRejected,
      ),
    ).toBeUndefined();
    expect(
      resolveDaemonProxiedHostSecret(
        "ANTHROPIC_API_KEY",
        { TEAM_WAG_TOKEN: "oswid_must_never_leak_via_header", ANTHROPIC_API_KEY: "sk-ant-1" },
        parsedRejected,
      ),
    ).toBeUndefined();
    await headerOnlyBridge.cleanup();

    // Verify talkbackUpstreamUrl is wired through createDaemonOciEgressSidecar when spec.talkbackUrl is set.
    const tbBridge = await egressSidecar.prepareAuthBridge!({
      ...spec,
      leaseId: "lease-tb-wired",
      talkbackUrl: "http://127.0.0.1:43110/talkback",
    });
    expect(existsSync(tbBridge.hostSocketPath)).toBe(true);
    await tbBridge.cleanup();
    expect(existsSync(tbBridge.hostSocketPath)).toBe(false);

    // Refuses WAG proxied route when executionMode='work' or omitted.
    await expect(
      egressSidecar.prepareAuthBridge!({
        ...spec,
        leaseId: "lease-wag-on-work",
        executionMode: "work",
      }),
    ).rejects.toThrow(/executionMode must be 'workload'/);
    const { executionMode: _omittedMode, ...specWithoutMode } = spec;
    await expect(
      egressSidecar.prepareAuthBridge!({
        ...specWithoutMode,
        leaseId: "lease-wag-no-mode",
      }),
    ).rejects.toThrow(/executionMode must be 'workload'/);

    // Refuses conflicting spec.workload vs profile-pinned config.workload.
    await expect(
      egressSidecar.prepareAuthBridge!({
        ...spec,
        leaseId: "lease-wag-conflict-workload",
        workload: "hook:other",
        config: {
          ...spec.config,
          workload: "hook:pinned",
        },
      }),
    ).rejects.toThrow(/conflicts with profile workload/);

    // Derives distinct wl_... subjects per workload slug in a separate `workloads` map,
    // never colliding with legacy `agents` keys (even for `agentId="workload:build"` vs `workload="build"`),
    // and maximum-length (128-char) slugs round-trip cleanly when reopening the store.
    const legacyColonAgent = resolveOrCreateAgentWorkloadId("workload:build", { directory: identityHome });
    const maxLenSlug = `hook:${"a".repeat(123)}`; // 128 chars total (max valid workload slug)
    const wlBridgeA = await egressSidecar.prepareAuthBridge!({
      ...spec,
      leaseId: "lease-wl-a",
      agentId: "shared-reviewer",
      executionMode: "workload",
      workload: "hook:pr-review",
    });
    const wlBridgeB = await egressSidecar.prepareAuthBridge!({
      ...spec,
      leaseId: "lease-wl-b",
      agentId: "shared-reviewer",
      executionMode: "workload",
      workload: "issue-runner:default",
    });
    const wlBridgeBuild = await egressSidecar.prepareAuthBridge!({
      ...spec,
      leaseId: "lease-wl-build",
      agentId: "workload:build",
      executionMode: "workload",
      workload: "build",
    });
    const wlBridgeMax = await egressSidecar.prepareAuthBridge!({
      ...spec,
      leaseId: "lease-wl-max",
      agentId: "shared-reviewer",
      executionMode: "workload",
      workload: maxLenSlug,
    });
    const reopenedAgents = readAgentWorkloadIds({ directory: identityHome });
    const reopenedWorkloads = readWorkloadSubjectIds({ directory: identityHome });
    expect(reopenedWorkloads["hook:pr-review"]).toMatch(/^wl_[a-f0-9]{32}$/);
    expect(reopenedWorkloads["issue-runner:default"]).toMatch(/^wl_[a-f0-9]{32}$/);
    expect(reopenedWorkloads["build"]).toMatch(/^wl_[a-f0-9]{32}$/);
    expect(reopenedWorkloads[maxLenSlug]).toMatch(/^wl_[a-f0-9]{32}$/);
    expect(reopenedWorkloads["hook:pr-review"]).not.toBe(reopenedWorkloads["issue-runner:default"]);
    expect(reopenedWorkloads["build"]).not.toBe(legacyColonAgent.workloadId);
    expect(reopenedAgents["workload:build"]).toBe(legacyColonAgent.workloadId);
    expect(reopenedAgents["hook:pr-review"]).toBeUndefined();
    await wlBridgeA.cleanup();
    await wlBridgeB.cleanup();
    await wlBridgeBuild.cleanup();
    await wlBridgeMax.cleanup();
  });
});

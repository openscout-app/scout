import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  createDaemonOciEgressSidecar,
  isAllowedProxiedHostEnvVar,
  loadDaemonSandboxSidecarSettings,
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

    // Rejects leading-dash flag injection in image ref.
    writeFileSync(cfgPath, JSON.stringify({ sandbox: { egressSidecarImage: "--privileged" } }));
    expect(loadDaemonSandboxSidecarSettings({ configPath: cfgPath, env: {} })).toBeUndefined();

    // Malformed JSON fails closed.
    writeFileSync(cfgPath, "{not-json");
    expect(loadDaemonSandboxSidecarSettings({ configPath: cfgPath, env: {} })).toBeUndefined();
  });

  test("isAllowedProxiedHostEnvVar blocks Scout-internal and host credential env vars while allowing explicit API key vars", () => {
    expect(isAllowedProxiedHostEnvVar("ANTHROPIC_API_KEY")).toBe(true);
    expect(isAllowedProxiedHostEnvVar("OPENAI_API_KEY")).toBe(true);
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

    await bridge.cleanup();
    expect(existsSync(bridge.hostSocketPath)).toBe(false);
    expect(existsSync(leaseDir)).toBe(false);
  });
});

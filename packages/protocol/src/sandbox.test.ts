import { describe, expect, test } from "bun:test";
import {
  defaultSandboxTalkbackScope,
  flagSensitiveSandboxPaths,
  isSandboxProviderId,
  matchSandboxRequirements,
  normalizeSandboxEgressHost,
  validateSandboxProfileConfig,
  type SandboxCapabilities,
} from "./sandbox.js";

function enforcedOciCapabilities(overrides: Partial<SandboxCapabilities> = {}): SandboxCapabilities {
  return {
    boundary: { value: "container", enforcement: { level: "container", trust: "enforced" } },
    sharedKernelWithHost: false,
    filesystem: {
      value: "copy_in",
      hostPathsVisible: [],
      enforcement: { level: "container", trust: "enforced" },
    },
    network: {
      value: "egress_allowlist",
      hostLoopbackReachable: false,
      lanReachable: false,
      tailnetReachable: false,
      egressAllow: ["api.anthropic.com"],
      enforcement: { level: "container", trust: "enforced" },
    },
    credentials: {
      value: ["proxied"],
      exposures: [],
      enforcement: { level: "broker_native", trust: "enforced" },
    },
    gui: "none",
    persistence: "ephemeral",
    platforms: ["linux/arm64"],
    ports: true,
    snapshots: false,
    startup: "seconds",
    ...overrides,
  };
}

describe("sandbox protocol helpers", () => {
  test("recognizes valid provider IDs", () => {
    expect(isSandboxProviderId("host")).toBe(true);
    expect(isSandboxProviderId("oci")).toBe(true);
    expect(isSandboxProviderId("apple-container")).toBe(true);
    expect(isSandboxProviderId("tart")).toBe(true);
    expect(isSandboxProviderId("docker")).toBe(false);
  });

  test("matches enforced capabilities against requirements", () => {
    const caps = enforcedOciCapabilities();
    expect(matchSandboxRequirements(caps, {
      boundary: ["container", "vm"],
      network: "egress_allowlist",
      hostLoopbackReachable: false,
      credentials: ["proxied", "sandbox_signin"],
    })).toEqual({ ok: true, unmet: [] });
  });

  test("rejects declared or advisory claims when a hard requirement is specified", () => {
    const caps = enforcedOciCapabilities({
      network: {
        value: "egress_allowlist",
        hostLoopbackReachable: false,
        lanReachable: false,
        tailnetReachable: false,
        enforcement: { level: "advisory", trust: "declared" },
      },
    });
    expect(matchSandboxRequirements(caps, {
      network: "egress_allowlist",
      hostLoopbackReachable: false,
    })).toEqual({ ok: false, unmet: ["network", "hostLoopbackReachable"] });
  });

  test("rejects open network or host loopback reachability when restricted", () => {
    const caps = enforcedOciCapabilities({
      network: {
        value: "open",
        hostLoopbackReachable: true,
        lanReachable: true,
        tailnetReachable: true,
        enforcement: { level: "container", trust: "enforced" },
      },
    });
    expect(matchSandboxRequirements(caps, {
      network: "egress_allowlist",
      hostLoopbackReachable: false,
    })).toEqual({ ok: false, unmet: ["network", "hostLoopbackReachable"] });
  });

  test("flags hook and script paths modified in sandbox commits", () => {
    expect(flagSensitiveSandboxPaths([
      "src/index.ts",
      ".husky/pre-commit",
      "packages/web/package.json",
      ".github/workflows/ci.yml",
      "README.md",
      "Makefile",
    ])).toEqual([
      ".github/workflows/ci.yml",
      ".husky/pre-commit",
      "Makefile",
      "packages/web/package.json",
    ]);
  });

  test("omits request scope from default sandbox talk-back credentials", () => {
    expect(defaultSandboxTalkbackScope()).toEqual(["message", "read-own"]);
    expect(defaultSandboxTalkbackScope(true)).toEqual(["message", "read-own", "request"]);
  });

  test("validates egress allowlist hostnames and refuses local, private, or wildcard targets", () => {
    expect(normalizeSandboxEgressHost("api.anthropic.com")).toEqual({ host: "api.anthropic.com" });
    expect(normalizeSandboxEgressHost("registry.npmjs.org:443")).toEqual({ host: "registry.npmjs.org", port: 443 });
    expect(normalizeSandboxEgressHost("*.anthropic.com")).toBeNull();
    expect(normalizeSandboxEgressHost("host.docker.internal")).toBeNull();
    expect(normalizeSandboxEgressHost("host.internal")).toBeNull();
    expect(normalizeSandboxEgressHost("localhost")).toBeNull();
    expect(normalizeSandboxEgressHost("127.0.0.1")).toBeNull();
    expect(normalizeSandboxEgressHost("100.64.0.1")).toBeNull();
    expect(normalizeSandboxEgressHost("https://api.anthropic.com")).toBeNull();
  });

  test("validates proxiedRoutes for header and WAG modes while refusing inline secrets and private origins", () => {
    const valid = validateSandboxProfileConfig({
      provider: "oci",
      image: "ghcr.io/openscout/sandbox@sha256:abc",
      network: "egress_allowlist",
      egress: ["api.anthropic.com", "registry.npmjs.org"],
      credentialMode: "proxied",
      proxiedRoutes: [
        {
          id: "anthropic",
          upstreamOrigin: "https://api.anthropic.com",
          baseUrlEnvVar: "ANTHROPIC_BASE_URL",
          auth: { mode: "header", headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY" },
        },
        {
          id: "mcp-datadog",
          upstreamOrigin: "https://mcp.datadoghq.com",
          baseUrlEnvVar: "DATADOG_MCP_URL",
          auth: {
            mode: "wag",
            audience: "https://mcp.datadoghq.com",
            tokenEndpoint: "https://mcp.datadoghq.com/oauth/token",
            resource: "https://mcp.datadoghq.com",
            scope: "mcp:read",
          },
        },
      ],
    });
    expect(valid.ok).toBe(true);

    // Inline secret field refused
    const inlineSecret = validateSandboxProfileConfig({
      provider: "oci",
      network: "egress_allowlist",
      credentialMode: "proxied",
      proxiedRoutes: [
        {
          id: "anthropic",
          upstreamOrigin: "https://api.anthropic.com",
          auth: { mode: "header", headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY", secret: "sk-ant-123" },
        },
      ],
    });
    expect(inlineSecret.ok).toBe(false);

    // Mismatched network / credentialMode with proxiedRoutes refused
    expect(
      validateSandboxProfileConfig({
        provider: "oci",
        network: "open",
        credentialMode: "none",
        proxiedRoutes: [
          {
            id: "anthropic",
            upstreamOrigin: "https://api.anthropic.com",
            auth: { mode: "header", headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY" },
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateSandboxProfileConfig({
        provider: "oci",
        network: "egress_allowlist",
        credentialMode: "proxied",
      }).ok,
    ).toBe(false);

    // Malformed WAG scope returns { ok: false } cleanly without throwing
    const badWagScope = validateSandboxProfileConfig({
      provider: "oci",
      network: "egress_allowlist",
      credentialMode: "proxied",
      proxiedRoutes: [
        {
          id: "mcp",
          upstreamOrigin: "https://mcp.datadoghq.com",
          auth: {
            mode: "wag",
            audience: "https://mcp.datadoghq.com",
            tokenEndpoint: "https://mcp.datadoghq.com/oauth/token",
            scope: 'bad"scope',
          },
        },
      ],
    });
    expect(badWagScope.ok).toBe(false);

    // Private/loopback upstreamOrigin refused
    const privateOrigin = validateSandboxProfileConfig({
      provider: "oci",
      network: "egress_allowlist",
      credentialMode: "proxied",
      proxiedRoutes: [
        {
          id: "local",
          upstreamOrigin: "https://127.0.0.1:43110",
          auth: { mode: "header", headerName: "x-api-key", envVar: "FOO" },
        },
      ],
    });
    expect(privateOrigin.ok).toBe(false);

    // Reserved baseUrlEnvVar refused
    const reservedEnv = validateSandboxProfileConfig({
      provider: "oci",
      network: "egress_allowlist",
      credentialMode: "proxied",
      proxiedRoutes: [
        {
          id: "bad-env",
          upstreamOrigin: "https://api.anthropic.com",
          baseUrlEnvVar: "LD_PRELOAD",
          auth: { mode: "header", headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY" },
        },
      ],
    });
    expect(reservedEnv.ok).toBe(false);
  });

  test("enforces executionMode and workload slug rules on sandbox profiles", () => {
    const validWorkload = validateSandboxProfileConfig({
      provider: "oci",
      network: "egress_allowlist",
      credentialMode: "proxied",
      executionMode: "workload",
      workload: "hook:pr-review",
      proxiedRoutes: [
        {
          id: "mcp",
          upstreamOrigin: "https://mcp.openscout.app",
          auth: {
            mode: "wag",
            audience: "https://mcp.openscout.app",
            tokenEndpoint: "https://mcp.openscout.app/oauth/token",
            scope: "mcp:core",
          },
        },
      ],
    });
    expect(validWorkload.ok).toBe(true);

    // WAG routes cannot be marked executionMode='work'
    const wagOnWork = validateSandboxProfileConfig({
      provider: "oci",
      network: "egress_allowlist",
      credentialMode: "proxied",
      executionMode: "work",
      proxiedRoutes: [
        {
          id: "mcp",
          upstreamOrigin: "https://mcp.openscout.app",
          auth: {
            mode: "wag",
            audience: "https://mcp.openscout.app",
            tokenEndpoint: "https://mcp.openscout.app/oauth/token",
          },
        },
      ],
    });
    expect(wagOnWork.ok).toBe(false);

    // executionMode='work' cannot carry a workload slug
    const workWithSlug = validateSandboxProfileConfig({
      provider: "oci",
      network: "none",
      executionMode: "work",
      workload: "hook:pr-review",
    });
    expect(workWithSlug.ok).toBe(false);

    // Invalid workload slug (traversal) refused
    const badSlug = validateSandboxProfileConfig({
      provider: "oci",
      network: "none",
      executionMode: "workload",
      workload: "../escape",
    });
    expect(badSlug.ok).toBe(false);
  });
});

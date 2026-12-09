import { describe, expect, test } from "bun:test";
import {
  defaultSandboxTalkbackScope,
  flagSensitiveSandboxPaths,
  isSandboxProviderId,
  matchSandboxRequirements,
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
});

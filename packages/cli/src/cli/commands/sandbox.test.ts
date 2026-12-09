import { describe, expect, test } from "bun:test";
import { HostSandboxProvider, OciSandboxProvider, SandboxManager } from "@openscout/runtime";
import { runSandboxCommand } from "./sandbox.ts";
import type { ScoutCommandContext } from "../context.ts";

function makeTestContext(json = false) {
  const lines: string[] = [];
  let lastValue: unknown;
  const ctx = {
    cwd: process.cwd(),
    env: { ...process.env },
    isTty: false,
    json,
    stdout: (text: string) => lines.push(text),
    stderr: (text: string) => lines.push(text),
    output: {
      writeText: (text: string) => lines.push(text),
      writeValue: <T>(value: T, render: (v: T) => string) => {
        lastValue = value;
        lines.push(json ? JSON.stringify(value) : render(value));
      },
    },
  } as unknown as ScoutCommandContext;
  return { ctx, lines, getLastValue: () => lastValue };
}

describe("scout sandbox CLI", () => {
  test("doctor outputs provider availability and context reason", async () => {
    const fakeOci = new OciSandboxProvider({
      defaultContext: "orbstack",
      runCommand: async () => ({ stdout: "", stderr: "docker context 'orbstack' not running", exitCode: 1 }),
    });
    const manager = new SandboxManager({
      ownerNodeId: "node-test",
      providers: [new HostSandboxProvider(), fakeOci],
    });
    const { ctx, lines, getLastValue } = makeTestContext(false);
    await runSandboxCommand(ctx, ["doctor"], manager);
    expect(lines.join("\n")).toContain("host");
    expect(lines.join("\n")).toContain("oci");
    expect(lines.join("\n")).toContain("orbstack");
    expect(Array.isArray(getLastValue())).toBe(true);
  });

  test("describe renders enforced and declared OCI capability claims honestly", async () => {
    const fakeOci = new OciSandboxProvider({
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async () => ({ stdout: "27.4.0|orbstack\n", stderr: "", exitCode: 0 }),
    });
    const manager = new SandboxManager({
      ownerNodeId: "node-test",
      providers: [fakeOci],
      profiles: {
        "linux-none": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "none",
          credentialMode: "sandbox_signin",
        },
        "linux-egress": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "egress_allowlist",
          egress: ["api.anthropic.com"],
          credentialMode: "proxied",
          // Since #515 a proxied profile must name at least one route, or the
          // manager drops it as invalid.
          proxiedRoutes: [
            {
              id: "anthropic",
              upstreamOrigin: "https://api.anthropic.com",
              auth: { mode: "header", headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY" },
            },
          ],
        },
      },
    });
    const { ctx, lines } = makeTestContext(false);
    await runSandboxCommand(ctx, ["describe", "linux-none"], manager);
    const out = lines.join("\n");
    expect(out).toContain("Boundary: container [container/enforced]");
    expect(out).toContain("Network: none [enforced] (hostLoopback=false");
    expect(out).toContain("Credentials: sandbox_signin [enforced]");

    const second = makeTestContext(false);
    await runSandboxCommand(second.ctx, ["describe", "linux-egress"], manager);
    const out2 = second.lines.join("\n");
    expect(out2).toContain("Network: egress_allowlist [declared]");
    expect(out2).toContain("Credentials: proxied [declared]");
  });

  test("reclaim --dry-run succeeds cleanly with zero orphans", async () => {
    const manager = new SandboxManager({
      ownerNodeId: "node-test",
      providers: [new HostSandboxProvider()],
    });
    const { ctx, lines } = makeTestContext(false);
    await runSandboxCommand(ctx, ["reclaim", "--dry-run"], manager);
    expect(lines.join("\n")).toContain("Dry run: no orphaned or expired sandbox resources found.");
  });
});

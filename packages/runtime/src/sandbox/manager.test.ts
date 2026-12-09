import { describe, expect, test } from "bun:test";
import { SANDBOX_LABEL_KEYS } from "@openscout/protocol";
import { createDefaultSandboxLease, SandboxManager, SandboxPolicyError } from "./manager.js";
import { HostSandboxProvider } from "./providers/host.js";
import { OciSandboxProvider, type OciCommandRunner } from "./providers/oci.js";
import { SandboxLeaseStore } from "./store.js";

function makeFakeOci(options: {
  running: boolean;
  containers?: Array<{ id: string; state: string; leaseId: string; nodeId: string; gen?: number }>;
  onCommand?: (args: readonly string[]) => void;
}): OciSandboxProvider {
  const runner: OciCommandRunner = async (_binary, args) => {
    options.onCommand?.(args);
    if (args.includes("version")) {
      if (!options.running) {
        return { stdout: "", stderr: "docker context 'orbstack' not running", exitCode: 1 };
      }
      return { stdout: "27.4.0|orbstack\n", stderr: "", exitCode: 0 };
    }
    if (args.includes("ps")) {
      const lines = (options.containers ?? []).map(
        (c) =>
          `${c.id}\t${c.state}\t${SANDBOX_LABEL_KEYS.lease}=${c.leaseId},${SANDBOX_LABEL_KEYS.node}=${c.nodeId},${SANDBOX_LABEL_KEYS.generation}=${c.gen ?? 1},${SANDBOX_LABEL_KEYS.profile}=linux-clean`,
      );
      return { stdout: lines.join("\n"), stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  return new OciSandboxProvider({
    binary: "docker",
    defaultContext: "orbstack",
    hostPlatform: "darwin",
    hostArch: "arm64",
    runCommand: runner,
  });
}

describe("SandboxManager", () => {
  test("doctor reports stopped OCI engine honestly with context reason", async () => {
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [new HostSandboxProvider(), makeFakeOci({ running: false })],
    });
    const report = await manager.doctor();
    const oci = report.find((entry) => entry.id === "oci");
    expect(oci?.available).toBe(false);
    expect(oci?.reason).toContain("orbstack");
  });

  test("fails closed when a requested sandbox engine is unavailable", async () => {
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [new HostSandboxProvider(), makeFakeOci({ running: false })],
      profiles: {
        "linux-clean": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "egress_allowlist",
          egress: ["api.anthropic.com"],
        },
      },
    });
    await expect(
      manager.resolveAndValidate({ askSandbox: { profile: "linux-clean" } }),
    ).rejects.toMatchObject({ code: "sandbox_unavailable" });
  });

  test("refuses unmet requirements and enforces tighten-only opt-out", async () => {
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [new HostSandboxProvider(), makeFakeOci({ running: true })],
      profiles: {
        "linux-open": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "open",
        },
        "linux-clean": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "egress_allowlist",
          egress: ["api.anthropic.com"],
          credentialMode: "proxied",
        },
      },
    });

    await expect(
      manager.resolveAndValidate({
        askSandbox: {
          profile: "linux-open",
          require: { network: "egress_allowlist", hostLoopbackReachable: false },
        },
      }),
    ).rejects.toMatchObject({
      code: "sandbox_requirement_unmet",
      unmetFields: ["network", "hostLoopbackReachable"],
    });

    // Unverified opt-out refused when agent requires sandbox.
    await expect(
      manager.resolveAndValidate({
        agentSandbox: { profile: "linux-clean" },
        askSandbox: { profile: "none" },
        verifiedOperator: false,
      }),
    ).rejects.toThrow(SandboxPolicyError);

    // Verified operator may opt out explicitly.
    const allowed = await manager.resolveAndValidate({
      agentSandbox: { profile: "linux-clean" },
      askSandbox: { profile: "none" },
      verifiedOperator: true,
    });
    expect(allowed).toEqual({ mode: "host" });

    // Clean profile satisfies strict requirements.
    const valid = await manager.resolveAndValidate({
      askSandbox: {
        profile: "linux-clean",
        require: {
          boundary: ["container", "vm"],
          network: "egress_allowlist",
          hostLoopbackReachable: false,
          credentials: ["proxied", "sandbox_signin"],
        },
      },
    });
    expect(valid.mode).toBe("sandboxed");
  });

  test("reclaim destroys clean expired containers, preserves dirty ones, and marks missing leases lost", async () => {
    const store = new SandboxLeaseStore(":memory:");
    const commands: string[] = [];
    const oci = makeFakeOci({
      running: true,
      containers: [
        { id: "ctr-clean", state: "running", leaseId: "lease-clean", nodeId: "node-1" },
        { id: "ctr-dirty", state: "running", leaseId: "lease-dirty", nodeId: "node-1" },
      ],
      onCommand: (args) => commands.push(args.join(" ")),
    });

    try {
      const declared = await oci.describe({
        leaseId: "preview",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-clean",
        config: { provider: "oci", network: "egress_allowlist" },
      });

      const mk = (leaseId: string, resourceId: string, createdAt: number) => {
        const lease = createDefaultSandboxLease({
          leaseId,
          provider: "oci",
          profile: "linux-clean",
          ownerNodeId: "node-1",
          declared,
          baseCommit: "abc",
          branch: "scout/reviewer",
          config: { provider: "oci", idleTtlMs: 1_000, maxLifetimeMs: 2_000 },
          now: createdAt,
        });
        lease.state = "running";
        lease.resourceId = resourceId;
        store.create(lease);
      };

      mk("lease-clean", "ctr-clean", 1_000);
      mk("lease-dirty", "ctr-dirty", 1_000);
      mk("lease-missing", "ctr-gone", 5_000);

      const manager = new SandboxManager({
        ownerNodeId: "node-1",
        store,
        providers: [oci],
        now: () => 5_500,
        inspectDirty: async (_provider, resource) => resource.resourceId === "ctr-dirty",
      });

      // Dry run previews all three actions without mutating DB or destroying containers.
      const preview = await manager.reclaim({ dryRun: true });
      expect(preview.applied).toBe(0);
      expect(preview.candidates.map((c) => `${c.action}:${c.leaseId}`).sort()).toEqual([
        "destroy_clean:lease-clean",
        "mark_lost:lease-missing",
        "preserve_dirty:lease-dirty",
      ]);
      expect(store.get("lease-clean")?.state).toBe("running");

      // Actual reclaim destroys clean, preserves dirty, marks missing lost.
      const applied = await manager.reclaim({ dryRun: false });
      expect(applied.applied).toBe(3);
      expect(store.get("lease-clean")?.state).toBe("released");
      expect(store.get("lease-dirty")?.state).toBe("orphaned_with_changes");
      expect(store.get("lease-missing")?.state).toBe("lost");
      expect(commands.some((cmd) => cmd.includes("rm -f -v ctr-clean"))).toBe(true);
      expect(commands.some((cmd) => cmd.includes("rm") && cmd.includes("ctr-dirty"))).toBe(false);
    } finally {
      store.close();
    }
  });
});

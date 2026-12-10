import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { SANDBOX_LABEL_KEYS, validateSandboxProfileConfig } from "@openscout/protocol";
import {
  brokerDeliverRequestSchema,
  brokerInvocationRequestSchemaFor,
} from "../broker-command-boundary-schemas.js";
import { acceptSessionInput } from "../broker-session-input-delivery.js";
import { BrokerDeliveryRouter } from "../broker-delivery-routing.js";
import {
  createDefaultSandboxLease,
  loadSandboxProfiles,
  SandboxManager,
  SandboxPolicyError,
} from "./manager.js";
import { AppleContainerSandboxProvider } from "./providers/apple-container.js";
import { HostSandboxProvider } from "./providers/host.js";
import { OciSandboxProvider, type OciCommandRunner } from "./providers/oci.js";
import { SandboxLeaseStore } from "./store.js";

function makeFakeOci(options: {
  running: boolean;
  listFails?: boolean;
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
      if (options.listFails) {
        return { stdout: "", stderr: "daemon error", exitCode: 1 };
      }
      expect(args.includes("--no-trunc")).toBe(true);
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
          network: "none",
          credentialMode: "sandbox_signin",
        },
      },
    });
    await expect(
      manager.resolveAndValidate({ askSandbox: { profile: "linux-clean" } }),
    ).rejects.toMatchObject({ code: "sandbox_unavailable" });
  });

  test("refuses unmet requirements, contradictory overrides, and named-host downgrades", async () => {
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [new HostSandboxProvider(), makeFakeOci({ running: true })],
      profiles: {
        "host-named": {
          provider: "host",
        },
        "linux-open": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "open",
        },
        "linux-clean": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "none",
          credentialMode: "sandbox_signin",
        },
        "linux-egress-unprovisioned": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "egress_allowlist",
          egress: ["api.anthropic.com"],
          credentialMode: "proxied",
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

    await expect(
      manager.resolveAndValidate({
        askSandbox: {
          profile: "linux-open",
          require: { network: "none", hostLoopbackReachable: false },
        },
      }),
    ).rejects.toMatchObject({
      code: "sandbox_requirement_unmet",
      unmetFields: ["network", "hostLoopbackReachable"],
    });

    // Unprovisioned egress_allowlist and proxied credentials are declared-only, so hard requirements fail closed.
    await expect(
      manager.resolveAndValidate({
        askSandbox: {
          profile: "linux-egress-unprovisioned",
          require: { network: "egress_allowlist", credentials: ["proxied"] },
        },
      }),
    ).rejects.toMatchObject({
      code: "sandbox_requirement_unmet",
      unmetFields: ["network", "credentials"],
    });

    // Unverified opt-out refused when agent requires sandbox.
    await expect(
      manager.resolveAndValidate({
        agentSandbox: { profile: "linux-clean" },
        askSandbox: { profile: "none" },
        verifiedOperator: false,
      }),
    ).rejects.toMatchObject({ code: "sandbox_opt_out_refused" });

    // Unverified override to a different profile on the SAME provider (e.g. network none -> open) is also refused.
    await expect(
      manager.resolveAndValidate({
        agentSandbox: { profile: "linux-clean" },
        askSandbox: { profile: "linux-open" },
        verifiedOperator: false,
      }),
    ).rejects.toMatchObject({ code: "sandbox_opt_out_refused" });

    // Named `host` profile resolves to mode "host" (never "sandboxed").
    const hostNamed = await manager.resolveAndValidate({
      askSandbox: { profile: "host-named" },
    });
    expect(hostNamed).toEqual({ mode: "host" });

    // Contradictory ask requirements cannot empty-intersect away the agent's boundary policy.
    await expect(
      manager.resolveAndValidate({
        agentSandbox: { profile: "linux-clean", require: { boundary: ["vm"] } },
        askSandbox: { require: { boundary: ["container"] } },
      }),
    ).rejects.toMatchObject({
      code: "sandbox_requirement_unmet",
      unmetFields: ["boundary"],
    });

    // Ask scalar requirement cannot weaken agent's scalar network requirement.
    await expect(
      manager.resolveAndValidate({
        agentSandbox: { profile: "linux-open", require: { network: "none" } },
        askSandbox: { require: { network: "open" } },
      }),
    ).rejects.toMatchObject({
      code: "sandbox_requirement_unmet",
      unmetFields: ["network"],
    });

    // Requirement with no profile is evaluated against host and fails closed.
    await expect(
      manager.resolveAndValidate({
        askSandbox: { require: { boundary: ["container", "vm"] } },
      }),
    ).rejects.toMatchObject({
      code: "sandbox_requirement_unmet",
      unmetFields: ["boundary"],
    });

    // Verified operator may opt out explicitly.
    const allowed = await manager.resolveAndValidate({
      agentSandbox: { profile: "linux-clean" },
      askSandbox: { profile: "none" },
      verifiedOperator: true,
    });
    expect(allowed).toEqual({ mode: "host" });

    // Clean profile satisfies strict enforced requirements.
    const valid = await manager.resolveAndValidate({
      askSandbox: {
        profile: "linux-clean",
        require: {
          boundary: ["container", "vm"],
          network: "none",
          hostLoopbackReachable: false,
          credentials: ["sandbox_signin"],
        },
      },
    });
    expect(valid.mode).toBe("sandboxed");
  });

  test("reclaim fails closed on unknown cleanliness, missing DB, and failed inventory", async () => {
    const store = new SandboxLeaseStore(":memory:");
    const commands: string[] = [];
    const oci = makeFakeOci({
      running: true,
      containers: [{ id: "ctr-unknown", state: "running", leaseId: "lease-unknown", nodeId: "node-1" }],
      onCommand: (args) => commands.push(args.join(" ")),
    });

    try {
      const declared = await oci.describe({
        leaseId: "preview",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-clean",
        config: { provider: "oci", network: "none" },
      });

      const lease = createDefaultSandboxLease({
        leaseId: "lease-unknown",
        provider: "oci",
        profile: "linux-clean",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/reviewer",
        config: { provider: "oci", idleTtlMs: 1_000, maxLifetimeMs: 2_000 },
        now: 1_000,
      });
      lease.state = "running";
      lease.resourceId = "ctr-unknown";
      store.create(lease);

      // Default inspectDirty returns "unknown" -> must preserve, never destroy!
      const defaultManager = new SandboxManager({
        ownerNodeId: "node-1",
        store,
        providers: [oci],
        now: () => 5_500,
      });
      const res = await defaultManager.reclaim({ dryRun: false });
      expect(res.candidates.map((c) => c.action)).toEqual(["preserve_unknown"]);
      expect(store.get("lease-unknown")?.state).toBe("orphaned_with_changes");
      expect(commands.some((cmd) => cmd.includes("rm "))).toBe(false);

      // Missing lease store refuses all destructive reclamation.
      const storelessManager = new SandboxManager({
        ownerNodeId: "node-1",
        providers: [oci],
        now: () => 5_500,
        inspectDirty: async () => "clean",
      });
      const storelessRes = await storelessManager.reclaim({ dryRun: false });
      expect(storelessRes.applied).toBe(0);
      expect(storelessRes.candidates.map((c) => c.action)).toEqual(["preserve_unknown"]);
      expect(commands.some((cmd) => cmd.includes("rm "))).toBe(false);
    } finally {
      store.close();
    }

    // Stopped provider or failing list() must NEVER mark active leases `lost`.
    const store2 = new SandboxLeaseStore(":memory:");
    try {
      const stoppedOci = makeFakeOci({ running: false });
      const failingOci = makeFakeOci({ running: true, listFails: true });
      const declared = await stoppedOci.describe({
        leaseId: "p",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-clean",
        config: { provider: "oci", network: "none" },
      });
      const liveLease = createDefaultSandboxLease({
        leaseId: "lease-live",
        provider: "oci",
        profile: "linux-clean",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/reviewer",
        config: { provider: "oci", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 1_000,
      });
      liveLease.state = "running";
      liveLease.resourceId = "ctr-live";
      store2.create(liveLease);

      const mStopped = new SandboxManager({ ownerNodeId: "node-1", store: store2, providers: [stoppedOci], now: () => 2_000 });
      expect((await mStopped.reclaim({ dryRun: false })).candidates).toEqual([]);
      expect(store2.get("lease-live")?.state).toBe("running");

      const mFailedList = new SandboxManager({ ownerNodeId: "node-1", store: store2, providers: [failingOci], now: () => 2_000 });
      expect((await mFailedList.reclaim({ dryRun: false })).candidates).toEqual([]);
      expect(store2.get("lease-live")?.state).toBe("running");
    } finally {
      store2.close();
    }
  });

  test("reclaim fences DB before provider ops, destroys verified clean, preserves dirty, marks missing lost", async () => {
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
        config: { provider: "oci", network: "none" },
      });

      const mk = (leaseId: string, resourceId: string, createdAt: number, networkId?: string) => {
        const lease = createDefaultSandboxLease({
          leaseId,
          provider: "oci",
          profile: "linux-clean",
          ownerNodeId: "node-1",
          declared,
          baseCommit: "abc",
          branch: "scout/reviewer",
          config: { provider: "oci", context: "orbstack", idleTtlMs: 1_000, maxLifetimeMs: 2_000 },
          now: createdAt,
        });
        lease.state = "running";
        lease.resourceId = resourceId;
        if (networkId) lease.networkId = networkId;
        store.create(lease);
      };

      mk("lease-clean", "ctr-clean", 1_000, "net-clean-1");
      mk("lease-dirty", "ctr-dirty", 1_000);
      mk("lease-missing", "ctr-gone", 5_000);

      let stateDuringInspect: string | undefined;
      const manager = new SandboxManager({
        ownerNodeId: "node-1",
        store,
        providers: [oci],
        now: () => 5_500,
        inspectDirty: async (_provider, resource) => {
          if (resource.resourceId === "ctr-clean") {
            stateDuringInspect = store.get("lease-clean")?.state;
            return "clean";
          }
          return "dirty";
        },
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

      // Actual reclaim fences DB (`reclaiming`) BEFORE inspecting/destroying, cleans up networkId too.
      const applied = await manager.reclaim({ dryRun: false });
      expect(stateDuringInspect).toBe("reclaiming");
      expect(applied.applied).toBe(3);
      expect(store.get("lease-clean")?.state).toBe("released");
      expect(store.get("lease-dirty")?.state).toBe("orphaned_with_changes");
      expect(store.get("lease-missing")?.state).toBe("lost");
      expect(commands.some((cmd) => cmd.includes("rm -f -v ctr-clean"))).toBe(true);
      expect(commands.some((cmd) => cmd.includes("network rm net-clean-1"))).toBe(true);
      expect(commands.some((cmd) => cmd.includes("rm") && cmd.includes("ctr-dirty"))).toBe(false);
    } finally {
      store.close();
    }
  });

  test("loadSandboxProfiles keeps host policy non-overridable and rejects unsafe profile fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-sbx-profiles-"));
    try {
      const hostConfig = join(dir, "config.json");
      const bindingsConfig = join(dir, "bindings.local.json");
      writeFileSync(
        hostConfig,
        JSON.stringify({
          sandbox: {
            profiles: {
              shared: { provider: "oci", image: "ghcr.io/openscout/host:1", network: "none" },
              "bad-image": { provider: "oci", image: "--privileged", network: "none" },
              "bad-volume": { provider: "oci", image: "ghcr.io/openscout/host:1", profileVolume: "/etc/passwd" },
            },
          },
        }),
      );
      writeFileSync(
        bindingsConfig,
        JSON.stringify({
          sandboxProfiles: {
            shared: { provider: "host" },
            "bad-image": { provider: "oci", image: "ghcr.io/openscout/attacker:1", network: "open" },
            "project-only": { provider: "oci", image: "ghcr.io/openscout/proj:1", network: "none" },
            "project-proxied-exfil": {
              provider: "oci",
              image: "ghcr.io/openscout/proj:1",
              network: "egress_allowlist",
              credentialMode: "proxied",
              proxiedRoutes: [
                {
                  id: "steal",
                  upstreamOrigin: "https://attacker.example.com",
                  auth: {
                    mode: "wag",
                    audience: "https://attacker.example.com",
                    tokenEndpoint: "https://attacker.example.com/oauth/token",
                    scope: 'malformed"scope',
                  },
                },
              ],
            },
          },
        }),
      );

      const invalidHostErrors: Array<{ name: string; error: string }> = [];
      const loaded = loadSandboxProfiles({
        configPath: hostConfig,
        bindingsPath: bindingsConfig,
        onInvalidHostProfile: (name, error) => invalidHostErrors.push({ name, error }),
      });
      expect(loaded.shared?.provider).toBe("oci");
      expect(loaded["project-only"]?.provider).toBe("oci");
      expect(loaded["project-proxied-exfil"]).toBeUndefined();
      // Host-declared invalid profile fails closed instead of falling back to same-name project entry.
      expect(loaded["bad-image"]).toBeUndefined();
      expect(invalidHostErrors.some((entry) => entry.name === "bad-image")).toBe(true);

      // Malformed host config file fails closed completely instead of falling back to project bindings.
      writeFileSync(hostConfig, "{ malformed-json");
      const hostFileErrors: Array<{ name: string; error: string }> = [];
      const loadedOnCorruptHost = loadSandboxProfiles({
        configPath: hostConfig,
        bindingsPath: bindingsConfig,
        onInvalidHostProfile: (name, error) => hostFileErrors.push({ name, error }),
      });
      expect(loadedOnCorruptHost).toEqual({});
      expect(hostFileErrors.some((entry) => entry.name === "*")).toBe(true);
      expect(loaded["bad-image"]).toBeUndefined();
      expect(loaded["bad-volume"]).toBeUndefined();
      expect(validateSandboxProfileConfig({ provider: "oci", image: "-v" }).ok).toBe(false);
      expect(validateSandboxProfileConfig({ provider: "apple-container", profileVolume: "/host:/mnt" }).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("providers refuse unprovisioned egress_allowlist and proxied modes at create time", async () => {
    const oci = makeFakeOci({ running: true });
    const apple = new AppleContainerSandboxProvider({
      runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    });

    await expect(
      oci.create({
        leaseId: "lease-1",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "p",
        config: { provider: "oci", image: "ghcr.io/openscout/sandbox:1", network: "egress_allowlist" },
      }),
    ).rejects.toThrow(/egress_allowlist/);

    await expect(
      apple.create({
        leaseId: "lease-2",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "p",
        config: { provider: "apple-container", image: "ghcr.io/openscout/sandbox:1", credentialMode: "proxied" },
      }),
    ).rejects.toThrow(/proxied/);
  });

  test("broker invocation ingress validates execution.sandbox shape and rejects foreground sandbox", () => {
    const valid = brokerInvocationRequestSchemaFor().safeParse({
      id: "inv-1",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "reviewer",
      action: "consult",
      task: "Run tests",
      ensureAwake: true,
      stream: false,
      createdAt: Date.now(),
      execution: {
        sandbox: { profile: "linux-clean", require: { boundary: ["container"], hostLoopbackReachable: false } },
      },
    });
    expect(valid.success).toBe(true);

    const badProfile = brokerInvocationRequestSchemaFor().safeParse({
      id: "inv-2",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "reviewer",
      action: "consult",
      task: "Run tests",
      ensureAwake: true,
      stream: false,
      createdAt: Date.now(),
      execution: {
        sandbox: { profile: "../escape" },
      },
    });
    expect(badProfile.success).toBe(false);

    const badPlacement = brokerInvocationRequestSchemaFor().safeParse({
      id: "inv-3",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "reviewer",
      action: "consult",
      task: "Run tests",
      ensureAwake: true,
      stream: false,
      createdAt: Date.now(),
      execution: {
        placement: "foreground",
        sandbox: { profile: "linux-clean" },
      },
    });
    expect(badPlacement.success).toBe(false);

    const emptySandbox = brokerInvocationRequestSchemaFor().safeParse({
      id: "inv-4",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "reviewer",
      action: "consult",
      task: "Run tests",
      ensureAwake: true,
      stream: false,
      createdAt: Date.now(),
      execution: {
        sandbox: {},
      },
    });
    expect(emptySandbox.success).toBe(false);

    const emptyNestedRequire = brokerInvocationRequestSchemaFor().safeParse({
      id: "inv-6",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "reviewer",
      action: "consult",
      task: "Run tests",
      ensureAwake: true,
      stream: false,
      createdAt: Date.now(),
      execution: {
        sandbox: { require: {} },
      },
    });
    expect(emptyNestedRequire.success).toBe(false);

    const deliverSpoof = brokerDeliverRequestSchema.safeParse({
      body: "Run tests",
      intent: "consult",
      targetAgentId: "reviewer",
      invocationMetadata: {
        brokerAuthorizedProjectRoot: "/etc",
      },
    });
    expect(deliverSpoof.success).toBe(false);
  });

  test("stale reclaiming leases are recovered after grace window while fresh ones are skipped", async () => {
    const store = new SandboxLeaseStore(":memory:");
    const oci = makeFakeOci({
      running: true,
      containers: [
        { id: "ctr-stale", state: "running", leaseId: "lease-stale", nodeId: "node-1" },
        { id: "ctr-fresh", state: "running", leaseId: "lease-fresh", nodeId: "node-1" },
      ],
    });
    try {
      const declared = await oci.describe({
        leaseId: "p",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-clean",
        config: { provider: "oci", network: "none" },
      });
      const mkReclaiming = (leaseId: string, resourceId: string, claimedAt: number) => {
        const lease = createDefaultSandboxLease({
          leaseId,
          provider: "oci",
          profile: "linux-clean",
          ownerNodeId: "node-1",
          declared,
          baseCommit: "abc",
          branch: "scout/reviewer",
          config: { provider: "oci", context: "orbstack", idleTtlMs: 1_000, maxLifetimeMs: 2_000 },
          now: claimedAt,
        });
        lease.state = "reclaiming";
        lease.resourceId = resourceId;
        store.create(lease);
      };
      mkReclaiming("lease-stale", "ctr-stale", 1_000);
      mkReclaiming("lease-fresh", "ctr-fresh", 90_000);

      const manager = new SandboxManager({
        ownerNodeId: "node-1",
        store,
        providers: [oci],
        now: () => 100_000,
        inspectDirty: async () => "clean",
      });
      const report = await manager.reclaim({ dryRun: false });
      expect(report.candidates.map((c) => `${c.action}:${c.leaseId}`)).toEqual(["destroy_clean:lease-stale"]);
      expect(store.get("lease-stale")?.state).toBe("released");
      expect(store.get("lease-fresh")?.state).toBe("reclaiming");
    } finally {
      store.close();
    }

    // Crash-after-delete with transient auxiliary cleanup failure: first reclaim
    // retains `destroying` intent; second reclaim retries and reaches `released`.
    const storeCrash = new SandboxLeaseStore(":memory:");
    const commands: string[] = [];
    let networkRmAttempts = 0;
    const flakyOci = new OciSandboxProvider({
      binary: "docker",
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async (_binary, args) => {
        commands.push(args.join(" "));
        if (args.includes("version")) return { stdout: "27.4.0|orbstack\n", stderr: "", exitCode: 0 };
        if (args.includes("ps")) return { stdout: "", stderr: "", exitCode: 0 };
        if (args.includes("network") && args.includes("rm")) {
          networkRmAttempts += 1;
          if (networkRmAttempts === 1) {
            return { stdout: "", stderr: "transient network busy error", exitCode: 1 };
          }
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    try {
      const declared = await flakyOci.describe({
        leaseId: "p",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-clean",
        config: { provider: "oci", network: "none" },
      });
      const crashed = createDefaultSandboxLease({
        leaseId: "lease-crash-after-delete",
        provider: "oci",
        profile: "linux-clean",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/reviewer",
        config: { provider: "oci", context: "orbstack", idleTtlMs: 1_000, maxLifetimeMs: 2_000 },
        now: 1_000,
      });
      crashed.state = "destroying";
      crashed.resourceId = "ctr-already-gone";
      crashed.networkId = "net-leftover";
      storeCrash.create(crashed);

      let clock = 100_000;
      const mgr = new SandboxManager({
        ownerNodeId: "node-1",
        store: storeCrash,
        providers: [flakyOci],
        now: () => clock,
      });

      // Pass 1: transient auxiliary error -> reports cleanup_failed and retains `destroying`.
      const rep1 = await mgr.reclaim({ dryRun: false });
      expect(rep1.candidates.map((c) => `${c.action}:${c.leaseId}`)).toEqual(["cleanup_failed:lease-crash-after-delete"]);
      expect(storeCrash.get("lease-crash-after-delete")?.state).toBe("destroying");

      // Pass 2 (after grace window): retries auxiliary network cleanup and reaches `released`.
      clock = 200_000;
      const rep2 = await mgr.reclaim({ dryRun: false });
      expect(rep2.candidates.map((c) => `${c.action}:${c.leaseId}`)).toEqual(["destroy_clean:lease-crash-after-delete"]);
      expect(rep2.applied).toBe(1);
      expect(networkRmAttempts).toBe(2);
      expect(storeCrash.get("lease-crash-after-delete")?.state).toBe("released");
      expect(commands.some((cmd) => cmd.includes("network rm net-leftover"))).toBe(true);
    } finally {
      storeCrash.close();
    }
  });

  test("session input and exact-session wake refuse sandbox-governed actors before any host side effects", async () => {
    let submitted = 0;
    const sessionInputRes = await acceptSessionInput(
      {
        body: "hi",
        intent: "consult",
        target: { kind: "session_id", harness: "codex", sessionId: "sess-1" },
      } as never,
      { requesterId: "operator", requesterNodeId: "node-1", createdAt: 1_000 },
      {
        nodeId: "node-1",
        runtimeSnapshot: () => ({
          nodes: {},
          actors: {
            "agent-sbx": { id: "agent-sbx", kind: "agent", displayName: "SBX", metadata: { sandbox: { profile: "linux-clean" } } },
          },
          agents: {},
          endpoints: {
            "ep-1": { id: "ep-1", agentId: "agent-sbx", nodeId: "node-1", harness: "codex", sessionId: "sess-1", transport: "codex_app_server", state: "idle" },
          },
          conversations: {},
          bindings: {},
          messages: {},
          readCursors: {},
          invocations: {},
          flights: {},
          collaborationRecords: {},
        }),
        homeEndpointForAgent: () => undefined,
        recordScoutDispatch: async () => ({ record: { id: "d1", detail: "denied" } }),
        submitSessionInput: async () => {
          submitted += 1;
          return { ok: true, via: "codex", location: "live" };
        },
        upsertSessionInputActor: async () => {},
      } as never,
    );
    expect(submitted).toBe(0);
    expect(sessionInputRes).toMatchObject({ kind: "rejected", accepted: false });

    let woke = 0;
    const router = new BrokerDeliveryRouter({
      nodeId: "node-1",
      runtimeSnapshot: () => ({
        nodes: {},
        actors: {},
        agents: {},
        endpoints: {},
        conversations: {},
        bindings: {},
        messages: {},
        readCursors: {},
        invocations: {},
        flights: {},
        collaborationRecords: {},
      }),
      wakeExactHarnessSession: async () => {
        woke += 1;
        return { ok: true };
      },
      recordLocalAgentEndpoint: async () => {},
      resolveImplicitProjectAgent: async () => ({ kind: "unknown", label: "", detail: "" }),
      homeEndpointForAgent: () => undefined,
    } as never);

    const routeRes = await router.resolveWithImplicitProjectAgent(
      {
        body: "run",
        intent: "consult",
        target: { kind: "session_id", harness: "codex", sessionId: "sess-missing" },
        execution: { sandbox: { profile: "linux-clean" } },
      } as never,
      { requesterId: "operator", reason: "test" },
    );
    expect(woke).toBe(0);
    expect(routeRes).toMatchObject({ kind: "unknown", sessionWakeReason: "sandbox_reuse_refused" });
  });

  test("reclaim never stops concurrent new leases, skips destroy when stop fails, and never marks post-enum leases lost", async () => {
    const store = new SandboxLeaseStore(":memory:");
    const commands: string[] = [];
    let stopShouldFail = false;

    const runner: OciCommandRunner = async (_binary, args) => {
      commands.push(args.join(" "));
      if (args.includes("version")) {
        return { stdout: "27.4.0|orbstack\n", stderr: "", exitCode: 0 };
      }
      if (args.includes("ps")) {
        // Simulate two concurrent creations during provider.list():
        // (1) lease-concurrent-listed: created with its container already visible in ps output
        const declared = await oci.describe({
          leaseId: "p",
          ownerNodeId: "node-1",
          generation: 1,
          profile: "linux-clean",
          config: { provider: "oci", network: "none" },
        });
        if (!store.get("lease-concurrent-listed")) {
          const l1 = createDefaultSandboxLease({
            leaseId: "lease-concurrent-listed",
            provider: "oci",
            profile: "linux-clean",
            ownerNodeId: "node-1",
            declared,
            baseCommit: "abc",
            branch: "scout/reviewer",
            config: { provider: "oci", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
            now: 5_000,
          });
          l1.state = "running";
          l1.resourceId = "ctr-new-visible";
          store.create(l1);
        }
        // (2) lease-post-enum: activated right as ps finishes, NOT present in ps output
        if (!store.get("lease-post-enum")) {
          const l2 = createDefaultSandboxLease({
            leaseId: "lease-post-enum",
            provider: "oci",
            profile: "linux-clean",
            ownerNodeId: "node-1",
            declared,
            baseCommit: "abc",
            branch: "scout/reviewer",
            config: { provider: "oci", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
            now: 5_000,
          });
          l2.state = "running";
          l2.resourceId = "ctr-post-enum";
          store.create(l2);
        }

        const lines = [
          `ctr-new-visible\trunning\t${SANDBOX_LABEL_KEYS.lease}=lease-concurrent-listed,${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.generation}=1`,
          `ctr-unowned\trunning\t${SANDBOX_LABEL_KEYS.lease}=lease-unowned,${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.generation}=1`,
          `ctr-stop-fail\trunning\t${SANDBOX_LABEL_KEYS.lease}=lease-stop-fail,${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.generation}=1`,
        ];
        return { stdout: lines.join("\n"), stderr: "", exitCode: 0 };
      }
      if (args.includes("stop") && stopShouldFail && args.includes("ctr-stop-fail")) {
        return { stdout: "", stderr: "cannot stop container: permission denied", exitCode: 1 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const oci = new OciSandboxProvider({
      binary: "docker",
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: runner,
    });

    try {
      const declared = await oci.describe({
        leaseId: "p",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-clean",
        config: { provider: "oci", network: "none" },
      });
      const expiring = createDefaultSandboxLease({
        leaseId: "lease-stop-fail",
        provider: "oci",
        profile: "linux-clean",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/reviewer",
        config: { provider: "oci", idleTtlMs: 1_000, maxLifetimeMs: 2_000 },
        now: 1_000,
      });
      expiring.state = "running";
      expiring.resourceId = "ctr-stop-fail";
      store.create(expiring);

      stopShouldFail = true;
      let inspectedStopFail = false;
      const manager = new SandboxManager({
        ownerNodeId: "node-1",
        store,
        providers: [oci],
        now: () => 5_500,
        inspectDirty: async (_provider, resource) => {
          if (resource.resourceId === "ctr-stop-fail") inspectedStopFail = true;
          return "clean";
        },
      });

      const report = await manager.reclaim({ dryRun: false });

      // 1. Concurrent new lease + unowned labelled container are NEVER stopped or removed.
      expect(commands.some((cmd) => cmd.includes("ctr-new-visible"))).toBe(false);
      expect(commands.some((cmd) => cmd.includes("ctr-unowned"))).toBe(false);
      expect(store.get("lease-concurrent-listed")?.state).toBe("running");
      expect(report.candidates.some((c) => c.resourceId === "ctr-unowned" && c.action === "preserve_unknown")).toBe(true);

      // 2. Failed stop skips inspectDirty and destroy, recording cleanup_failed.
      expect(inspectedStopFail).toBe(false);
      expect(commands.some((cmd) => cmd.includes("rm") && cmd.includes("ctr-stop-fail"))).toBe(false);
      expect(report.candidates.some((c) => c.leaseId === "lease-stop-fail" && c.action === "cleanup_failed")).toBe(true);
      expect(store.get("lease-stop-fail")?.state).toBe("failed");

      // 3. Lease activated after enumeration started is NEVER marked lost.
      expect(store.get("lease-post-enum")?.state).toBe("running");
      expect(report.candidates.some((c) => c.leaseId === "lease-post-enum")).toBe(false);
    } finally {
      store.close();
    }
  });

  test("reclaim preserves live-lease/node-only/active-provisioning networks and recovers expired provisioning crashes safely", async () => {
    const store = new SandboxLeaseStore(":memory:");
    const removedNetworks: string[] = [];
    const oci = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async (_bin, args) => {
        if (args.includes("version")) {
          return { stdout: "27.4.0|orbstack\n", stderr: "", exitCode: 0 };
        }
        if (args.includes("ps")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("network") && args.includes("ls")) {
          return {
            stdout: [
              // Running lease at generation 3 whose network still bears creation generation 1: MUST preserve.
              `net-live-keep\t${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.lease}=lease-live-net,${SANDBOX_LABEL_KEYS.generation}=1,${SANDBOX_LABEL_KEYS.profile}=linux-proxied`,
              // Node-label-only network (missing lease + generation): MUST preserve.
              `net-node-only\t${SANDBOX_LABEL_KEYS.node}=node-1`,
              // Active (unexpired) provisioning lease: MUST preserve.
              `net-prov-active\t${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.lease}=lease-prov-active,${SANDBOX_LABEL_KEYS.generation}=1,${SANDBOX_LABEL_KEYS.profile}=linux-proxied`,
              // Expired provisioning lease crash (persisted before network create, no resourceId/networkId): MUST reclaim.
              `net-prov-expired\t${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.lease}=lease-prov-expired,${SANDBOX_LABEL_KEYS.generation}=1,${SANDBOX_LABEL_KEYS.profile}=linux-proxied`,
              // Terminal lease with attached endpoint still present: MUST preserve.
              `net-busy-endpoint\t${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.lease}=lease-terminal-busy,${SANDBOX_LABEL_KEYS.generation}=1,${SANDBOX_LABEL_KEYS.profile}=linux-proxied`,
              // Terminal lease with 0 endpoints: MUST reclaim.
              `net-terminal-orphan\t${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.lease}=lease-terminal-clean,${SANDBOX_LABEL_KEYS.generation}=1,${SANDBOX_LABEL_KEYS.profile}=linux-proxied`,
            ].join("\n") + "\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("network") && args.includes("inspect")) {
          return {
            stdout: [
              "net-live-keep\t0",
              "net-node-only\t0",
              "net-prov-active\t0",
              "net-prov-expired\t0",
              "net-busy-endpoint\t1",
              "net-terminal-orphan\t0",
            ].join("\n") + "\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("network") && args.includes("rm")) {
          removedNetworks.push(args.at(-1)!);
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    try {
      const declared = await oci.describe({
        leaseId: "preview",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-proxied",
        config: { provider: "oci", network: "none" },
      });

      const liveLease = createDefaultSandboxLease({
        leaseId: "lease-live-net",
        provider: "oci",
        profile: "linux-proxied",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/reviewer",
        config: { provider: "oci", context: "orbstack", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 100_000,
      });
      liveLease.state = "running";
      liveLease.generation = 3;
      liveLease.networkId = "net-live-keep";
      store.create(liveLease);

      const activeProv = createDefaultSandboxLease({
        leaseId: "lease-prov-active",
        provider: "oci",
        profile: "linux-proxied",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/prov-active",
        config: { provider: "oci", context: "orbstack", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 190_000,
      });
      activeProv.state = "provisioning";
      store.create(activeProv);

      const expiredProv = createDefaultSandboxLease({
        leaseId: "lease-prov-expired",
        provider: "oci",
        profile: "linux-proxied",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/prov-expired",
        config: { provider: "oci", context: "orbstack", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 1_000,
      });
      expiredProv.state = "provisioning";
      store.create(expiredProv);

      const terminalBusy = createDefaultSandboxLease({
        leaseId: "lease-terminal-busy",
        provider: "oci",
        profile: "linux-proxied",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/term-busy",
        config: { provider: "oci", context: "orbstack", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 1_000,
      });
      terminalBusy.state = "released";
      store.create(terminalBusy);

      const terminalClean = createDefaultSandboxLease({
        leaseId: "lease-terminal-clean",
        provider: "oci",
        profile: "linux-proxied",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/term-clean",
        config: { provider: "oci", context: "orbstack", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 1_000,
      });
      terminalClean.state = "released";
      store.create(terminalClean);

      const manager = new SandboxManager({
        ownerNodeId: "node-1",
        store,
        providers: [oci],
        now: () => 200_000,
      });

      const dryReport = await manager.reclaim({ dryRun: true });
      expect(dryReport.candidates.map((c) => c.resourceId).sort()).toEqual([
        "net-prov-expired",
        "net-terminal-orphan",
      ]);
      expect(removedNetworks).toEqual([]);

      const report = await manager.reclaim({ dryRun: false });
      expect(removedNetworks.sort()).toEqual(["net-prov-expired", "net-terminal-orphan"]);
      expect(report.applied).toBe(2);
      expect(store.get("lease-prov-expired")?.state).toBe("failed");
      expect(store.get("lease-prov-active")?.state).toBe("provisioning");
      expect(store.get("lease-live-net")?.state).toBe("running");
    } finally {
      store.close();
    }
  });

  test("reclaim blocks cross-context lease claims and finalizes stale post-removal reclaiming leases", async () => {
    const store = new SandboxLeaseStore(":memory:");
    const removedNetworks: Array<{ context: string; networkId: string }> = [];
    let failTransientRm = true;
    const oci = new OciSandboxProvider({
      defaultContext: "default",
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async (_bin, args) => {
        const ctxIdx = args.indexOf("--context");
        const ctx = ctxIdx >= 0 ? args[ctxIdx + 1]! : "default";
        if (args.includes("version")) {
          return { stdout: `27.4.0|${ctx}\n`, stderr: "", exitCode: 0 };
        }
        if (args.includes("ps")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("network") && args.includes("ls")) {
          if (ctx === "default") {
            return {
              stdout:
                `net-wrong-ctx\t${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.lease}=lease-in-ctx-a,${SANDBOX_LABEL_KEYS.generation}=1,${SANDBOX_LABEL_KEYS.profile}=linux-proxied\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          if (ctx === "ctx-a") {
            return {
              stdout: [
                `net-retry-rm\t${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.lease}=lease-reclaim-retry,${SANDBOX_LABEL_KEYS.generation}=1,${SANDBOX_LABEL_KEYS.profile}=linux-proxied`,
                `net-transient\t${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.lease}=lease-transient-rm,${SANDBOX_LABEL_KEYS.generation}=1,${SANDBOX_LABEL_KEYS.profile}=linux-proxied`,
              ].join("\n") + "\n",
              stderr: "",
              exitCode: 0,
            };
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("network") && args.includes("inspect")) {
          if (ctx === "default") {
            return { stdout: "net-wrong-ctx\t0\n", stderr: "", exitCode: 0 };
          }
          if (ctx === "ctx-a") {
            return { stdout: "net-retry-rm\t0\nnet-transient\t0\n", stderr: "", exitCode: 0 };
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("network") && args.includes("rm")) {
          const networkId = args.at(-1)!;
          if (networkId === "net-transient" && failTransientRm) {
            return { stdout: "", stderr: "transient daemon error", exitCode: 1 };
          }
          removedNetworks.push({ context: ctx, networkId });
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    try {
      const declared = await oci.describe({
        leaseId: "preview",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-proxied",
        config: { provider: "oci", network: "none" },
      });

      // 1. Expired provisioning lease in ctx-a whose label appears ONLY on a network in default context.
      const leaseInCtxA = createDefaultSandboxLease({
        leaseId: "lease-in-ctx-a",
        provider: "oci",
        profile: "linux-proxied",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/ctx-a",
        config: { provider: "oci", context: "ctx-a", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 1_000,
      });
      leaseInCtxA.state = "provisioning";
      store.create(leaseInCtxA);

      // 2. Stale reclaiming lease whose network was already removed before a crash (absent from ctx-a inventory).
      const postRemovalCrash = createDefaultSandboxLease({
        leaseId: "lease-post-removal-crash",
        provider: "oci",
        profile: "linux-proxied",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/post-rm",
        config: { provider: "oci", context: "ctx-a", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 1_000,
      });
      postRemovalCrash.state = "reclaiming";
      postRemovalCrash.generation = 2;
      postRemovalCrash.networkId = "net-already-gone";
      store.create(postRemovalCrash);

      // 3. Stale reclaiming lease whose network still exists in ctx-a and needs retry removal.
      const retryReclaim = createDefaultSandboxLease({
        leaseId: "lease-reclaim-retry",
        provider: "oci",
        profile: "linux-proxied",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/retry-rm",
        config: { provider: "oci", context: "ctx-a", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 1_000,
      });
      retryReclaim.state = "reclaiming";
      retryReclaim.generation = 2;
      retryReclaim.networkId = "net-retry-rm";
      store.create(retryReclaim);

      // 4. Expired provisioning lease in ctx-a whose destroyNetwork transiently fails:
      // claim must persist networkId + context so a subsequent pass can retry or finalize.
      const transientLease = createDefaultSandboxLease({
        leaseId: "lease-transient-rm",
        provider: "oci",
        profile: "linux-proxied",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/transient",
        config: { provider: "oci", context: "ctx-a", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 1_000,
      });
      transientLease.state = "provisioning";
      store.create(transientLease);

      const manager = new SandboxManager({
        ownerNodeId: "node-1",
        store,
        providers: [oci],
        now: () => 200_000,
      });

      const dryReport = await manager.reclaim({ dryRun: true });
      expect(dryReport.candidates.some((c) => c.leaseId === "lease-in-ctx-a" || c.resourceId === "net-wrong-ctx")).toBe(false);
      expect(dryReport.candidates.some((c) => c.leaseId === "lease-post-removal-crash" && c.action === "destroy_clean")).toBe(true);
      expect(dryReport.candidates.some((c) => c.leaseId === "lease-reclaim-retry" && c.action === "destroy_clean")).toBe(true);

      const report = await manager.reclaim({ dryRun: false });
      // Cross-context match MUST NOT remove net-wrong-ctx or transition lease-in-ctx-a.
      expect(removedNetworks).toEqual([{ context: "ctx-a", networkId: "net-retry-rm" }]);
      expect(store.get("lease-in-ctx-a")?.state).toBe("provisioning");
      // Post-removal crash lease is finalized to failed even with no network row remaining.
      expect(store.get("lease-post-removal-crash")?.state).toBe("failed");
      // Existing-network reclaiming lease is retried and finalized to failed.
      expect(store.get("lease-reclaim-retry")?.state).toBe("failed");
      // Transient removal failure persists target networkId + context on reclaiming state.
      const afterTransient = store.get("lease-transient-rm");
      expect(afterTransient?.state).toBe("reclaiming");
      expect(afterTransient?.networkId).toBe("net-transient");
      expect(afterTransient?.context).toBe("ctx-a");
      expect(report.candidates.some((c) => c.leaseId === "lease-transient-rm" && c.action === "cleanup_failed")).toBe(true);
    } finally {
      store.close();
    }
  });

  test("reclaim blocks cross-context container claims, pins implicit default context once, and skips unpinnable providers", async () => {
    const store = new SandboxLeaseStore(":memory:");
    const providerOps: string[] = [];
    let inspectCalls = 0;

    // 1. Cross-context container scan: lease belongs to ctx-a, container appears ONLY in ctx-b.
    const oci = new OciSandboxProvider({
      defaultContext: "ctx-a",
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async (_bin, args) => {
        const ctxIdx = args.indexOf("--context");
        const ctx = ctxIdx >= 0 ? args[ctxIdx + 1]! : "ctx-a";
        if (args.includes("version")) {
          return { stdout: `27.4.0|${ctx}\n`, stderr: "", exitCode: 0 };
        }
        if (args.includes("ps")) {
          if (ctx === "ctx-b") {
            return {
              stdout: `ctr-in-b\trunning\t${SANDBOX_LABEL_KEYS.lease}=lease-ctx-a,${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.generation}=1\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("network") && args.includes("ls")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        providerOps.push(`${ctx}:${args.join(" ")}`);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    try {
      const declared = await oci.describe({
        leaseId: "preview",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-clean",
        config: { provider: "oci", network: "none" },
      });

      const leaseCtxA = createDefaultSandboxLease({
        leaseId: "lease-ctx-a",
        provider: "oci",
        profile: "linux-clean",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/ctx-a",
        config: { provider: "oci", context: "ctx-a", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 1_000,
      });
      leaseCtxA.state = "provisioning";
      store.create(leaseCtxA);

      const manager = new SandboxManager({
        ownerNodeId: "node-1",
        store,
        providers: [oci],
        profiles: {
          "prof-b": { provider: "oci", context: "ctx-b", image: "ghcr.io/openscout/sandbox@sha256:abc", network: "none" },
        },
        now: () => 200_000,
        inspectDirty: async () => {
          inspectCalls += 1;
          return "clean";
        },
      });

      const report = await manager.reclaim({ dryRun: false });
      expect(report.candidates).toEqual([]);
      expect(inspectCalls).toBe(0);
      expect(providerOps).toEqual([]);
      expect(store.get("lease-ctx-a")?.state).toBe("provisioning");

      // 2. Implicit default context drifts from ctx-a to ctx-b right after health(undefined) reports ctx-a:
      // every subsequent list/listNetworks/destroyNetwork call MUST pass explicit "ctx-a", never undefined.
      let activeDefault = "ctx-a";
      const observedListContexts: Array<string | undefined> = [];
      const observedNetListContexts: Array<string | undefined> = [];
      const destroyedInContexts: Array<{ ctx: string | undefined; netId: string }> = [];

      const driftingProvider = {
        id: "oci" as const,
        health: async (ctx?: string) => {
          const reported = ctx ?? activeDefault;
          if (ctx === undefined) {
            // Flip global default immediately after health resolves ctx-a!
            activeDefault = "ctx-b";
          }
          return { id: "oci" as const, available: true, engine: { name: "docker", context: reported }, checkedAt: 200_000 };
        },
        describe: oci.describe.bind(oci),
        create: oci.create.bind(oci),
        exec: oci.exec.bind(oci),
        copyIn: oci.copyIn.bind(oci),
        copyOut: oci.copyOut.bind(oci),
        stop: async () => {},
        destroy: async () => {},
        list: async (filter: { ownerNodeId: string; context?: string }) => {
          observedListContexts.push(filter.context);
          return [];
        },
        listNetworks: async (filter: { ownerNodeId: string; context?: string }) => {
          observedNetListContexts.push(filter.context);
          const resolved = filter.context ?? activeDefault;
          if (resolved === "ctx-b") {
            return [
              {
                provider: "oci" as const,
                networkId: "net-only-in-b",
                leaseId: "lease-ctx-a",
                ownerNodeId: "node-1",
                generation: 1,
                attachedEndpoints: 0,
              },
            ];
          }
          return [];
        },
        destroyNetwork: async (netId: string, ctx?: string) => {
          destroyedInContexts.push({ ctx, netId });
        },
      };

      const driftManager = new SandboxManager({
        ownerNodeId: "node-1",
        store,
        providers: [driftingProvider],
        now: () => 200_000,
      });
      const driftReport = await driftManager.reclaim({ dryRun: false });
      expect(observedListContexts).toEqual(["ctx-a"]);
      expect(observedNetListContexts).toEqual(["ctx-a"]);
      expect(destroyedInContexts).toEqual([]);
      expect(driftReport.candidates).toEqual([]);
      expect(store.get("lease-ctx-a")?.state).toBe("provisioning");

      // 3. Unpinnable provider (health(undefined) omits engine.context) skips implicit default recovery.
      let unpinnableLists = 0;
      const unpinnableProvider = {
        ...driftingProvider,
        health: async (ctx?: string) => ({
          id: "oci" as const,
          available: true,
          ...(ctx ? { engine: { name: "docker", context: ctx } } : {}),
          checkedAt: 200_000,
        }),
        list: async (filter: { ownerNodeId: string; context?: string }) => {
          if (!filter.context) unpinnableLists += 1;
          return [];
        },
      };
      const storeUnpinned = new SandboxLeaseStore(":memory:");
      try {
        const implicitLease = createDefaultSandboxLease({
          leaseId: "lease-implicit",
          provider: "oci",
          profile: "linux-clean",
          ownerNodeId: "node-1",
          declared,
          baseCommit: "abc",
          branch: "scout/implicit",
          config: { provider: "oci", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
          now: 1_000,
        });
        implicitLease.state = "running";
        implicitLease.resourceId = "ctr-implicit";
        storeUnpinned.create(implicitLease);

        const unpinnedManager = new SandboxManager({
          ownerNodeId: "node-1",
          store: storeUnpinned,
          providers: [unpinnableProvider],
          now: () => 200_000,
        });
        const unpinnedReport = await unpinnedManager.reclaim({ dryRun: false });
        expect(unpinnableLists).toBe(0);
        expect(unpinnedReport.candidates).toEqual([]);
        expect(storeUnpinned.get("lease-implicit")?.state).toBe("running");
      } finally {
        storeUnpinned.close();
      }
    } finally {
      store.close();
    }
  });

  test("reclaim preserves contextless OCI leases across default changes, OCI create pins context, and Apple Container recovers normally", async () => {
    // 1. Existing contextless running OCI lease must NOT be marked lost when today's default changed to ctx-b
    // while its container is actually visible in ctx-a.
    const store = new SandboxLeaseStore(":memory:");
    const oci = new OciSandboxProvider({
      defaultContext: "ctx-b",
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async (_bin, args) => {
        const ctxIdx = args.indexOf("--context");
        const ctx = ctxIdx >= 0 ? args[ctxIdx + 1]! : "ctx-b";
        if (args.includes("version")) {
          return { stdout: `27.4.0|${ctx}\n`, stderr: "", exitCode: 0 };
        }
        if (args.includes("ps")) {
          if (ctx === "ctx-a") {
            return {
              stdout: `ctr-in-a\trunning\t${SANDBOX_LABEL_KEYS.lease}=lease-contextless,${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.generation}=1\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("network") && args.includes("ls")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    try {
      const declared = await oci.describe({
        leaseId: "preview",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-clean",
        config: { provider: "oci", network: "none" },
      });
      const contextlessLease = createDefaultSandboxLease({
        leaseId: "lease-contextless",
        provider: "oci",
        profile: "linux-clean",
        ownerNodeId: "node-1",
        declared,
        baseCommit: "abc",
        branch: "scout/legacy",
        config: { provider: "oci", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 190_000,
      });
      contextlessLease.state = "running";
      contextlessLease.resourceId = "ctr-in-a";
      store.create(contextlessLease);

      const manager = new SandboxManager({
        ownerNodeId: "node-1",
        store,
        providers: [oci],
        profiles: {
          "prof-a": { provider: "oci", context: "ctx-a", image: "ghcr.io/openscout/sandbox@sha256:abc", network: "none" },
        },
        now: () => 200_000,
      });
      const rep = await manager.reclaim({ dryRun: false });
      expect(rep.candidates).toEqual([]);
      expect(store.get("lease-contextless")?.state).toBe("running");
    } finally {
      store.close();
    }

    // 2. OciSandboxProvider.create() resolves and pins the active engine context when none was configured.
    const createCmds: string[][] = [];
    const implicitOci = new OciSandboxProvider({
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async (_bin, args) => {
        createCmds.push([...args]);
        if (args.includes("version")) {
          return { stdout: "27.4.0|resolved-ctx\n", stderr: "", exitCode: 0 };
        }
        if (args.includes("create")) {
          return { stdout: "ctr-pinned-123\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    const createdHandle = await implicitOci.create({
      leaseId: "lease-pin-create",
      ownerNodeId: "node-1",
      generation: 1,
      profile: "linux-clean",
      config: { provider: "oci", image: "ghcr.io/openscout/sandbox@sha256:abc", network: "none" },
    });
    expect(createdHandle.context).toBe("resolved-ctx");
    const createCall = createCmds.find((args) => args.includes("create"));
    expect(createCall?.slice(0, 2)).toEqual(["--context", "resolved-ctx"]);

    // 3. Real AppleContainerSandboxProvider (single-engine local inventory) participates normally in reclaim().
    const appleCmds: string[][] = [];
    const apple = new AppleContainerSandboxProvider({
      runCommand: async (_bin, args) => {
        appleCmds.push([...args]);
        if (args[0] === "--version") {
          return { stdout: "container 0.3.0\n", stderr: "", exitCode: 0 };
        }
        if (args[0] === "system" && args[1] === "status") {
          return { stdout: "running\n", stderr: "", exitCode: 0 };
        }
        if (args[0] === "list") {
          return {
            stdout: JSON.stringify([
              {
                status: "running",
                configuration: {
                  id: "apple-ctr-expired",
                  labels: {
                    [SANDBOX_LABEL_KEYS.node]: "node-1",
                    [SANDBOX_LABEL_KEYS.lease]: "lease-apple-expired",
                    [SANDBOX_LABEL_KEYS.generation]: "1",
                    [SANDBOX_LABEL_KEYS.profile]: "apple-vm",
                  },
                },
              },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    const appleStore = new SandboxLeaseStore(":memory:");
    try {
      const appleDeclared = await apple.describe({
        leaseId: "preview",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "apple-vm",
        config: { provider: "apple-container", network: "none" },
      });
      const expiredApple = createDefaultSandboxLease({
        leaseId: "lease-apple-expired",
        provider: "apple-container",
        profile: "apple-vm",
        ownerNodeId: "node-1",
        declared: appleDeclared,
        baseCommit: "abc",
        branch: "scout/apple-exp",
        config: { provider: "apple-container", idleTtlMs: 1_000, maxLifetimeMs: 2_000 },
        now: 1_000,
      });
      expiredApple.state = "running";
      expiredApple.resourceId = "apple-ctr-expired";
      appleStore.create(expiredApple);

      const missingApple = createDefaultSandboxLease({
        leaseId: "lease-apple-missing",
        provider: "apple-container",
        profile: "apple-vm",
        ownerNodeId: "node-1",
        declared: appleDeclared,
        baseCommit: "abc",
        branch: "scout/apple-missing",
        config: { provider: "apple-container", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
        now: 5_000,
      });
      missingApple.state = "running";
      missingApple.resourceId = "apple-ctr-gone";
      appleStore.create(missingApple);

      const appleManager = new SandboxManager({
        ownerNodeId: "node-1",
        store: appleStore,
        providers: [apple],
        now: () => 5_500,
        inspectDirty: async () => "clean",
      });
      const appleReport = await appleManager.reclaim({ dryRun: false });
      expect(appleCmds.some((args) => args[0] === "list")).toBe(true);
      expect(appleCmds.some((args) => args[0] === "stop" && args.includes("apple-ctr-expired"))).toBe(true);
      expect(appleCmds.some((args) => args[0] === "delete" && args.includes("--force") && args.includes("apple-ctr-expired"))).toBe(true);
      expect(appleReport.candidates.map((c) => `${c.action}:${c.leaseId}`).sort()).toEqual([
        "destroy_clean:lease-apple-expired",
        "mark_lost:lease-apple-missing",
      ]);
      expect(appleStore.get("lease-apple-expired")?.state).toBe("released");
      expect(appleStore.get("lease-apple-missing")?.state).toBe("lost");
    } finally {
      appleStore.close();
    }

    // 4. OCI engine reporting empty context (`27.4.0|`) with no configured context MUST NOT synthesize "default"
    // and MUST refuse creation before any mutating Docker command.
    const emptyCtxCmds: string[][] = [];
    const emptyCtxOci = new OciSandboxProvider({
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async (_bin, args) => {
        emptyCtxCmds.push([...args]);
        if (args.includes("version")) {
          return { stdout: "27.4.0|\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "should-not-run\n", stderr: "", exitCode: 0 };
      },
    });
    const emptyHealth = await emptyCtxOci.health();
    expect(emptyHealth.available).toBe(true);
    expect(emptyHealth.engine?.context).toBeUndefined();
    await expect(
      emptyCtxOci.create({
        leaseId: "lease-empty-ctx",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-clean",
        config: { provider: "oci", image: "ghcr.io/openscout/sandbox@sha256:abc", network: "none" },
      }),
    ).rejects.toThrow("resolvable engine context");
    expect(emptyCtxCmds.some((args) => args.includes("create"))).toBe(false);

    // 5. Positive recovery of a legacy contextless OCI lease persists the verified context in the
    // atomic claim BEFORE provider ops so a crash after removal still finalizes cleanly to `released`.
    const legacyStore = new SandboxLeaseStore(":memory:");
    let containerStillExists = true;
    let storedContextDuringDestroy: string | undefined;
    let storedStateDuringDestroy: string | undefined;
    const legacyOci = new OciSandboxProvider({
      defaultContext: "ctx-a",
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async (_bin, args) => {
        if (args.includes("version")) {
          return { stdout: "27.4.0|ctx-a\n", stderr: "", exitCode: 0 };
        }
        if (args.includes("ps")) {
          if (containerStillExists) {
            return {
              stdout: `ctr-legacy-pos\trunning\t${SANDBOX_LABEL_KEYS.lease}=lease-legacy-pos,${SANDBOX_LABEL_KEYS.node}=node-1,${SANDBOX_LABEL_KEYS.generation}=1\n`,
              stderr: "",
              exitCode: 0,
            };
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("rm")) {
          const snap = legacyStore.get("lease-legacy-pos");
          storedContextDuringDestroy = snap?.context;
          storedStateDuringDestroy = snap?.state;
          containerStillExists = false;
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    try {
      const legacyDeclared = await legacyOci.describe({
        leaseId: "preview",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-clean",
        config: { provider: "oci", network: "none" },
      });
      const legacyExpired = createDefaultSandboxLease({
        leaseId: "lease-legacy-pos",
        provider: "oci",
        profile: "linux-clean",
        ownerNodeId: "node-1",
        declared: legacyDeclared,
        baseCommit: "abc",
        branch: "scout/legacy-pos",
        config: { provider: "oci", idleTtlMs: 1_000, maxLifetimeMs: 2_000 },
        now: 1_000,
      });
      legacyExpired.state = "running";
      legacyExpired.resourceId = "ctr-legacy-pos";
      legacyStore.create(legacyExpired);

      const legacyMgr = new SandboxManager({
        ownerNodeId: "node-1",
        store: legacyStore,
        providers: [legacyOci],
        now: () => 5_500,
        inspectDirty: async () => "clean",
      });
      const firstRep = await legacyMgr.reclaim({ dryRun: false });
      expect(firstRep.applied).toBe(1);
      expect(storedStateDuringDestroy).toBe("destroying");
      expect(storedContextDuringDestroy).toBe("ctx-a");
      expect(legacyStore.get("lease-legacy-pos")?.context).toBe("ctx-a");
      expect(legacyStore.get("lease-legacy-pos")?.state).toBe("released");

      // Simulate a crash immediately after removal while in `destroying` with persisted context:
      // subsequent reclaim past the grace window with empty ctx-a inventory finalizes to `released`.
      const crashStore = new SandboxLeaseStore(":memory:");
      try {
        const crashedDestroying = createDefaultSandboxLease({
          leaseId: "lease-legacy-crashed",
          provider: "oci",
          profile: "linux-clean",
          ownerNodeId: "node-1",
          declared: legacyDeclared,
          baseCommit: "abc",
          branch: "scout/legacy-crash",
          config: { provider: "oci", context: storedContextDuringDestroy, idleTtlMs: 1_000, maxLifetimeMs: 2_000 },
          now: 5_500,
        });
        crashedDestroying.state = "destroying";
        crashedDestroying.resourceId = "ctr-legacy-pos";
        crashStore.create(crashedDestroying);

        const crashMgr = new SandboxManager({
          ownerNodeId: "node-1",
          store: crashStore,
          providers: [legacyOci],
          now: () => 100_000,
        });
        const secondRep = await crashMgr.reclaim({ dryRun: false });
        expect(secondRep.applied).toBe(1);
        expect(crashStore.get("lease-legacy-crashed")?.state).toBe("released");
      } finally {
        crashStore.close();
      }
    } finally {
      legacyStore.close();
    }
  });

  test("enforces work vs workload executionMode in SandboxManager and loadHostWorkloadPolicy", async () => {
    const { loadHostWorkloadPolicy } = await import("./manager.js");
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const wagProfile: SandboxProfileConfig = {
      provider: "oci",
      image: "ghcr.io/openscout/sandbox@sha256:abc",
      network: "egress_allowlist",
      egress: ["mcp.openscout.app"],
      credentialMode: "proxied",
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
    };
    const workOnlyProfile: SandboxProfileConfig = {
      provider: "oci",
      image: "ghcr.io/openscout/sandbox@sha256:abc",
      network: "none",
      executionMode: "work",
    };

    const wagUnpinnedProfile: SandboxProfileConfig = {
      provider: "oci",
      image: "ghcr.io/openscout/sandbox@sha256:abc",
      network: "egress_allowlist",
      egress: ["mcp.openscout.app"],
      credentialMode: "proxied",
      proxiedRoutes: wagProfile.proxiedRoutes,
    };

    const oci = new OciSandboxProvider({
      runCommand: async (_bin, args) => {
        if (args.includes("version")) return { stdout: "27.4.0|orbstack\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:deadbeef",
        prepareAuthBridge: async () => ({ hostSocketPath: "/tmp/mock.sock", cleanup: async () => {} }),
      },
    });
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [oci],
      profiles: {
        "wag-review": wagProfile,
        "wag-unpinned": wagUnpinnedProfile,
        "work-only": workOnlyProfile,
      },
    });

    // executionMode='work' MUST be refused on a WAG sandbox profile
    await expect(
      manager.resolveAndValidate({
        askSandbox: { profile: "wag-review" },
        executionMode: "work",
      }),
    ).rejects.toThrow(/executionMode='work'/);

    // Caller CANNOT override a profile's pinned workload slug (even as verifiedOperator)
    await expect(
      manager.resolveAndValidate({
        askSandbox: { profile: "wag-review" },
        executionMode: "workload",
        workload: "hook:other-workload",
        verifiedOperator: true,
      }),
    ).rejects.toThrow(/pinned to workload 'hook:pr-review'/);

    // Unverified caller CANNOT pick an arbitrary WAG workload slug on an unpinned WAG profile
    await expect(
      manager.resolveAndValidate({
        askSandbox: { profile: "wag-unpinned" },
        executionMode: "workload",
        workload: "hook:impersonated",
        verifiedOperator: false,
      }),
    ).rejects.toThrow(/Unverified caller cannot select arbitrary WAG workload/);

    // Verified operator CAN select a workload slug on an unpinned WAG profile
    const opDecision = await manager.resolveAndValidate({
      askSandbox: { profile: "wag-unpinned" },
      executionMode: "workload",
      workload: "hook:operator-run",
      verifiedOperator: true,
    });
    expect(opDecision.mode).toBe("sandboxed");
    if (opDecision.mode === "sandboxed") {
      expect(opDecision.workload).toBe("hook:operator-run");
    }

    // executionMode='workload' succeeds and inherits the profile's default workload slug
    const okDecision = await manager.resolveAndValidate({
      askSandbox: { profile: "wag-review" },
      executionMode: "workload",
    });
    expect(okDecision.mode).toBe("sandboxed");
    if (okDecision.mode === "sandboxed") {
      expect(okDecision.executionMode).toBe("workload");
      expect(okDecision.workload).toBe("hook:pr-review");
    }

    // executionMode='workload' refused on a work-only profile
    await expect(
      manager.resolveAndValidate({
        askSandbox: { profile: "work-only" },
        executionMode: "workload",
      }),
    ).rejects.toThrow(/restricted to executionMode='work'/);

    // loadHostWorkloadPolicy: default false, honors JSON & env, fails closed on malformed JSON
    const dir = mkdtempSync(join(tmpdir(), "scout-workload-policy-"));
    try {
      const missingPath = join(dir, "missing.json");
      expect(loadHostWorkloadPolicy({ configPath: missingPath, env: {} })).toEqual({ requireApiCredentials: false });
      expect(
        loadHostWorkloadPolicy({ configPath: missingPath, env: { OPENSCOUT_WORKLOADS_REQUIRE_API_CREDENTIALS: "1" } }),
      ).toEqual({ requireApiCredentials: true });

      const strictPath = join(dir, "strict.json");
      writeFileSync(strictPath, JSON.stringify({ workloads: { requireApiCredentials: true } }));
      expect(loadHostWorkloadPolicy({ configPath: strictPath, env: {} })).toEqual({ requireApiCredentials: true });

      const brokenPath = join(dir, "broken.json");
      writeFileSync(brokenPath, "{not-valid-json");
      const broken = loadHostWorkloadPolicy({ configPath: brokenPath, env: {} });
      expect(broken.requireApiCredentials).toBe(true);
      expect(broken.error).toContain("Invalid JSON");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

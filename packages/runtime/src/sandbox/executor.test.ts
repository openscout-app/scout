import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type {
  SandboxCapabilities,
  SandboxCopyReceipt,
  SandboxExecInput,
  SandboxHandle,
  SandboxProcess,
  SandboxProvider,
  SandboxProviderHealth,
  SandboxResourceRecord,
  SandboxSpec,
} from "@openscout/protocol";
import { execSystemFile } from "../system-probes/exec.js";
import { executeSandboxedTurn } from "./executor.js";
import { spawnSandboxProcess } from "./spawn.js";
import { SandboxLeaseStore } from "./store.js";
import { createSandboxBundle } from "./workspace.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const res = await execSystemFile("git", args, { cwd, timeoutMs: 15_000 });
  return res.stdout.trim();
}

/**
 * Local directory-backed fake SandboxProvider so we can test the complete
 * copy_in -> talkback -> exec -> bundle_out -> host admission -> receipt lifecycle
 * with real Git and real HTTP without requiring a Docker daemon in CI.
 */
class LocalDirFakeSandboxProvider implements SandboxProvider {
  readonly id = "oci" as const;
  readonly workspaces = new Map<string, string>();
  readonly destroyed: Array<{ resourceId: string; keepVolumes: boolean }> = [];
  readonly stopped: string[] = [];
  failDestroy = false;

  async health(context?: string): Promise<SandboxProviderHealth> {
    return {
      id: "oci",
      available: true,
      engine: { name: "fake-oci", version: "1.0.0", context: context ?? "default" },
      checkedAt: Date.now(),
    };
  }

  async describe(spec: SandboxSpec): Promise<SandboxCapabilities> {
    return {
      boundary: { value: "container", enforcement: { level: "container", trust: "enforced" } },
      sharedKernelWithHost: false,
      filesystem: { value: "copy_in", hostPathsVisible: [], enforcement: { level: "container", trust: "enforced" } },
      network: {
        value: "egress_allowlist",
        hostLoopbackReachable: false,
        lanReachable: false,
        tailnetReachable: false,
        egressAllow: spec.config.egress ?? [],
        enforcement: { level: "container", trust: "enforced" },
      },
      credentials: {
        value: ["proxied"],
        exposures: [...(spec.exposures ?? [])],
        enforcement: { level: "broker_native", trust: "enforced" },
      },
      gui: "none",
      persistence: "ephemeral",
      platforms: ["linux/arm64"],
      ports: true,
      snapshots: false,
      startup: "subsecond",
    };
  }

  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const dir = await makeTempDir(`scout-fake-sbx-${spec.leaseId}-`);
    this.workspaces.set(spec.leaseId, dir);
    return {
      leaseId: spec.leaseId,
      provider: "oci",
      resourceId: spec.leaseId,
      image: { ref: spec.config.image ?? "fake:latest", digest: "sha256:fake" },
      declared: await this.describe(spec),
    };
  }

  async exec(handle: SandboxHandle, input: SandboxExecInput): Promise<SandboxProcess> {
    const root = this.workspaces.get(handle.resourceId)!;
    const cwd = input.cwd === "/workspace" ? join(root, "workspace") : input.cwd ?? root;
    const [cmd, ...args] = input.command;
    return spawnSandboxProcess(cmd!, args, {
      cwd,
      env: { ...process.env, ...(input.env ?? {}) },
      stdin: input.stdin,
    });
  }

  async copyIn(handle: SandboxHandle, input: { tarPath: string; to: string }): Promise<void> {
    const root = this.workspaces.get(handle.resourceId)!;
    const target = input.to === "/workspace" ? join(root, "workspace") : join(root, input.to);
    await mkdir(target, { recursive: true });
    await execSystemFile("tar", ["-xf", input.tarPath, "-C", target], { cwd: root, timeoutMs: 30_000 });
  }

  async copyOut(handle: SandboxHandle, input: { from: string; toHostPath: string; maxBytes: number }): Promise<SandboxCopyReceipt> {
    const root = this.workspaces.get(handle.resourceId)!;
    const mapped = input.from.startsWith("/") ? join(root, input.from.slice(1)) : join(root, input.from);
    const source = existsSync(mapped) ? mapped : input.from;
    await copyFile(source, input.toHostPath);
    const info = await stat(input.toHostPath);
    return { ok: true, bytes: info.size, path: input.toHostPath };
  }

  async stop(handle: SandboxHandle): Promise<void> {
    this.stopped.push(handle.resourceId);
  }

  async destroy(handle: SandboxHandle, opts: { keepVolumes: boolean }): Promise<void> {
    if (this.failDestroy) {
      throw new Error("engine rm failed");
    }
    this.destroyed.push({ resourceId: handle.resourceId, keepVolumes: opts.keepVolumes });
  }

  async list(): Promise<SandboxResourceRecord[]> {
    return [];
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("executeSandboxedTurn", () => {
  test("runs full copy_in -> talkback -> exec -> bundle_out -> host admission lifecycle", async () => {
    const repoDir = await makeTempDir("scout-sbx-exec-repo-");
    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["config", "user.name", "Operator"]);
    await git(repoDir, ["config", "user.email", "op@openscout.local"]);
    await writeFile(join(repoDir, "README.md"), "# Host repo\n");
    await git(repoDir, ["add", "README.md"]);
    await git(repoDir, ["commit", "-m", "Initial"]);
    const baseCommit = await git(repoDir, ["rev-parse", "HEAD"]);

    const provider = new LocalDirFakeSandboxProvider();
    const store = new SandboxLeaseStore(":memory:");

    try {
      const result = await executeSandboxedTurn({
        ownerNodeId: "node-1",
        provider,
        profile: "linux-clean",
        config: {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:fake",
          network: "egress_allowlist",
          egress: ["api.anthropic.com"],
          credentialMode: "proxied",
        },
        projectRoot: repoDir,
        agentId: "reviewer",
        invocationId: "inv-1",
        flightId: "flt-1",
        prompt: "Add feature.txt and package.json",
        store,
        buildCommand: () => ({
          command: [
            "bun",
            "-e",
            `
              const fs = require("node:fs");
              fs.writeFileSync("feature.txt", "built inside sandbox\\n");
              fs.writeFileSync("package.json", JSON.stringify({ name: "demo" }));
              console.log("SANDBOX_OK");
            `,
          ],
        }),
        captureBundleInSandbox: async (handle, arg) => {
          const root = provider.workspaces.get(handle.resourceId)!;
          const ws = join(root, "workspace");
          await git(ws, ["config", "user.name", "Sandbox Agent"]);
          await git(ws, ["config", "user.email", "sbx@openscout.local"]);
          await git(ws, ["add", "-A"]);
          await git(ws, ["commit", "-m", "Sandbox work"]);
          const outPath = join(root, arg.bundleRemotePath.slice(1));
          const res = await createSandboxBundle({
            sandboxRepoDir: ws,
            baseCommit: arg.baseCommit,
            branch: arg.branch,
            outputBundlePath: outPath,
          });
          return { hasChanges: res.hasChanges };
        },
      });

      expect(result.ok).toBe(true);
      expect(result.stdout.trim()).toBe("SANDBOX_OK");
      expect(result.receipt.outcome).toBe("captured");
      expect(result.receipt.workspace.baseCommit).toBe(baseCommit);
      expect(result.receipt.workspace.branch).toStartWith("scout/reviewer-sbx-sbx-");
      expect(result.receipt.workspace.resultCommit).toBeTruthy();
      expect(result.receipt.flaggedPaths).toEqual(["package.json"]);

      // Host working tree untouched; branch exists on host with baseCommit ancestry.
      expect(await git(repoDir, ["status", "--short"])).toBe("");
      await git(repoDir, [
        "merge-base",
        "--is-ancestor",
        baseCommit,
        result.receipt.workspace.resultCommit!,
      ]);

      // Lease transitioned cleanly to released and container was destroyed.
      const stored = store.get(result.receipt.leaseId);
      expect(stored?.state).toBe("released");
      expect(provider.destroyed.map((d) => d.resourceId)).toEqual([result.receipt.leaseId]);
    } finally {
      store.close();
    }
  });

  test("preserves sandbox volume as orphaned_with_changes if bundle admission fails", async () => {
    const repoDir = await makeTempDir("scout-sbx-exec-fail-repo-");
    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["config", "user.name", "Operator"]);
    await git(repoDir, ["config", "user.email", "op@openscout.local"]);
    await writeFile(join(repoDir, "README.md"), "# Host repo\n");
    await git(repoDir, ["add", "README.md"]);
    await git(repoDir, ["commit", "-m", "Initial"]);

    const provider = new LocalDirFakeSandboxProvider();
    const store = new SandboxLeaseStore(":memory:");

    try {
      const result = await executeSandboxedTurn({
        ownerNodeId: "node-1",
        provider,
        profile: "linux-clean",
        config: { provider: "oci", image: "fake:latest", network: "egress_allowlist" },
        projectRoot: repoDir,
        agentId: "reviewer",
        invocationId: "inv-fail",
        flightId: "flt-fail",
        prompt: "Simulate corrupt bundle",
        store,
        buildCommand: () => ({ command: ["bun", "-e", "console.log('ran')"] }),
        captureBundleInSandbox: async () => {
          throw new Error("corrupt bundle on capture");
        },
      });

      expect(result.ok).toBe(false);
      expect(result.receipt.outcome).toBe("failed");
      expect(result.error).toContain("corrupt bundle on capture");
      // Volume preserved: destroy must NOT be called when capture fails!
      expect(provider.destroyed).toEqual([]);
      expect(store.get(result.receipt.leaseId)?.state).toBe("orphaned_with_changes");
    } finally {
      store.close();
    }
  });

  test("default capture script handles both attached HEAD and detached HEAD edits without stubs", async () => {
    for (const detachHead of [false, true]) {
      const repoDir = await makeTempDir(`scout-sbx-default-cap-${detachHead ? "det" : "att"}-`);
      await git(repoDir, ["init", "-b", "main"]);
      await git(repoDir, ["config", "user.name", "Operator"]);
      await git(repoDir, ["config", "user.email", "op@openscout.local"]);
      await writeFile(join(repoDir, "README.md"), "# Host repo\n");
      await git(repoDir, ["add", "README.md"]);
      await git(repoDir, ["commit", "-m", "Initial"]);
      const baseCommit = await git(repoDir, ["rev-parse", "HEAD"]);

      const provider = new LocalDirFakeSandboxProvider();
      const store = new SandboxLeaseStore(":memory:");
      try {
        const result = await executeSandboxedTurn({
          ownerNodeId: "node-1",
          provider,
          profile: "linux-clean",
          config: { provider: "oci", image: "fake:latest", network: "none" },
          projectRoot: repoDir,
          agentId: "reviewer",
          invocationId: `inv-cap-${detachHead}`,
          flightId: `flt-cap-${detachHead}`,
          prompt: "Edit file",
          store,
          buildCommand: () => ({
            command: [
              "sh",
              "-c",
              detachHead
                ? 'git checkout --detach HEAD >/dev/null 2>&1 && echo "detached edit" > edit.txt'
                : 'echo "attached edit" > edit.txt',
            ],
          }),
        });
        expect(result.ok).toBe(true);
        expect(result.receipt.outcome).toBe("captured");
        expect(result.receipt.workspace.resultCommit).toBeTruthy();
        await git(repoDir, ["merge-base", "--is-ancestor", baseCommit, result.receipt.workspace.resultCommit!]);
        expect(store.get(result.receipt.leaseId)?.state).toBe("released");
      } finally {
        store.close();
      }
    }
  });

  test("generation-fenced cleanup skips destroy when reclaim claims ownership, and records failed when destroy throws", async () => {
    const repoDir = await makeTempDir("scout-sbx-fence-repo-");
    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["config", "user.name", "Operator"]);
    await git(repoDir, ["config", "user.email", "op@openscout.local"]);
    await writeFile(join(repoDir, "README.md"), "# Host repo\n");
    await git(repoDir, ["add", "README.md"]);
    await git(repoDir, ["commit", "-m", "Initial"]);

    // Case 1: reclaim claims ownership mid-turn -> stale executor must NOT stop or destroy.
    const provider1 = new LocalDirFakeSandboxProvider();
    const store1 = new SandboxLeaseStore(":memory:");
    try {
      const result = await executeSandboxedTurn({
        ownerNodeId: "node-1",
        provider: provider1,
        profile: "linux-clean",
        config: { provider: "oci", image: "fake:latest", network: "none" },
        projectRoot: repoDir,
        agentId: "reviewer",
        invocationId: "inv-fenced",
        flightId: "flt-fenced",
        prompt: "Steal ownership",
        store: store1,
        buildCommand: ({ leaseId }) => {
          // Simulate reclaimer bumping generation while executor is running.
          const current = store1.get(leaseId)!;
          store1.transition(leaseId, current.generation, {
            state: "orphaned_with_changes",
            bumpGeneration: true,
          });
          return { command: ["bun", "-e", "console.log('stale')"] };
        },
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("Lost ownership");
      expect(provider1.stopped).toEqual([]);
      expect(provider1.destroyed).toEqual([]);
      expect(store1.get(result.receipt.leaseId)?.state).toBe("orphaned_with_changes");
    } finally {
      store1.close();
    }

    // Case 2: provider.destroy throws -> lease is recorded `failed`, NEVER `released`.
    const provider2 = new LocalDirFakeSandboxProvider();
    provider2.failDestroy = true;
    const store2 = new SandboxLeaseStore(":memory:");
    try {
      const result = await executeSandboxedTurn({
        ownerNodeId: "node-1",
        provider: provider2,
        profile: "linux-clean",
        config: { provider: "oci", image: "fake:latest", network: "none" },
        projectRoot: repoDir,
        agentId: "reviewer",
        invocationId: "inv-destroy-fail",
        flightId: "flt-destroy-fail",
        prompt: "Destroy fails",
        store: store2,
        buildCommand: () => ({ command: ["bun", "-e", "console.log('ok')"] }),
      });
      expect(result.ok).toBe(false);
      expect(result.receipt.outcome).toBe("failed");
      expect(result.error).toContain("teardown failed");
      expect(store2.get(result.receipt.leaseId)?.state).toBe("failed");
      expect(store2.get(result.receipt.leaseId)?.error).toContain("teardown failed");
    } finally {
      store2.close();
    }
  });

  test("abort signal kills running sandbox process, preserves volume, and skips bundle admission", async () => {
    const repoDir = await makeTempDir("scout-sbx-abort-repo-");
    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["config", "user.name", "Operator"]);
    await git(repoDir, ["config", "user.email", "op@openscout.local"]);
    await writeFile(join(repoDir, "README.md"), "# Host repo\n");
    await git(repoDir, ["add", "README.md"]);
    await git(repoDir, ["commit", "-m", "Initial"]);

    const provider = new LocalDirFakeSandboxProvider();
    const store = new SandboxLeaseStore(":memory:");
    const controller = new AbortController();

    try {
      const result = await executeSandboxedTurn({
        ownerNodeId: "node-1",
        provider,
        profile: "linux-clean",
        config: { provider: "oci", image: "fake:latest", network: "none" },
        projectRoot: repoDir,
        agentId: "reviewer",
        invocationId: "inv-abort",
        flightId: "flt-abort",
        prompt: "Sleep forever",
        store,
        signal: controller.signal,
        buildCommand: () => {
          setTimeout(() => controller.abort(new Error("operator cancelled")), 60);
          return { command: ["sleep", "30"] };
        },
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("operator cancelled");
      expect(result.receipt.outcome).toBe("failed");
      expect(result.receipt.workspace.resultCommit).toBeUndefined();
      expect(provider.destroyed).toEqual([]);
      expect(store.get(result.receipt.leaseId)?.state).toBe("orphaned_with_changes");
    } finally {
      store.close();
    }
  });

  test("abort during copyOut cancels transfer and skips admission; overlapping reclaimer fences slow owner before destroy", async () => {
    const repoDir = await makeTempDir("scout-sbx-overlap-repo-");
    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["config", "user.name", "Operator"]);
    await git(repoDir, ["config", "user.email", "op@openscout.local"]);
    await writeFile(join(repoDir, "README.md"), "# Host repo\n");
    await git(repoDir, ["add", "README.md"]);
    await git(repoDir, ["commit", "-m", "Initial"]);

    // Case 1: abort fires during copyOut -> signal propagates, copyOut fails, volume preserved, no branch published.
    const abortCtrl = new AbortController();
    let copyOutSawSignal = false;
    const providerCopyAbort = new LocalDirFakeSandboxProvider();
    const origCopyOut = providerCopyAbort.copyOut.bind(providerCopyAbort);
    providerCopyAbort.copyOut = async (handle, input) => {
      copyOutSawSignal = Boolean(input.signal);
      abortCtrl.abort(new Error("cancelled during copyOut"));
      if (input.signal?.aborted) {
        return { ok: false, bytes: 0, path: input.toHostPath, error: "copyOut aborted" };
      }
      return origCopyOut(handle, input);
    };
    const store1 = new SandboxLeaseStore(":memory:");
    try {
      const res = await executeSandboxedTurn({
        ownerNodeId: "node-1",
        provider: providerCopyAbort,
        profile: "linux-clean",
        config: { provider: "oci", image: "fake:latest", network: "none" },
        projectRoot: repoDir,
        agentId: "reviewer",
        invocationId: "inv-copy-abort",
        flightId: "flt-copy-abort",
        prompt: "Edit then abort during copyOut",
        store: store1,
        signal: abortCtrl.signal,
        buildCommand: () => ({ command: ["sh", "-c", 'echo "x" > a.txt'] }),
      });
      expect(copyOutSawSignal).toBe(true);
      expect(res.ok).toBe(false);
      expect(res.receipt.workspace.resultCommit).toBeUndefined();
      expect(providerCopyAbort.destroyed).toEqual([]);
      expect(store1.get(res.receipt.leaseId)?.state).toBe("orphaned_with_changes");
    } finally {
      store1.close();
    }

    // Case 2: slow cleanup owner loses ownership during stop() to a second reclaimer that preserves dirty work ->
    // pre-destroy ownership fence prevents the slow owner from calling destroy() and returns ok: false!
    const store2 = new SandboxLeaseStore(":memory:");
    const providerSlowStop = new LocalDirFakeSandboxProvider();
    providerSlowStop.stop = async (handle) => {
      providerSlowStop.stopped.push(handle.resourceId);
      // Simulate clock advancing past stale grace window and another owner taking over & preserving the resource.
      const live = store2.get(handle.leaseId)!;
      const takeover = store2.claimForReclaim({
        leaseId: handle.leaseId,
        expectedGeneration: live.generation,
        provider: "oci",
        resourceId: handle.resourceId,
        now: live.lastHeartbeatAt + 120_000,
      });
      expect(takeover).not.toBeNull();
      store2.transition(handle.leaseId, takeover!.generation, {
        state: "orphaned_with_changes",
        bumpGeneration: true,
        error: "Preserved by second owner",
      });
    };
    try {
      const res2 = await executeSandboxedTurn({
        ownerNodeId: "node-1",
        provider: providerSlowStop,
        profile: "linux-clean",
        config: { provider: "oci", image: "fake:latest", network: "none" },
        projectRoot: repoDir,
        agentId: "reviewer",
        invocationId: "inv-slow-stop",
        flightId: "flt-slow-stop",
        prompt: "No-op with slow stop",
        store: store2,
        buildCommand: () => ({ command: ["bun", "-e", "console.log('done')"] }),
      });
      expect(res2.ok).toBe(false);
      expect(res2.receipt.outcome).toBe("failed");
      expect(res2.error).toContain("Lost ownership");
      expect(providerSlowStop.destroyed).toEqual([]);
      expect(store2.get(res2.receipt.leaseId)?.state).toBe("orphaned_with_changes");
    } finally {
      store2.close();
    }

    // Case 3: cancellation arriving AFTER the commit point (during teardown) still reports the published result.
    const lateAbort = new AbortController();
    const providerLateAbort = new LocalDirFakeSandboxProvider();
    providerLateAbort.stop = async (handle) => {
      providerLateAbort.stopped.push(handle.resourceId);
      lateAbort.abort(new Error("cancelled during teardown"));
    };
    const store3 = new SandboxLeaseStore(":memory:");
    try {
      const res3 = await executeSandboxedTurn({
        ownerNodeId: "node-1",
        provider: providerLateAbort,
        profile: "linux-clean",
        config: { provider: "oci", image: "fake:latest", network: "none" },
        projectRoot: repoDir,
        agentId: "reviewer",
        invocationId: "inv-late-abort",
        flightId: "flt-late-abort",
        prompt: "Commit then abort during teardown",
        store: store3,
        signal: lateAbort.signal,
        buildCommand: () => ({ command: ["sh", "-c", 'echo "published" > committed.txt'] }),
      });
      expect(res3.ok).toBe(true);
      expect(res3.receipt.outcome).toBe("captured");
      expect(res3.receipt.workspace.resultCommit).toBeTruthy();
      expect(store3.get(res3.receipt.leaseId)?.state).toBe("released");
    } finally {
      store3.close();
    }

    // Case 4: takeover while `destroy()` is pending reconciles destruction (never marks orphaned_with_changes)
    // and causes the superseded owner to report claim-loss failure on finalization.
    const store4 = new SandboxLeaseStore(":memory:");
    const providerSlowDestroy = new LocalDirFakeSandboxProvider();
    let reclaimerSawDestroying = false;
    let reclaimerAction: string | undefined;
    providerSlowDestroy.destroy = async (handle, opts) => {
      const live = store4.get(handle.leaseId)!;
      reclaimerSawDestroying = live.state === "destroying";
      // While destroy is pending, a second reclaimer arriving past the stale grace window
      // must reconcile destruction (destroy_clean -> released), NEVER declare preserve_dirty.
      const { SandboxManager } = await import("./manager.js");
      const reclaimerProvider = new LocalDirFakeSandboxProvider();
      reclaimerProvider.list = async () => [
        {
          provider: "oci",
          resourceId: handle.resourceId,
          leaseId: handle.leaseId,
          ownerNodeId: "node-1",
          generation: live.generation,
          running: false,
        },
      ];
      const mgr = new SandboxManager({
        ownerNodeId: "node-1",
        store: store4,
        providers: [reclaimerProvider],
        now: () => live.lastHeartbeatAt + 120_000,
        inspectDirty: async () => "dirty",
      });
      const rep = await mgr.reclaim({ dryRun: false });
      reclaimerAction = rep.candidates[0]?.action;
      providerSlowDestroy.destroyed.push({ resourceId: handle.resourceId, keepVolumes: opts.keepVolumes });
    };
    try {
      const res4 = await executeSandboxedTurn({
        ownerNodeId: "node-1",
        provider: providerSlowDestroy,
        profile: "linux-clean",
        config: { provider: "oci", image: "fake:latest", network: "none" },
        projectRoot: repoDir,
        agentId: "reviewer",
        invocationId: "inv-slow-destroy",
        flightId: "flt-slow-destroy",
        prompt: "Slow destroy takeover",
        store: store4,
        buildCommand: () => ({ command: ["bun", "-e", "console.log('ok')"] }),
      });
      expect(reclaimerSawDestroying).toBe(true);
      expect(reclaimerAction).toBe("destroy_clean");
      expect(store4.get(res4.receipt.leaseId)?.state).toBe("released");
      expect(res4.ok).toBe(false);
      expect(res4.error).toContain("Lost ownership");
    } finally {
      store4.close();
    }
  });
});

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

  async health(): Promise<SandboxProviderHealth> {
    return { id: "oci", available: true, engine: { name: "fake-oci", version: "1.0.0" }, checkedAt: Date.now() };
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
    const source = input.from.startsWith("/") ? join(root, input.from.slice(1)) : join(root, input.from);
    await copyFile(source, input.toHostPath);
    const info = await stat(input.toHostPath);
    return { ok: true, bytes: info.size, path: input.toHostPath };
  }

  async stop(): Promise<void> {}

  async destroy(handle: SandboxHandle, opts: { keepVolumes: boolean }): Promise<void> {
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
});

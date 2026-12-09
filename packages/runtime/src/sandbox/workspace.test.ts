import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { execSystemFile } from "../system-probes/exec.js";
import {
  admitSandboxBundle,
  createSandboxBundle,
  listSafeHarnessHomeFiles,
  prepareSandboxRepoSeed,
  SandboxWorkspaceError,
} from "./workspace.js";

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

async function createHostRepo(): Promise<{ repoDir: string; baseCommit: string }> {
  const repoDir = await makeTempDir("scout-sbx-host-repo-");
  await git(repoDir, ["init", "-b", "main"]);
  await git(repoDir, ["config", "user.name", "Scout Test"]);
  await git(repoDir, ["config", "user.email", "test@openscout.local"]);
  await writeFile(join(repoDir, "README.md"), "# Demo\n");
  await writeFile(join(repoDir, ".gitignore"), ".env\n");
  await writeFile(join(repoDir, ".env"), "TOP_SECRET=should-not-copy\n");
  await git(repoDir, ["add", "README.md", ".gitignore"]);
  await git(repoDir, ["commit", "-m", "Initial commit"]);
  const baseCommit = await git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, baseCommit };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("sandbox copy_in + bundle_out workspace handoff", () => {
  test("seeds a standalone git repo without host remotes or .env, and admits bundle safely", async () => {
    const { repoDir, baseCommit } = await createHostRepo();
    const hostConfigHashBefore = createHash("sha256")
      .update(await readFile(join(repoDir, ".git", "config")))
      .digest("hex");

    const seed = await prepareSandboxRepoSeed({
      projectRoot: repoDir,
      sandboxBranch: "scout/reviewer",
    });

    try {
      // Standalone .git directory (never a worktree pointer file), no host remotes, no .env.
      expect((await lstat(join(seed.stagingDir, ".git"))).isDirectory()).toBe(true);
      expect(await git(seed.stagingDir, ["remote"])).toBe("");
      expect(existsSync(join(seed.stagingDir, ".env"))).toBe(false);
      expect(seed.exposures).toEqual([]);

      // Simulate work inside sandbox: add a normal file + a sensitive hook file.
      await git(seed.stagingDir, ["config", "user.name", "Sandbox Agent"]);
      await git(seed.stagingDir, ["config", "user.email", "agent@openscout.local"]);
      await mkdir(join(seed.stagingDir, ".husky"), { recursive: true });
      await writeFile(join(seed.stagingDir, "src.txt"), "hello from sandbox\n");
      await writeFile(join(seed.stagingDir, ".husky", "pre-commit"), "echo hook\n");
      await git(seed.stagingDir, ["add", "src.txt", ".husky/pre-commit"]);
      await git(seed.stagingDir, ["commit", "-m", "Sandbox change"]);

      // Also plant malicious Git config inside the sandbox repo to verify host never reads it.
      const markerPath = join(await makeTempDir("scout-sbx-marker-"), "pwned.txt");
      await git(seed.stagingDir, ["config", "core.fsmonitor", `touch ${markerPath}`]);
      await git(seed.stagingDir, ["config", "filter.evil.clean", `touch ${markerPath}`]);
      await git(seed.stagingDir, ["config", "core.hooksPath", ".husky"]);

      const bundleDir = await makeTempDir("scout-sbx-bundle-");
      const bundleOut = join(bundleDir, "result.bundle");
      const bundled = await createSandboxBundle({
        sandboxRepoDir: seed.stagingDir,
        baseCommit,
        branch: "scout/reviewer",
        outputBundlePath: bundleOut,
      });
      expect(bundled.hasChanges).toBe(true);

      const admitted = await admitSandboxBundle({
        projectRoot: repoDir,
        bundlePath: bundleOut,
        leaseId: "lease-42",
        agentId: "reviewer",
        baseCommit,
        expectedSourceBranch: "scout/reviewer",
      });

      expect(admitted.resultBranch).toBe("scout/reviewer-sbx-lease-42");
      expect(admitted.baseCommit).toBe(baseCommit);
      expect(admitted.changedPaths).toEqual([".husky/pre-commit", "src.txt"]);
      expect(admitted.flaggedPaths).toEqual([".husky/pre-commit"]);

      // Host repo state and .git/config remain untouched; malicious sandbox config never fired.
      const hostConfigHashAfter = createHash("sha256")
        .update(await readFile(join(repoDir, ".git", "config")))
        .digest("hex");
      expect(hostConfigHashAfter).toBe(hostConfigHashBefore);
      expect(await git(repoDir, ["status", "--short"])).toBe("");
      expect(await git(repoDir, ["rev-parse", "HEAD"])).toBe(baseCommit);
      expect(existsSync(markerPath)).toBe(false);

      // Ancestry check passes on host.
      await git(repoDir, ["merge-base", "--is-ancestor", baseCommit, admitted.resultCommit]);
    } finally {
      await seed.cleanup();
    }
  });

  test("records explicitly allowlisted workspaceInclude files as exposures", async () => {
    const { repoDir } = await createHostRepo();
    const seed = await prepareSandboxRepoSeed({
      projectRoot: repoDir,
      workspaceInclude: [".env"],
    });
    try {
      expect(existsSync(join(seed.stagingDir, ".env"))).toBe(true);
      expect(seed.exposures).toEqual(["workspace:.env"]);
    } finally {
      await seed.cleanup();
    }
  });

  test("rejects bundles that introduce gitlinks (nested repositories)", async () => {
    const { repoDir, baseCommit } = await createHostRepo();
    const seed = await prepareSandboxRepoSeed({
      projectRoot: repoDir,
      sandboxBranch: "scout/reviewer",
    });
    try {
      await git(seed.stagingDir, ["config", "user.name", "Sandbox Agent"]);
      await git(seed.stagingDir, ["config", "user.email", "agent@openscout.local"]);
      // Directly insert a 160000 gitlink entry into the index.
      await git(seed.stagingDir, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${baseCommit},nested-subrepo`,
      ]);
      await git(seed.stagingDir, ["commit", "-m", "Add gitlink"]);

      const bundleOut = join(await makeTempDir("scout-sbx-gitlink-"), "result.bundle");
      await createSandboxBundle({
        sandboxRepoDir: seed.stagingDir,
        baseCommit,
        branch: "scout/reviewer",
        outputBundlePath: bundleOut,
      });

      await expect(
        admitSandboxBundle({
          projectRoot: repoDir,
          bundlePath: bundleOut,
          leaseId: "lease-gitlink",
          agentId: "reviewer",
          baseCommit,
        }),
      ).rejects.toThrow(SandboxWorkspaceError);
    } finally {
      await seed.cleanup();
    }
  });

  test("refuses symlinks planted inside observed harness-home directories", async () => {
    const homeDir = await makeTempDir("scout-sbx-harness-home-");
    const secretFile = join(await makeTempDir("scout-sbx-host-secret-"), "id_ed25519");
    await writeFile(secretFile, "PRIVATE KEY");
    await writeFile(join(homeDir, "session.jsonl"), "{\"ok\":true}\n");
    await symlink(secretFile, join(homeDir, "escape.jsonl"));

    const result = await listSafeHarnessHomeFiles(homeDir);
    expect(result.files).toEqual([join(homeDir, "session.jsonl")]);
    expect(result.rejectedSymlinks).toEqual(["escape.jsonl"]);
  });
});

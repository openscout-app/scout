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
  readSafeHarnessHomeFile,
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
  test("seeds a standalone git repo without host remotes, reflogs, or .env, and admits bundle create-only", async () => {
    const { repoDir, baseCommit } = await createHostRepo();
    const hostConfigHashBefore = createHash("sha256")
      .update(await readFile(join(repoDir, ".git", "config")))
      .digest("hex");

    const seed = await prepareSandboxRepoSeed({
      projectRoot: repoDir,
      sandboxBranch: "scout/reviewer",
    });

    try {
      // Standalone .git directory, no host remotes, no reflogs, no host path in config, no .env.
      expect((await lstat(join(seed.stagingDir, ".git"))).isDirectory()).toBe(true);
      expect(await git(seed.stagingDir, ["remote"])).toBe("");
      expect(existsSync(join(seed.stagingDir, ".git", "logs"))).toBe(false);
      expect(existsSync(join(seed.stagingDir, ".git", "FETCH_HEAD"))).toBe(false);
      expect(await readFile(join(seed.stagingDir, ".git", "config"), "utf8")).not.toContain(repoDir);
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

      // Re-admitting the same lease refuses to overwrite the existing branch (create-only).
      await expect(
        admitSandboxBundle({
          projectRoot: repoDir,
          bundlePath: bundleOut,
          leaseId: "lease-42",
          agentId: "reviewer",
          baseCommit,
          expectedSourceBranch: "scout/reviewer",
        }),
      ).rejects.toMatchObject({ code: "bundle_branch_exists" });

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

  test("records explicitly allowlisted workspaceInclude files and rejects symlinked parents or .GIT aliases", async () => {
    const { repoDir } = await createHostRepo();
    const outsideDir = await makeTempDir("scout-sbx-outside-");
    await writeFile(join(outsideDir, "secret.txt"), "HOST_SECRET");
    await symlink(outsideDir, join(repoDir, "linked-dir"));

    // Valid regular file succeeds and is recorded as exposure.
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

    // Regular file reached through a symlinked parent directory is rejected.
    await expect(
      prepareSandboxRepoSeed({
        projectRoot: repoDir,
        workspaceInclude: ["linked-dir/secret.txt"],
      }),
    ).rejects.toMatchObject({ code: "invalid_workspace_include" });

    // Case-insensitive .GIT targeting is rejected.
    await expect(
      prepareSandboxRepoSeed({
        projectRoot: repoDir,
        workspaceInclude: [".GIT/config"],
      }),
    ).rejects.toMatchObject({ code: "invalid_workspace_include" });
  });

  test("rejects bundles that introduce gitlinks in any commit without polluting host objects", async () => {
    const { repoDir, baseCommit } = await createHostRepo();
    const seed = await prepareSandboxRepoSeed({
      projectRoot: repoDir,
      sandboxBranch: "scout/reviewer",
    });
    try {
      await git(seed.stagingDir, ["config", "user.name", "Sandbox Agent"]);
      await git(seed.stagingDir, ["config", "user.email", "agent@openscout.local"]);
      // Commit 1 adds a gitlink; commit 2 removes it so tip looks clean!
      await git(seed.stagingDir, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${baseCommit},nested-subrepo`,
      ]);
      await git(seed.stagingDir, ["commit", "-m", "Add gitlink"]);
      const gitlinkCommit = await git(seed.stagingDir, ["rev-parse", "HEAD"]);
      await git(seed.stagingDir, ["rm", "--cached", "nested-subrepo"]);
      await writeFile(join(seed.stagingDir, "clean.txt"), "clean tip\n");
      await git(seed.stagingDir, ["add", "clean.txt"]);
      await git(seed.stagingDir, ["commit", "-m", "Remove gitlink at tip"]);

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
      ).rejects.toMatchObject({ code: "bundle_gitlink_rejected" });

      // Quarantine verification means the rejected commit object was NEVER imported into host .git/objects.
      await expect(git(repoDir, ["cat-file", "-e", gitlinkCommit])).rejects.toThrow();
    } finally {
      await seed.cleanup();
    }
  });

  test("refuses symlinks planted inside observed harness-home directories on list and descriptor read", async () => {
    const homeDir = await makeTempDir("scout-sbx-harness-home-");
    const secretFile = join(await makeTempDir("scout-sbx-host-secret-"), "id_ed25519");
    await writeFile(secretFile, "PRIVATE KEY");
    await writeFile(join(homeDir, "session.jsonl"), "{\"ok\":true}\n");
    await symlink(secretFile, join(homeDir, "escape.jsonl"));

    const result = await listSafeHarnessHomeFiles(homeDir);
    expect(result.files).toEqual([join(homeDir, "session.jsonl")]);
    expect(result.rejectedSymlinks).toEqual(["escape.jsonl"]);

    const safeContent = await readSafeHarnessHomeFile(homeDir, "session.jsonl");
    expect(safeContent.toString("utf8")).toBe("{\"ok\":true}\n");
    await expect(readSafeHarnessHomeFile(homeDir, "escape.jsonl")).rejects.toThrow(SandboxWorkspaceError);
  });

  test("rolls back published host branch ref if ownership is lost right after update-ref commit point", async () => {
    const { repoDir, baseCommit } = await createHostRepo();
    const seed = await prepareSandboxRepoSeed({
      projectRoot: repoDir,
      sandboxBranch: "scout/reviewer",
    });
    try {
      await git(seed.stagingDir, ["config", "user.name", "Sandbox Agent"]);
      await git(seed.stagingDir, ["config", "user.email", "agent@openscout.local"]);
      await writeFile(join(seed.stagingDir, "race.txt"), "raced commit\n");
      await git(seed.stagingDir, ["add", "race.txt"]);
      await git(seed.stagingDir, ["commit", "-m", "Race commit"]);

      const bundleOut = join(await makeTempDir("scout-sbx-race-"), "result.bundle");
      await createSandboxBundle({
        sandboxRepoDir: seed.stagingDir,
        baseCommit,
        branch: "scout/reviewer",
        outputBundlePath: bundleOut,
      });

      // Allow pre-checks (1=start, 2=pre-fetch, 3=pre-update-ref), then fail on post-update-ref check (4).
      let checks = 0;
      await expect(
        admitSandboxBundle({
          projectRoot: repoDir,
          bundlePath: bundleOut,
          leaseId: "lease-race",
          agentId: "reviewer",
          baseCommit,
          expectedSourceBranch: "scout/reviewer",
          assertStillOwned: () => {
            checks += 1;
            if (checks >= 4) {
              throw new Error("concurrent cancellation raced update-ref");
            }
          },
        }),
      ).rejects.toThrow("concurrent cancellation raced update-ref");

      // Exact published branch ref must have been rolled back!
      const branches = await git(repoDir, ["branch", "--list", "scout/reviewer-sbx-lease-race"]);
      expect(branches).toBe("");
    } finally {
      await seed.cleanup();
    }
  });
});

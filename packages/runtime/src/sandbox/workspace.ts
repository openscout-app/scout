/**
 * Sandbox workspace handoff: `copy_in` + `bundle_out`.
 *
 * Direct worktree bind-mounts are intentionally excluded because a linked
 * worktree's `.git` file points to the host's shared `.git` common directory,
 * exposing sibling worktrees and allowing host code execution via `.git/config`
 * (`core.fsmonitor`, `filter.*.clean`, `core.hooksPath`).
 *
 * Instead:
 * 1. Seed a standalone shallow clone with host remotes stripped (`prepareSandboxRepoSeed`).
 * 2. Capture commits inside the sandbox as a Git bundle (`createSandboxBundle`).
 * 3. Verify and admit the bundle on the host into a dedicated branch ref without
 *    touching the operator's working tree or `.git/config` (`admitSandboxBundle`).
 */

import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import {
  flagSensitiveSandboxPaths,
  SANDBOX_DEFAULTS,
} from "@openscout/protocol";
import { execSystemFile } from "../system-probes/exec.js";

export class SandboxWorkspaceError extends Error {
  constructor(
    readonly code:
      | "invalid_workspace_include"
      | "seed_failed"
      | "bundle_too_large"
      | "bundle_invalid"
      | "bundle_ref_violation"
      | "bundle_ancestry_violation"
      | "bundle_gitlink_rejected"
      | "bundle_object_cap_exceeded"
      | "unsafe_harness_home_path",
    message: string,
  ) {
    super(message);
    this.name = "SandboxWorkspaceError";
  }
}

export type PreparedSandboxRepoSeed = {
  stagingDir: string;
  tarPath: string;
  baseCommit: string;
  branch: string;
  exposures: string[];
  cleanup(): Promise<void>;
};

export type AdmittedSandboxBundle = {
  baseCommit: string;
  resultBranch: string;
  resultCommit: string;
  changedPaths: string[];
  flaggedPaths: string[];
  bundleBytes: number;
};

async function runGit(cwd: string, args: readonly string[], timeoutMs = 30_000): Promise<string> {
  const result = await execSystemFile("git", args, { cwd, timeoutMs });
  return result.stdout.trim();
}

function validateRelativeIncludePath(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed || isAbsolute(trimmed) || trimmed.includes("\0")) {
    throw new SandboxWorkspaceError(
      "invalid_workspace_include",
      `Workspace include path must be a relative path: ${entry}`,
    );
  }
  const normalized = normalize(trimmed).replace(/^\/+/, "");
  if (normalized === ".." || normalized.startsWith("../") || normalized === ".git" || normalized.startsWith(".git/")) {
    throw new SandboxWorkspaceError(
      "invalid_workspace_include",
      `Workspace include path cannot escape the repository or target .git: ${entry}`,
    );
  }
  return normalized;
}

function sanitizeBranchSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "agent";
}

/**
 * Create a standalone shallow Git repository clone with zero host paths and
 * pack it as a tarball ready for `provider.copyIn`.
 */
export async function prepareSandboxRepoSeed(input: {
  projectRoot: string;
  baseRef?: string;
  sandboxBranch?: string;
  workspaceInclude?: readonly string[];
}): Promise<PreparedSandboxRepoSeed> {
  const projectRoot = resolve(input.projectRoot);
  const workDir = await mkdtemp(join(tmpdir(), "scout-sbx-seed-"));
  const stagingDir = join(workDir, "repo");
  const tarPath = join(workDir, "repo.tar");
  const cleanup = async () => {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    const resolvedBaseRef = input.baseRef?.trim() || "HEAD";
    const baseCommit = await runGit(projectRoot, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${resolvedBaseRef}^{commit}`,
    ]);
    const headBranch = input.baseRef?.trim()
      ? undefined
      : await runGit(projectRoot, ["symbolic-ref", "--short", "HEAD"]).catch(() => undefined);

    const cloneArgs = ["clone", "--no-local", "--no-hardlinks", "--depth", "1"];
    if (headBranch) {
      cloneArgs.push("--branch", headBranch);
    }
    cloneArgs.push(projectRoot, stagingDir);
    await execSystemFile("git", cloneArgs, { cwd: workDir, timeoutMs: 60_000 });

    // If a specific non-HEAD commit or ref was requested, fetch just that commit into the standalone clone.
    if (input.baseRef?.trim()) {
      await execSystemFile(
        "git",
        ["fetch", "--depth", "1", projectRoot, baseCommit],
        { cwd: stagingDir, timeoutMs: 60_000 },
      );
      await execSystemFile(
        "git",
        ["checkout", "--detach", baseCommit],
        { cwd: stagingDir, timeoutMs: 15_000 },
      );
    }

    const sandboxBranch = input.sandboxBranch?.trim() || "scout/sandbox";
    await execSystemFile("git", ["checkout", "-B", sandboxBranch, baseCommit], {
      cwd: stagingDir,
      timeoutMs: 15_000,
    });

    // Strip host remote pointers so the sandbox carries zero host filesystem paths.
    await execSystemFile("git", ["remote", "remove", "origin"], {
      cwd: stagingDir,
      timeoutMs: 10_000,
    }).catch(() => undefined);

    const exposures: string[] = [];
    for (const rawInclude of input.workspaceInclude ?? []) {
      const relPath = validateRelativeIncludePath(rawInclude);
      const sourcePath = resolve(projectRoot, relPath);
      const relCheck = relative(projectRoot, sourcePath);
      if (relCheck.startsWith("..") || isAbsolute(relCheck)) {
        throw new SandboxWorkspaceError(
          "invalid_workspace_include",
          `Workspace include escapes repository root: ${rawInclude}`,
        );
      }
      const sourceStat = await lstat(sourcePath);
      if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
        throw new SandboxWorkspaceError(
          "invalid_workspace_include",
          `Workspace include must be a regular file (no symlinks): ${rawInclude}`,
        );
      }
      const destPath = join(stagingDir, relPath);
      await mkdir(dirname(destPath), { recursive: true });
      await copyFile(sourcePath, destPath);
      exposures.push(`workspace:${relPath}`);
    }

    await execSystemFile("tar", ["-cf", tarPath, "-C", stagingDir, "."], {
      cwd: workDir,
      timeoutMs: 60_000,
    });

    return {
      stagingDir,
      tarPath,
      baseCommit,
      branch: sandboxBranch,
      exposures,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    if (error instanceof SandboxWorkspaceError) throw error;
    throw new SandboxWorkspaceError(
      "seed_failed",
      `Failed to prepare sandbox repository seed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Create a Git bundle from a standalone sandbox repository directory.
 * Runs hooks disabled and packages only `<baseCommit>..<branch>`.
 */
export async function createSandboxBundle(input: {
  sandboxRepoDir: string;
  baseCommit: string;
  branch: string;
  outputBundlePath: string;
}): Promise<{ hasChanges: boolean; headCommit: string; bundlePath?: string }> {
  const repoDir = resolve(input.sandboxRepoDir);
  const headCommit = await runGit(repoDir, ["rev-parse", "--verify", input.branch]);
  if (headCommit === input.baseCommit) {
    return { hasChanges: false, headCommit };
  }
  await mkdir(dirname(input.outputBundlePath), { recursive: true });
  await execSystemFile(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "bundle",
      "create",
      input.outputBundlePath,
      `${input.baseCommit}..${input.branch}`,
    ],
    { cwd: repoDir, timeoutMs: 30_000 },
  );
  return { hasChanges: true, headCommit, bundlePath: input.outputBundlePath };
}

/**
 * Verify and admit a Git bundle returned by a sandbox onto the host repository
 * as a dedicated branch ref (`refs/heads/scout/<agent>-sbx-<leaseId>`).
 *
 * Host Git never reads untrusted `.git/config` from the sandbox and never
 * touches the operator's working tree or existing worktrees.
 */
export async function admitSandboxBundle(input: {
  projectRoot: string;
  bundlePath: string;
  leaseId: string;
  agentId: string;
  baseCommit: string;
  expectedSourceBranch?: string;
  maxBytes?: number;
  maxObjects?: number;
}): Promise<AdmittedSandboxBundle> {
  const projectRoot = resolve(input.projectRoot);
  const bundlePath = resolve(input.bundlePath);
  const maxBytes = input.maxBytes ?? SANDBOX_DEFAULTS.maxBundleBytes;
  const maxObjects = input.maxObjects ?? SANDBOX_DEFAULTS.maxBundleObjects;

  const bundleStat = await stat(bundlePath);
  if (bundleStat.size > maxBytes) {
    throw new SandboxWorkspaceError(
      "bundle_too_large",
      `Sandbox bundle exceeds maxBytes (${bundleStat.size} > ${maxBytes}).`,
    );
  }

  // 1. Inspect refs listed in the bundle before fetching anything.
  const listHeadsOut = await runGit(projectRoot, ["bundle", "list-heads", bundlePath]).catch((error) => {
    throw new SandboxWorkspaceError(
      "bundle_invalid",
      `Unable to read sandbox bundle headers: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  const headLines = listHeadsOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (headLines.length !== 1) {
    throw new SandboxWorkspaceError(
      "bundle_ref_violation",
      `Sandbox bundle must carry exactly one ref; found ${headLines.length}.`,
    );
  }

  const [bundleSha, bundleRef] = headLines[0]!.split(/\s+/);
  if (!bundleSha || !bundleRef || !bundleRef.startsWith("refs/heads/")) {
    throw new SandboxWorkspaceError(
      "bundle_ref_violation",
      `Sandbox bundle ref must be under refs/heads/ (tags and special refs are refused): ${bundleRef ?? "(missing)"}.`,
    );
  }
  if (input.expectedSourceBranch && bundleRef !== `refs/heads/${input.expectedSourceBranch}`) {
    throw new SandboxWorkspaceError(
      "bundle_ref_violation",
      `Sandbox bundle ref ${bundleRef} does not match expected refs/heads/${input.expectedSourceBranch}.`,
    );
  }

  // 2. Verify prerequisites against host repository without mutating refs.
  await execSystemFile("git", ["bundle", "verify", bundlePath], {
    cwd: projectRoot,
    timeoutMs: 30_000,
  }).catch((error) => {
    throw new SandboxWorkspaceError(
      "bundle_invalid",
      `Sandbox bundle failed git bundle verify: ${error instanceof Error ? error.message : String(error)}`,
    );
  });

  // 3. Fetch into a temporary staging ref under refs/scout-staging/ first so we can
  //    check ancestry, gitlinks, and object caps before publishing the branch.
  const safeAgent = sanitizeBranchSegment(input.agentId);
  const safeLease = sanitizeBranchSegment(input.leaseId);
  const resultBranch = `scout/${safeAgent}-sbx-${safeLease}`;
  const stagingRef = `refs/scout-sandbox-staging/${safeLease}`;
  const finalRef = `refs/heads/${resultBranch}`;

  const cleanupStagingRef = async () => {
    await execSystemFile("git", ["update-ref", "-d", stagingRef], {
      cwd: projectRoot,
      timeoutMs: 10_000,
    }).catch(() => undefined);
  };

  try {
    await execSystemFile(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "fetch",
        "--no-tags",
        bundlePath,
        `${bundleRef}:${stagingRef}`,
      ],
      { cwd: projectRoot, timeoutMs: 30_000 },
    );

    const resultCommit = await runGit(projectRoot, ["rev-parse", "--verify", stagingRef]);

    // 4. Ancestry check: baseCommit must be an ancestor of resultCommit.
    await execSystemFile("git", ["merge-base", "--is-ancestor", input.baseCommit, resultCommit], {
      cwd: projectRoot,
      timeoutMs: 15_000,
    }).catch(() => {
      throw new SandboxWorkspaceError(
        "bundle_ancestry_violation",
        `Sandbox commit ${resultCommit} does not descend from baseCommit ${input.baseCommit}.`,
      );
    });

    // 5. Object count cap on the range baseCommit..resultCommit.
    const objectLines = await runGit(projectRoot, [
      "rev-list",
      "--objects",
      `${input.baseCommit}..${resultCommit}`,
    ]);
    const objectCount = objectLines ? objectLines.split(/\r?\n/).filter(Boolean).length : 0;
    if (objectCount > maxObjects) {
      throw new SandboxWorkspaceError(
        "bundle_object_cap_exceeded",
        `Sandbox bundle introduces ${objectCount} objects (cap: ${maxObjects}).`,
      );
    }

    // 6. Reject gitlinks (mode 160000 / nested repositories) across introduced commits.
    const treeEntries = await runGit(projectRoot, ["ls-tree", "-r", resultCommit]);
    for (const line of treeEntries.split(/\r?\n/)) {
      if (line.startsWith("160000 ")) {
        throw new SandboxWorkspaceError(
          "bundle_gitlink_rejected",
          `Sandbox commit introduces a gitlink / nested repository entry: ${line}`,
        );
      }
    }

    // 7. Collect changed paths and flag hook/script files for operator review.
    const diffNamesOut = await runGit(projectRoot, [
      "diff",
      "--name-only",
      `${input.baseCommit}..${resultCommit}`,
    ]);
    const changedPaths = diffNamesOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const flaggedPaths = flagSensitiveSandboxPaths(changedPaths);

    // 8. Promote stagingRef -> refs/heads/scout/<agent>-sbx-<leaseId>.
    await execSystemFile("git", ["update-ref", finalRef, resultCommit], {
      cwd: projectRoot,
      timeoutMs: 10_000,
    });
    await cleanupStagingRef();

    return {
      baseCommit: input.baseCommit,
      resultBranch,
      resultCommit,
      changedPaths,
      flaggedPaths,
      bundleBytes: bundleStat.size,
    };
  } catch (error) {
    await cleanupStagingRef();
    if (error instanceof SandboxWorkspaceError) throw error;
    throw new SandboxWorkspaceError(
      "bundle_invalid",
      `Failed to admit sandbox bundle: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Safely enumerate readable regular files inside a sandbox-written harness-home
 * directory. Refuses symlinks and skips files larger than `maxFileBytes` so
 * host transcript observers cannot be tricked into reading arbitrary host files.
 */
export async function listSafeHarnessHomeFiles(
  harnessHomeDir: string,
  maxFileBytes = SANDBOX_DEFAULTS.maxHarnessHomeFileBytes,
): Promise<{ files: string[]; rejectedSymlinks: string[]; skippedOversized: string[] }> {
  const root = resolve(harnessHomeDir);
  const files: string[] = [];
  const rejectedSymlinks: string[] = [];
  const skippedOversized: string[] = [];

  const rootStat = await lstat(root).catch(() => null);
  if (!rootStat) return { files, rejectedSymlinks, skippedOversized };
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SandboxWorkspaceError(
      "unsafe_harness_home_path",
      `Sandbox harness-home path must be a regular directory, not a symlink: ${root}`,
    );
  }

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const entryStat = await lstat(fullPath);
      if (entryStat.isSymbolicLink()) {
        rejectedSymlinks.push(relative(root, fullPath));
        continue;
      }
      if (entryStat.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (entryStat.isFile()) {
        if (entryStat.size > maxFileBytes) {
          skippedOversized.push(relative(root, fullPath));
          continue;
        }
        files.push(fullPath);
      }
    }
  };

  await walk(root);
  return { files, rejectedSymlinks, skippedOversized };
}

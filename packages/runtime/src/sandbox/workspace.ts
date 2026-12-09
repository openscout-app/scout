/**
 * Sandbox workspace handoff: `copy_in` + `bundle_out`.
 *
 * Direct worktree bind-mounts are intentionally excluded because a linked
 * worktree's `.git` file points to the host's shared `.git` common directory,
 * exposing sibling worktrees and allowing host code execution via `.git/config`
 * (`core.fsmonitor`, `filter.*.clean`, `core.hooksPath`).
 *
 * Instead:
 * 1. Seed a standalone shallow clone with host remotes, reflogs, and FETCH_HEAD
 *    stripped (`prepareSandboxRepoSeed`).
 * 2. Capture commits inside the sandbox as a Git bundle (`createSandboxBundle`).
 * 3. Verify the bundle in an isolated temporary quarantine repository (checking
 *    refs, advertised OID, ancestry, object count, unpacked byte cap, and
 *    introduced gitlinks across every commit) before importing approved objects
 *    into a create-only host branch ref (`admitSandboxBundle`).
 */

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  flagSensitiveSandboxPaths,
  SANDBOX_DEFAULTS,
} from "@openscout/protocol";
import { execSystemFile } from "../system-probes/exec.js";

const ZERO_OID = "0000000000000000000000000000000000000000";

const SAFE_GIT_CONFIG_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.external=",
] as const;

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
      | "bundle_unpacked_cap_exceeded"
      | "bundle_branch_exists"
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

async function runGit(
  cwd: string,
  args: readonly string[],
  options: { timeoutMs?: number; input?: string } = {},
): Promise<string> {
  const result = await execSystemFile("git", args, {
    cwd,
    timeoutMs: options.timeoutMs ?? 30_000,
    ...(options.input !== undefined ? { input: options.input } : {}),
  });
  return result.stdout.trim();
}

function validateRelativeIncludePath(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed || isAbsolute(trimmed) || trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new SandboxWorkspaceError(
      "invalid_workspace_include",
      `Workspace include path must be a relative POSIX path: ${entry}`,
    );
  }
  const normalized = normalize(trimmed).replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) {
    throw new SandboxWorkspaceError(
      "invalid_workspace_include",
      `Workspace include path cannot be empty: ${entry}`,
    );
  }
  for (const segment of segments) {
    if (segment === "." || segment === ".." || segment.toLowerCase() === ".git") {
      throw new SandboxWorkspaceError(
        "invalid_workspace_include",
        `Workspace include path cannot traverse directories or target .git: ${entry}`,
      );
    }
  }
  return segments.join("/");
}

function sanitizeBranchSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "agent";
}

function validateSandboxBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (
    !trimmed
    || trimmed.startsWith("-")
    || trimmed.startsWith("/")
    || trimmed.endsWith("/")
    || trimmed.includes("..")
    || trimmed.includes("//")
    || trimmed.includes("\0")
    || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(trimmed)
  ) {
    throw new SandboxWorkspaceError(
      "seed_failed",
      `Invalid sandbox branch name: ${branch}`,
    );
  }
  return trimmed;
}

/**
 * Walk every component of `relativePath` under `rootDir`, verifying that no
 * existing component is a symlink. When `requireAllExist` is true, every
 * component must exist and intermediate segments must be directories.
 */
async function assertNoSymlinkComponents(
  rootDir: string,
  relativePath: string,
  options: { requireAllExist: boolean },
): Promise<string[]> {
  const segments = relativePath.split("/").filter(Boolean);
  let cursor = rootDir;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    const isLast = i === segments.length - 1;
    let st: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      st = await lstat(cursor);
    } catch {
      if (options.requireAllExist) {
        throw new SandboxWorkspaceError(
          "invalid_workspace_include",
          `Workspace include path does not exist: ${relativePath}`,
        );
      }
      return segments;
    }
    if (st.isSymbolicLink()) {
      throw new SandboxWorkspaceError(
        "invalid_workspace_include",
        `Workspace include path traverses or targets a symlink: ${relativePath}`,
      );
    }
    if (!isLast && !st.isDirectory()) {
      throw new SandboxWorkspaceError(
        "invalid_workspace_include",
        `Workspace include parent is not a directory: ${relativePath}`,
      );
    }
  }
  return segments;
}

/**
 * Copy a single regular file from `projectRoot/relPath` into `stagingDir/relPath`
 * without following symlinks in any path component on either side.
 */
async function copyIncludeFileNoFollow(
  projectRoot: string,
  stagingDir: string,
  relPath: string,
): Promise<void> {
  const segments = await assertNoSymlinkComponents(projectRoot, relPath, { requireAllExist: true });
  const sourcePath = resolve(projectRoot, relPath);
  const canonicalRoot = await realpath(projectRoot);
  const canonicalSource = await realpath(sourcePath);
  const canonicalRel = relative(canonicalRoot, canonicalSource);
  if (!canonicalRel || canonicalRel === ".." || canonicalRel.startsWith(`..${sep}`) || isAbsolute(canonicalRel)) {
    throw new SandboxWorkspaceError(
      "invalid_workspace_include",
      `Workspace include resolves outside repository root: ${relPath}`,
    );
  }

  // Verify destination side has no symlinks in any existing component or existing leaf.
  await assertNoSymlinkComponents(stagingDir, relPath, { requireAllExist: false });
  let destCursor = stagingDir;
  for (let i = 0; i < segments.length - 1; i++) {
    destCursor = join(destCursor, segments[i]!);
    await mkdir(destCursor, { mode: 0o700 }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      const st = await lstat(destCursor);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new SandboxWorkspaceError(
          "invalid_workspace_include",
          `Staging destination parent is unsafe (symlink or non-directory): ${relPath}`,
        );
      }
    });
  }

  const destPath = join(stagingDir, relPath);
  const existingDest = await lstat(destPath).catch(() => null);
  if (existingDest) {
    if (existingDest.isSymbolicLink() || !existingDest.isFile()) {
      throw new SandboxWorkspaceError(
        "invalid_workspace_include",
        `Staging destination already exists as a symlink or non-file: ${relPath}`,
      );
    }
    await unlink(destPath);
  }

  const srcHandle = await open(sourcePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const srcStat = await srcHandle.stat();
    if (!srcStat.isFile()) {
      throw new SandboxWorkspaceError(
        "invalid_workspace_include",
        `Workspace include must be a regular file: ${relPath}`,
      );
    }
    const content = await srcHandle.readFile();
    const dstHandle = await open(
      destPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      await dstHandle.writeFile(content);
    } finally {
      await dstHandle.close();
    }
  } finally {
    await srcHandle.close();
  }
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
    cloneArgs.push("--", projectRoot, stagingDir);
    await execSystemFile("git", cloneArgs, { cwd: workDir, timeoutMs: 60_000 });

    // If a specific non-HEAD commit or ref was requested, fetch just that commit into the standalone clone.
    if (input.baseRef?.trim()) {
      await execSystemFile(
        "git",
        ["fetch", "--depth", "1", "--", projectRoot, baseCommit],
        { cwd: stagingDir, timeoutMs: 60_000 },
      );
      await execSystemFile(
        "git",
        ["checkout", "--detach", baseCommit],
        { cwd: stagingDir, timeoutMs: 15_000 },
      );
    }

    const sandboxBranch = validateSandboxBranchName(input.sandboxBranch?.trim() || "scout/sandbox");
    await execSystemFile("git", ["checkout", "-B", sandboxBranch, baseCommit], {
      cwd: stagingDir,
      timeoutMs: 15_000,
    });

    // Strip host remote pointers and metadata that retain local filesystem paths.
    const remotesOut = await runGit(stagingDir, ["remote"]);
    const remotes = remotesOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (const remote of remotes) {
      await execSystemFile("git", ["remote", "remove", remote], {
        cwd: stagingDir,
        timeoutMs: 10_000,
      });
    }
    await rm(join(stagingDir, ".git", "FETCH_HEAD"), { force: true });
    await rm(join(stagingDir, ".git", "ORIG_HEAD"), { force: true });
    await rm(join(stagingDir, ".git", "logs"), { recursive: true, force: true });

    const gitConfig = await readFile(join(stagingDir, ".git", "config"), "utf8");
    const canonicalProjectRoot = await realpath(projectRoot).catch(() => projectRoot);
    if (gitConfig.includes(projectRoot) || gitConfig.includes(canonicalProjectRoot)) {
      throw new SandboxWorkspaceError(
        "seed_failed",
        "Sanitized sandbox .git/config still contains host project path.",
      );
    }

    const exposures: string[] = [];
    for (const rawInclude of input.workspaceInclude ?? []) {
      const relPath = validateRelativeIncludePath(rawInclude);
      await copyIncludeFileNoFollow(projectRoot, stagingDir, relPath);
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
 * Runs hooks and fsmonitor disabled and packages only `<baseCommit>..<branch>`.
 */
export async function createSandboxBundle(input: {
  sandboxRepoDir: string;
  baseCommit: string;
  branch: string;
  outputBundlePath: string;
}): Promise<{ hasChanges: boolean; headCommit: string; bundlePath?: string }> {
  const repoDir = resolve(input.sandboxRepoDir);
  const branch = validateSandboxBranchName(input.branch);
  const outputBundlePath = resolve(input.outputBundlePath);
  const headCommit = await runGit(repoDir, [
    ...SAFE_GIT_CONFIG_ARGS,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `refs/heads/${branch}^{commit}`,
  ]);
  if (headCommit === input.baseCommit) {
    return { hasChanges: false, headCommit };
  }
  await mkdir(dirname(outputBundlePath), { recursive: true });
  await execSystemFile(
    "git",
    [
      ...SAFE_GIT_CONFIG_ARGS,
      "bundle",
      "create",
      outputBundlePath,
      `${input.baseCommit}..refs/heads/${branch}`,
    ],
    { cwd: repoDir, timeoutMs: 30_000 },
  );
  return { hasChanges: true, headCommit, bundlePath: outputBundlePath };
}

/**
 * Verify a bundle inside a temporary bare quarantine repository with read-only
 * alternates pointing to the host object store, then import approved objects
 * into a create-only host branch ref (`refs/heads/scout/<agent>-sbx-<leaseId>`).
 *
 * Host `.git/objects` is never modified until all ref, ancestry, object-count,
 * unpacked-size, fsck, and per-commit gitlink checks pass in quarantine.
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
  maxUnpackedBytes?: number;
  signal?: AbortSignal;
  assertStillOwned?: () => void;
}): Promise<AdmittedSandboxBundle> {
  const checkNotAborted = () => {
    if (input.signal?.aborted) {
      throw new SandboxWorkspaceError("bundle_invalid", "Sandbox bundle admission aborted.");
    }
    input.assertStillOwned?.();
  };
  checkNotAborted();
  const projectRoot = resolve(input.projectRoot);
  const bundlePath = resolve(input.bundlePath);
  const maxBytes = input.maxBytes ?? SANDBOX_DEFAULTS.maxBundleBytes;
  const maxObjects = input.maxObjects ?? SANDBOX_DEFAULTS.maxBundleObjects;
  const maxUnpackedBytes = input.maxUnpackedBytes ?? SANDBOX_DEFAULTS.maxBundleUnpackedBytes;

  const bundleStat = await lstat(bundlePath);
  if (bundleStat.isSymbolicLink() || !bundleStat.isFile()) {
    throw new SandboxWorkspaceError(
      "bundle_invalid",
      "Sandbox bundle path must be a regular file (no symlinks).",
    );
  }
  if (bundleStat.size > maxBytes) {
    throw new SandboxWorkspaceError(
      "bundle_too_large",
      `Sandbox bundle exceeds maxBytes (${bundleStat.size} > ${maxBytes}).`,
    );
  }

  // 1. Inspect refs listed in the bundle before touching any object database.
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
  if (!bundleSha || !/^[0-9a-f]{40,64}$/i.test(bundleSha) || !bundleRef || !bundleRef.startsWith("refs/heads/")) {
    throw new SandboxWorkspaceError(
      "bundle_ref_violation",
      `Sandbox bundle ref must be under refs/heads/ with a valid OID: ${bundleRef ?? "(missing)"}.`,
    );
  }
  if (input.expectedSourceBranch && bundleRef !== `refs/heads/${input.expectedSourceBranch}`) {
    throw new SandboxWorkspaceError(
      "bundle_ref_violation",
      `Sandbox bundle ref ${bundleRef} does not match expected refs/heads/${input.expectedSourceBranch}.`,
    );
  }

  // 2. Verify prerequisites against host repository without mutating refs or objects.
  await execSystemFile("git", ["bundle", "verify", bundlePath], {
    cwd: projectRoot,
    timeoutMs: 30_000,
  }).catch((error) => {
    throw new SandboxWorkspaceError(
      "bundle_invalid",
      `Sandbox bundle failed git bundle verify: ${error instanceof Error ? error.message : String(error)}`,
    );
  });

  // 3. Quarantine verification: unpack into a throwaway bare repository that borrows
  //    existing objects from the host via objects/info/alternates. Rejected bundles
  //    never write a single object into the host repository.
  const quarantineDir = await mkdtemp(join(tmpdir(), "scout-sbx-quarantine-"));
  const safeAgent = sanitizeBranchSegment(input.agentId);
  const safeLease = sanitizeBranchSegment(input.leaseId);
  const attemptId = randomUUID().slice(0, 8);
  const resultBranch = `scout/${safeAgent}-sbx-${safeLease}`;
  const stagingRef = `refs/scout-sandbox-staging/${safeLease}-${attemptId}`;
  const finalRef = `refs/heads/${resultBranch}`;

  const cleanupStagingRef = async () => {
    await execSystemFile("git", [...SAFE_GIT_CONFIG_ARGS, "update-ref", "-d", stagingRef], {
      cwd: projectRoot,
      timeoutMs: 10_000,
    }).catch(() => undefined);
  };

  try {
    await execSystemFile("git", ["init", "--bare", "--quiet", quarantineDir], { timeoutMs: 15_000 });
    const hostGitCommonDir = resolve(
      projectRoot,
      await runGit(projectRoot, ["rev-parse", "--git-common-dir"]),
    );
    await writeFile(
      join(quarantineDir, "objects", "info", "alternates"),
      `${join(hostGitCommonDir, "objects")}\n`,
      "utf8",
    );

    const quarantineRef = "refs/heads/quarantine";
    await execSystemFile(
      "git",
      [
        ...SAFE_GIT_CONFIG_ARGS,
        "-c",
        "fetch.fsckObjects=true",
        "fetch",
        "--no-tags",
        bundlePath,
        `${bundleRef}:${quarantineRef}`,
      ],
      { cwd: quarantineDir, timeoutMs: 30_000 },
    );

    const resultCommit = await runGit(quarantineDir, ["rev-parse", "--verify", quarantineRef]);
    if (resultCommit.toLowerCase() !== bundleSha.toLowerCase()) {
      throw new SandboxWorkspaceError(
        "bundle_invalid",
        `Quarantined commit ${resultCommit} does not match bundle header OID ${bundleSha}.`,
      );
    }

    // 4. Ancestry check: baseCommit must be an ancestor of resultCommit.
    await execSystemFile("git", ["merge-base", "--is-ancestor", input.baseCommit, resultCommit], {
      cwd: quarantineDir,
      timeoutMs: 15_000,
    }).catch(() => {
      throw new SandboxWorkspaceError(
        "bundle_ancestry_violation",
        `Sandbox commit ${resultCommit} does not descend from baseCommit ${input.baseCommit}.`,
      );
    });

    // 5. Object count and unpacked-size caps on baseCommit..resultCommit.
    const objectLines = await runGit(quarantineDir, [
      "rev-list",
      "--objects",
      `${input.baseCommit}..${resultCommit}`,
    ]);
    const oids = objectLines
      ? objectLines
          .split(/\r?\n/)
          .map((line) => line.trim().split(/\s+/)[0])
          .filter((oid): oid is string => Boolean(oid))
      : [];
    if (oids.length > maxObjects) {
      throw new SandboxWorkspaceError(
        "bundle_object_cap_exceeded",
        `Sandbox bundle introduces ${oids.length} objects (cap: ${maxObjects}).`,
      );
    }

    if (oids.length > 0) {
      const sizesOut = await runGit(
        quarantineDir,
        ["cat-file", "--batch-check=%(objectsize)"],
        { input: `${oids.join("\n")}\n`, timeoutMs: 30_000 },
      );
      let totalUnpacked = 0;
      for (const line of sizesOut.split(/\r?\n/)) {
        const size = Number.parseInt(line.trim(), 10);
        if (Number.isFinite(size) && size > 0) {
          totalUnpacked += size;
          if (totalUnpacked > maxUnpackedBytes) {
            throw new SandboxWorkspaceError(
              "bundle_unpacked_cap_exceeded",
              `Sandbox bundle unpacked objects exceed cap (${totalUnpacked} > ${maxUnpackedBytes}).`,
            );
          }
        }
      }
    }

    // 6. Reject any commit in baseCommit..resultCommit that introduces or modifies a gitlink (mode 160000).
    const commitsOut = await runGit(quarantineDir, [
      "rev-list",
      `${input.baseCommit}..${resultCommit}`,
    ]);
    const introducedCommits = commitsOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (const commitSha of introducedCommits) {
      const rawDiff = await runGit(quarantineDir, [
        "diff-tree",
        "-m",
        "-r",
        "--no-commit-id",
        "--raw",
        commitSha,
      ]);
      for (const line of rawDiff.split(/\r?\n/)) {
        // Raw diff format: ":<oldmode> <newmode> <oldsha> <newsha> <status>\t<path>"
        const match = /^:[0-7]{6}\s+([0-7]{6})\s+/.exec(line);
        if (match && match[1] === "160000") {
          throw new SandboxWorkspaceError(
            "bundle_gitlink_rejected",
            `Sandbox commit ${commitSha} introduces a gitlink / nested repository entry: ${line}`,
          );
        }
      }
    }

    // 7. Collect changed paths and flag hook/script files for operator review.
    const diffNamesOut = await runGit(quarantineDir, [
      "diff",
      "--name-only",
      `${input.baseCommit}..${resultCommit}`,
    ]);
    const changedPaths = diffNamesOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const flaggedPaths = flagSensitiveSandboxPaths(changedPaths);

    // 8. Import verified commit from quarantine into host under a unique staging ref,
    //    then promote create-only (`oldOid === ZERO_OID`) so existing branches are never clobbered.
    checkNotAborted();
    await execSystemFile(
      "git",
      [
        ...SAFE_GIT_CONFIG_ARGS,
        "-c",
        "fetch.fsckObjects=true",
        "fetch",
        "--no-tags",
        quarantineDir,
        `${quarantineRef}:${stagingRef}`,
      ],
      { cwd: projectRoot, timeoutMs: 30_000 },
    );

    const hostStagedCommit = await runGit(projectRoot, ["rev-parse", "--verify", stagingRef]);
    if (hostStagedCommit.toLowerCase() !== resultCommit.toLowerCase()) {
      throw new SandboxWorkspaceError(
        "bundle_invalid",
        `Staged host commit ${hostStagedCommit} does not match verified commit ${resultCommit}.`,
      );
    }

    // Final abort & lease-ownership gate immediately before publishing the host branch ref.
    checkNotAborted();
    await execSystemFile(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, "update-ref", finalRef, resultCommit, ZERO_OID],
      { cwd: projectRoot, timeoutMs: 10_000 },
    ).catch((error) => {
      throw new SandboxWorkspaceError(
        "bundle_branch_exists",
        `Refused to overwrite existing branch ${resultBranch}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });

    // Post-publication commit-point check: if abort or ownership loss raced while
    // `git update-ref` was executing, compare-and-delete ONLY our exact commit OID
    // and report explicitly if rollback fails to remove the surviving ref.
    try {
      checkNotAborted();
    } catch (raceError) {
      let rollbackFailed = false;
      try {
        await execSystemFile(
          "git",
          [...SAFE_GIT_CONFIG_ARGS, "update-ref", "-d", finalRef, resultCommit],
          { cwd: projectRoot, timeoutMs: 10_000 },
        );
      } catch {
        rollbackFailed = true;
      }
      if (rollbackFailed) {
        const surviving = await runGit(projectRoot, ["rev-parse", "--verify", finalRef]).catch(() => "");
        if (surviving.toLowerCase() === resultCommit.toLowerCase()) {
          throw new SandboxWorkspaceError(
            "bundle_invalid",
            `Sandbox bundle admission aborted after publishing ${resultBranch} (${resultCommit}) and rollback failed; ref still exists.`,
          );
        }
      }
      throw raceError;
    }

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
  } finally {
    await rm(quarantineDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Safely enumerate readable regular files inside a sandbox-written harness-home
 * directory. Refuses symlinks and skips files larger than `maxFileBytes`.
 * Callers reading file contents should pair this with `readSafeHarnessHomeFile`
 * so each open uses `O_NOFOLLOW` and checks the opened descriptor directly.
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

/**
 * Safely read a single file under a sandbox-written harness-home directory by
 * validating every component against symlinks, opening with `O_NOFOLLOW`, and
 * verifying `fstat` regular-file + byte cap on the opened file descriptor.
 */
export async function readSafeHarnessHomeFile(
  harnessHomeDir: string,
  relativePath: string,
  maxFileBytes = SANDBOX_DEFAULTS.maxHarnessHomeFileBytes,
): Promise<Buffer> {
  const root = resolve(harnessHomeDir);
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SandboxWorkspaceError(
      "unsafe_harness_home_path",
      `Sandbox harness-home root must be a regular directory: ${root}`,
    );
  }
  const trimmed = relativePath.trim();
  if (!trimmed || isAbsolute(trimmed) || trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new SandboxWorkspaceError(
      "unsafe_harness_home_path",
      `Harness-home file path must be relative: ${relativePath}`,
    );
  }
  const normalized = normalize(trimmed).replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    throw new SandboxWorkspaceError(
      "unsafe_harness_home_path",
      `Harness-home file path escapes root: ${relativePath}`,
    );
  }

  let cursor = root;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    const st = await lstat(cursor);
    if (st.isSymbolicLink()) {
      throw new SandboxWorkspaceError(
        "unsafe_harness_home_path",
        `Refused symlink inside harness-home: ${relativePath}`,
      );
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new SandboxWorkspaceError(
        "unsafe_harness_home_path",
        `Invalid directory component inside harness-home: ${relativePath}`,
      );
    }
  }

  const fh = await open(cursor, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      throw new SandboxWorkspaceError(
        "unsafe_harness_home_path",
        `Harness-home entry is not a regular file: ${relativePath}`,
      );
    }
    if (fdStat.size > maxFileBytes) {
      throw new SandboxWorkspaceError(
        "unsafe_harness_home_path",
        `Harness-home file exceeds maxFileBytes (${fdStat.size} > ${maxFileBytes}): ${relativePath}`,
      );
    }
    const buf = Buffer.alloc(fdStat.size);
    let offset = 0;
    while (offset < fdStat.size) {
      const { bytesRead } = await fh.read(buf, offset, fdStat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === buf.length ? buf : buf.subarray(0, offset);
  } finally {
    await fh.close();
  }
}

import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { SCOUT_WORKSPACES_DIRNAME } from "./agent-workspace.js";
import { ProbeCommandError } from "./system-probes/exec.js";
import { registeredWorktrees, worktreeGit as git, worktreeGitError as gitError, type RegisteredWorktree } from "./worktree-git.js";

export type ScoutWorktreeSkipReason = "locked" | "active" | "dirty" | "index_flags" | "unmerged" | "git_error" | "changed";

export type ScoutWorktree = {
  path: string;
  name: string;
  branch: string | null;
  head: string;
  clean: boolean;
  merged: boolean;
  locked: boolean;
  activeSession: boolean;
  eligible: boolean;
  skipReason?: ScoutWorktreeSkipReason;
  error?: string;
};

export type ScoutWorktreeList = {
  projectRoot: string;
  baseRef: string;
  worktrees: ScoutWorktree[];
};

export type ScoutWorktreeListOptions = {
  baseRef?: string;
  /** Paths to protect, including sessions working in subdirectories of a worktree. */
  activePaths?: ReadonlySet<string>;
};

export type ScoutWorktreeGcOptions = ScoutWorktreeListOptions & { dryRun?: boolean };

export type ScoutWorktreeGcEntry = ScoutWorktree & {
  action: "would_remove" | "removed" | "skipped" | "failed";
  branchDeleted?: boolean;
};

export type ScoutWorktreeGcReport = Omit<ScoutWorktreeList, "worktrees"> & {
  dryRun: boolean;
  worktrees: ScoutWorktreeGcEntry[];
  warnings: string[];
};

function validateBaseRef(ref: string | undefined): void {
  if (ref !== undefined && (!ref.trim() || ref.startsWith("-") || ref.includes("\0"))) {
    throw new Error("Worktree base ref must be non-empty, contain no NUL, and not start with '-'.");
  }
}

async function resolveBase(cwd: string, requestedRef?: string) {
  const refs = requestedRef !== undefined ? [requestedRef] : ["refs/remotes/origin/main", "refs/heads/main", "HEAD"];
  for (const ref of refs) {
    try {
      const { stdout } = await git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
      return { ref, commit: stdout.trim() };
    } catch (error) {
      if (!(error instanceof ProbeCommandError && error.exitCode === 1)) throw error;
    }
  }
  throw new Error(requestedRef !== undefined
    ? `Worktree base ref ${JSON.stringify(requestedRef)} does not resolve to a commit.`
    : "No origin/main, main, or HEAD commit was found. Specify a base with --base.");
}

async function realpathOrNull(path: string): Promise<string | null> {
  try { return await realpath(path); } catch { return null; }
}

async function readScoutDirectory(workspaceDir: string, path: string) {
  if (dirname(path) !== workspaceDir) return null;
  try {
    if (!(await lstat(workspaceDir)).isDirectory() || await realpath(path) !== path) return null;
    const directory = await lstat(path, { bigint: true });
    return directory.isDirectory() ? directory : null;
  } catch {
    return null;
  }
}

async function canonicalActivePaths(paths: ReadonlySet<string> | undefined): Promise<Set<string>> {
  const result = new Set<string>();
  for (const path of paths ?? []) {
    try {
      // Resolve symlinks before interpreting '..' in a session's path.
      result.add(await realpath(path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      result.add(resolve(path));
    }
  }
  return result;
}

function containsPath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function inspect(entry: RegisteredWorktree, cwd: string, baseCommit: string, activePaths: ReadonlySet<string>): Promise<ScoutWorktree> {
  const { path, branch, head, locked } = entry;
  const activeSession = [...activePaths].some(activePath => containsPath(path, activePath));
  let clean = false;
  let indexFlags = false;
  let merged = false;
  let error: string | undefined;
  try {
    // A linked worktree has a .git file. A directory reused for a separate
    // clone or missing its pointer is not the registered worktree.
    if (!(await lstat(join(path, ".git"))).isFile()) {
      throw new Error("The registered worktree no longer has a .git file.");
    }
    const { stdout } = await git(path, ["rev-parse", "--show-toplevel"]);
    if (await realpathOrNull(stdout.replace(/\r?\n$/, "")) !== path) {
      throw new Error("Git does not recognize this directory as a worktree root.");
    }
    // Disable optional index writes and override status config that can hide
    // untracked files or changed submodules.
    const status = await git(path, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);
    if (status.stdout === "") {
      // Status can miss edits on paths marked assume-unchanged (lowercase
      // tag) or skip-worktree (S). Do not trust a clean result in either case.
      const files = await git(path, ["ls-files", "-v", "-z"]);
      indexFlags = files.stdout.split("\0").some(record => /^[a-zS] /.test(record));
      clean = !indexFlags;
    }
  } catch (cause) {
    error = gitError(cause);
  }
  try {
    await git(cwd, ["merge-base", "--is-ancestor", head, baseCommit]);
    merged = true;
  } catch (cause) {
    if (!(cause instanceof ProbeCommandError && cause.exitCode === 1)) error ??= gitError(cause);
  }
  const skipReason = locked ? "locked" : activeSession ? "active" : error ? "git_error"
    : indexFlags ? "index_flags" : !clean ? "dirty" : !merged ? "unmerged" : undefined;
  return {
    path, name: basename(path), branch, head, clean, merged, locked, activeSession,
    eligible: skipReason === undefined, ...(skipReason && { skipReason }), ...(error && { error }),
  };
}

export async function listScoutWorktrees(projectRoot: string, options: ScoutWorktreeListOptions = {}): Promise<ScoutWorktreeList> {
  validateBaseRef(options.baseRef);
  const cwd = await realpath(projectRoot);
  const base = await resolveBase(cwd, options.baseRef);
  const activePaths = await canonicalActivePaths(options.activePaths);
  const workspaceDir = join(cwd, SCOUT_WORKSPACES_DIRNAME);
  const worktrees: ScoutWorktree[] = [];
  for (const entry of await registeredWorktrees(cwd)) {
    if (!entry.prunable && await readScoutDirectory(workspaceDir, entry.path)) {
      worktrees.push(await inspect(entry, cwd, base.commit, activePaths));
    }
  }
  return { projectRoot: cwd, baseRef: base.ref, worktrees };
}

async function deleteScoutBranch(
  cwd: string,
  baseRef: string,
  entry: ScoutWorktree,
  warnings: string[],
): Promise<boolean> {
  const { branch, head } = entry;
  // Non-Scout branches can outlive the worktree on purpose. Git's -d checks
  // both checkout ownership and merge status, but uses its own upstream/HEAD.
  if (!branch?.startsWith("scout/")) return false;
  const branchRef = `refs/heads/${branch}`;
  try {
    const base = await git(cwd, ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", baseRef]);
    if (base.stdout.trim() === branchRef) return false;
    const tip = await git(cwd, ["rev-parse", "--verify", "--end-of-options", branchRef]);
    if (tip.stdout.trim() !== head) {
      warnings.push(`Kept branch ${branch}: its tip changed during GC.`);
      return false;
    }
    await git(cwd, ["branch", "-d", "--", branch]);
    return true;
  } catch (error) {
    warnings.push(`Kept branch ${branch}: ${gitError(error)}`);
    return false;
  }
}

export async function gcScoutWorktrees(projectRoot: string, options: ScoutWorktreeGcOptions = {}): Promise<ScoutWorktreeGcReport> {
  const { projectRoot: cwd, baseRef, worktrees } = await listScoutWorktrees(projectRoot, options);
  const dryRun = options.dryRun ?? false;
  const report: ScoutWorktreeGcReport = { projectRoot: cwd, baseRef, dryRun, worktrees: [], warnings: [] };
  const workspaceDir = join(cwd, SCOUT_WORKSPACES_DIRNAME);
  for (const worktree of worktrees) {
    if (!worktree.eligible || dryRun) {
      report.worktrees.push({ ...worktree, action: worktree.eligible ? "would_remove" : "skipped" });
      continue;
    }
    try {
      const current = (await registeredWorktrees(cwd)).find(entry => entry.path === worktree.path);
      const directory = await readScoutDirectory(workspaceDir, worktree.path);
      if (!current || !directory || current.prunable || current.head !== worktree.head || current.branch !== worktree.branch) {
        report.worktrees.push({ ...worktree, eligible: false, skipReason: "changed", action: "skipped" });
        continue;
      }
      const base = await resolveBase(cwd, baseRef);
      const activePaths = await canonicalActivePaths(options.activePaths);
      const checked = await inspect(current, cwd, base.commit, activePaths);
      if (!checked.eligible) {
        report.worktrees.push({ ...checked, action: "skipped" });
        continue;
      }
      // Recheck the direct, canonical directory immediately before removal.
      // A replacement at the same path is not the directory Git inspected.
      const rechecked = await readScoutDirectory(workspaceDir, checked.path);
      if (!rechecked || rechecked.dev !== directory.dev || rechecked.ino !== directory.ino) {
        report.worktrees.push({ ...checked, eligible: false, skipReason: "changed", action: "skipped" });
        continue;
      }
      // This removes the worktree's own registration without a repo-wide prune.
      await git(cwd, ["worktree", "remove", "--", checked.path]);
      const branchDeleted = await deleteScoutBranch(cwd, baseRef, checked, report.warnings);
      report.worktrees.push({ ...checked, action: "removed", branchDeleted });
    } catch (error) {
      report.worktrees.push({ ...worktree, action: "failed", error: gitError(error) });
    }
  }
  return report;
}

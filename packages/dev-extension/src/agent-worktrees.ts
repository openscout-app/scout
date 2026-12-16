// Agent worktrees: the folders under <project>/.scout-worktrees/ that Scout
// makes for sessions asked to run in a new worktree. list and gc inspect them
// with Git directly. `scout dev worktree list|gc` run this; it is the logic
// that the built-in `scout worktree list|gc` ran before the verb left the CLI.
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

export const SCOUT_WORKSPACES_DIRNAME = ".scout-worktrees";

export type SkipReason = "locked" | "active" | "dirty" | "index_flags" | "unmerged" | "git_error" | "changed";

export type AgentWorktree = {
  path: string;
  name: string;
  branch: string | null;
  head: string;
  clean: boolean;
  merged: boolean;
  locked: boolean;
  activeSession: boolean;
  eligible: boolean;
  skipReason?: SkipReason;
  error?: string;
};

export type AgentWorktreeList = { projectRoot: string; baseRef: string; worktrees: AgentWorktree[] };
export type ListOptions = { baseRef?: string; activePaths?: ReadonlySet<string> };
export type GcEntry = AgentWorktree & { action: "would_remove" | "removed" | "skipped" | "failed"; branchDeleted?: boolean };
export type GcReport = Omit<AgentWorktreeList, "worktrees"> & { dryRun: boolean; worktrees: GcEntry[]; warnings: string[] };

class GitError extends Error {
  constructor(message: string, readonly exitCode: number | null, readonly stderr: string) { super(message); }
}

function git(cwd: string, args: readonly string[]): Promise<{ stdout: string }> {
  // A caller such as a Git hook can inherit GIT_DIR or GIT_INDEX_FILE.
  // Always inspect and change the repository at cwd, not the inherited one.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return new Promise((done, fail) => {
    execFile("git", ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
      cwd, env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" }, timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) return done({ stdout: String(stdout) });
      const code = typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : null;
      fail(new GitError(error.message, code, String(stderr ?? "")));
    });
  });
}

function gitError(error: unknown): string {
  if (error instanceof GitError && error.stderr.trim()) return error.stderr.trim();
  return error instanceof Error ? error.message : String(error);
}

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
      if (!(error instanceof GitError && error.exitCode === 1)) throw error;
    }
  }
  throw new Error(requestedRef !== undefined
    ? `Worktree base ref ${JSON.stringify(requestedRef)} does not resolve to a commit.`
    : "No origin/main, main, or HEAD commit was found. Specify a base with --base.");
}

type Entry = Pick<AgentWorktree, "path" | "head" | "branch" | "locked"> & { prunable: boolean };

async function registeredWorktrees(cwd: string): Promise<Entry[]> {
  const { stdout } = await git(cwd, ["worktree", "list", "--porcelain", "-z"]);
  // Git puts the main checkout (or bare repository) first. Do not consider
  // it, even if a linked checkout is passed as the project root.
  return stdout.split("\0\0").slice(1).flatMap(record => {
    const fields = record.split("\0");
    const path = fields.find(field => field.startsWith("worktree "))?.slice("worktree ".length);
    const head = fields.find(field => field.startsWith("HEAD "))?.slice("HEAD ".length);
    if (!path || !head || !isAbsolute(path)) return [];
    const branch = fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length) ?? null;
    return [{
      path: normalize(path), head, branch,
      locked: fields.some(field => field === "locked" || field.startsWith("locked ")),
      prunable: fields.some(field => field === "prunable" || field.startsWith("prunable ")),
    }];
  });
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

async function inspect(entry: Entry, cwd: string, baseCommit: string, activePaths: ReadonlySet<string>): Promise<AgentWorktree> {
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
    if (!(cause instanceof GitError && cause.exitCode === 1)) error ??= gitError(cause);
  }
  const skipReason: SkipReason | undefined = locked ? "locked" : activeSession ? "active" : error ? "git_error"
    : indexFlags ? "index_flags" : !clean ? "dirty" : !merged ? "unmerged" : undefined;
  return {
    path, name: basename(path), branch, head, clean, merged, locked, activeSession,
    eligible: skipReason === undefined, ...(skipReason && { skipReason }), ...(error && { error }),
  };
}

export async function listAgentWorktrees(projectRoot: string, options: ListOptions = {}): Promise<AgentWorktreeList> {
  validateBaseRef(options.baseRef);
  const cwd = await realpath(projectRoot);
  const base = await resolveBase(cwd, options.baseRef);
  const activePaths = await canonicalActivePaths(options.activePaths);
  const workspaceDir = join(cwd, SCOUT_WORKSPACES_DIRNAME);
  const worktrees: AgentWorktree[] = [];
  for (const entry of await registeredWorktrees(cwd)) {
    if (!entry.prunable && await readScoutDirectory(workspaceDir, entry.path)) {
      worktrees.push(await inspect(entry, cwd, base.commit, activePaths));
    }
  }
  return { projectRoot: cwd, baseRef: base.ref, worktrees };
}

async function deleteScoutBranch(cwd: string, baseRef: string, entry: AgentWorktree, warnings: string[]): Promise<boolean> {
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

export async function gcAgentWorktrees(projectRoot: string, options: ListOptions & { dryRun?: boolean } = {}): Promise<GcReport> {
  const { projectRoot: cwd, baseRef, worktrees } = await listAgentWorktrees(projectRoot, options);
  const dryRun = options.dryRun ?? false;
  const report: GcReport = { projectRoot: cwd, baseRef, dryRun, worktrees: [], warnings: [] };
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

export function renderAgentWorktrees(report: AgentWorktreeList | GcReport): string {
  const lines = [`Scout worktrees in ${report.projectRoot} (base: ${report.baseRef})`];
  if ("dryRun" in report && report.dryRun) lines.push("Dry run: no files or Git metadata changed.");
  if (!report.worktrees.length) lines.push("No registered Scout worktrees.");
  for (const entry of report.worktrees) {
    const action = "action" in entry ? entry.action : entry.eligible ? "eligible" : "kept";
    const label = action === "would_remove" ? "would remove" : action;
    const reason = entry.skipReason ? ` (${entry.skipReason})` : "";
    lines.push(`  ${label}${reason}: ${entry.path} [${entry.branch ?? "detached HEAD"} ${entry.head.slice(0, 12)}]`);
    if (entry.error) lines.push(`    ${entry.error}`);
  }
  if ("warnings" in report) lines.push(...report.warnings.map(warning => `  Warning: ${warning}`));
  return lines.join("\n");
}

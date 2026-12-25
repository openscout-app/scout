import { stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";

import { OBSERVED_SESSION_BRIEF_LIMITS, type ObservedSessionWorkspaceFootprint } from "@openscout/protocol";

import { execSystemFile, ProbeCommandError } from "./system-probes/exec.js";
import { defineProbeFamily, type ProbeSnapshot } from "./system-probes/registry.js";

export const SESSION_BRIEF_GIT_TIMEOUT_MS = 1_500;

const UNAVAILABLE_WORKSPACE: ObservedSessionWorkspaceFootprint = Object.freeze({
  available: false,
  repoRoot: null,
  repoName: null,
  branch: null,
  headCommit: null,
  dirtyFiles: [],
  changedCount: 0,
  ahead: null,
  behind: null,
});

function unavailableWorkspace(): ObservedSessionWorkspaceFootprint {
  return { ...UNAVAILABLE_WORKSPACE, dirtyFiles: [] };
}

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return {
    ...env,
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** Stdout, or null when git ran and refused. Throws when git did not finish. */
async function runGit(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const result = await execSystemFile(
      "git",
      ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        env: sanitizedGitEnv(),
        timeoutMs: SESSION_BRIEF_GIT_TIMEOUT_MS,
        maxStdoutBytes: 256 * 1024,
        maxStderrBytes: 32 * 1024,
      },
    );
    return result.stdout;
  } catch (error) {
    if (error instanceof ProbeCommandError && error.code === "exit" && error.exitCode != null) return null;
    throw error;
  }
}

async function runBoundedGit(cwd: string, args: readonly string[]): Promise<string | null> {
  return await runGit(cwd, args).catch(() => null);
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parsePorcelainDirtyFiles(stdout: string): { dirtyFiles: string[]; changedCount: number } {
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/u)) {
    // Porcelain v1 lines are `XY PATH` or `XY ORIG -> PATH` (leading space is significant).
    if (line.length < 4) continue;
    const rawEntry = line.slice(3);
    const arrowIndex = rawEntry.indexOf(" -> ");
    const candidate = unquoteGitPath(arrowIndex >= 0 ? rawEntry.slice(arrowIndex + 4) : rawEntry);
    if (!candidate || /[\x00-\x1f]/u.test(candidate)) continue;
    seen.add(candidate);
  }
  const all = [...seen];
  return {
    dirtyFiles: all.slice(0, OBSERVED_SESSION_BRIEF_LIMITS.dirtyFiles),
    changedCount: all.length,
  };
}

function parseAheadBehind(stdout: string | null): { ahead: number | null; behind: number | null } {
  if (!stdout) return { ahead: null, behind: null };
  const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(stdout);
  if (!match) return { ahead: null, behind: null };
  // For `@{u}...HEAD`, left is commits only in @{u} (behind), right is commits only in HEAD (ahead).
  const behind = Number.parseInt(match[1]!, 10);
  const ahead = Number.parseInt(match[2]!, 10);
  if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) {
    return { ahead: null, behind: null };
  }
  return { ahead, behind };
}

/** Deterministic, read-only git workspace probe; never throws. */
export async function readWorkspaceFootprint(cwd: string | null): Promise<ObservedSessionWorkspaceFootprint> {
  if (!cwd || !isAbsolute(cwd) || cwd.length > 4096 || /[\x00-\x1f]/u.test(cwd)) {
    return unavailableWorkspace();
  }
  const resolvedCwd = resolve(cwd);
  try {
    const info = await stat(resolvedCwd);
    if (!info.isDirectory()) return unavailableWorkspace();
  } catch {
    return unavailableWorkspace();
  }

  const topLevelRaw = await runBoundedGit(resolvedCwd, ["rev-parse", "--show-toplevel"]);
  const topLevel = topLevelRaw?.trim();
  if (!topLevel || !isAbsolute(topLevel)) {
    return unavailableWorkspace();
  }
  const repoRoot = resolve(topLevel);
  const repoName = basename(repoRoot) || null;

  const [abbrevBranchRaw, symbolicBranchRaw, headCommitRaw, porcelainRaw, revListRaw] = await Promise.all([
    runBoundedGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runBoundedGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    runBoundedGit(repoRoot, ["rev-parse", "--short", "HEAD"]),
    runBoundedGit(repoRoot, ["status", "--porcelain"]),
    runBoundedGit(repoRoot, ["rev-list", "--left-right", "--count", "@{u}...HEAD"]),
  ]);

  const abbrevBranch = abbrevBranchRaw?.trim() || null;
  const symbolicBranch = symbolicBranchRaw?.trim() || null;
  const branch = symbolicBranch ?? abbrevBranch;
  const headCommit = headCommitRaw?.trim() || null;
  const { dirtyFiles, changedCount } = porcelainRaw !== null
    ? parsePorcelainDirtyFiles(porcelainRaw)
    : { dirtyFiles: [], changedCount: 0 };
  const { ahead, behind } = parseAheadBehind(revListRaw);

  return {
    available: true,
    repoRoot,
    repoName,
    branch,
    headCommit,
    dirtyFiles,
    changedCount,
    ahead,
    behind,
  };
}

/** A read older than this is refreshed behind the answer. */
export const RADAR_WORKSPACE_TTL_MS = 5_000;
/** A read older than this is never served: the caller waits for a new one. */
export const RADAR_WORKSPACE_MAX_STALE_MS = 30_000;
const RADAR_LOCATION_TTL_MS = 60_000;
const RADAR_GIT_CONCURRENCY = 8;
const RADAR_REFRESH_DELAY_MS = 50;
const RADAR_IDLE_KEY_TTL_MS = 10 * 60_000;

type WorktreeLocation = { root: string; gitDir: string };

/** File marks that git moves when it changes a worktree. A stat, never a spawn. */
type WorktreeMarks = {
  /** HEAD, its reflog and the ref table: moves on commit, checkout, reset and rebase. */
  head: string;
  /** The index: moves on add, restore and stash, and when any git command refreshes it. */
  index: string | null;
};

type WorktreeState = {
  marks: WorktreeMarks | null;
  branch: string | null;
  dirtyFiles: string[];
  changedCount: number;
  /** False when `git status` did not finish, so its empty list must not be kept. */
  complete: boolean;
};

async function fileMark(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    return `${info.ino}:${info.size}:${info.mtimeMs}`;
  } catch {
    return null;
  }
}

/** Null when the git directory is gone. */
async function readWorktreeMarks(gitDir: string): Promise<WorktreeMarks | null> {
  const [head, reflog, refTable, index] = await Promise.all([
    fileMark(join(gitDir, "HEAD")),
    fileMark(join(gitDir, "logs", "HEAD")),
    fileMark(join(gitDir, "reftable", "tables.list")),
    fileMark(join(gitDir, "index")),
  ]);
  return head === null ? null : { head: `${head}|${reflog}|${refTable}`, index };
}

/** Which worktree a session directory sits in. Many sessions share one. */
const worktreeLocationProbe = defineProbeFamily<string, WorktreeLocation | null>({
  id: "radar.worktreeLocation",
  ttlMs: RADAR_LOCATION_TTL_MS,
  timeoutMs: SESSION_BRIEF_GIT_TIMEOUT_MS * 2,
  maxKeys: 512,
  idleKeyTtlMs: RADAR_IDLE_KEY_TTL_MS,
  maxConcurrentKeys: RADAR_GIT_CONCURRENCY,
  normalizeKey: (cwd) => cwd,
  run: async (cwd) => {
    const [root, gitDir] = (await runGit(cwd, ["rev-parse", "--show-toplevel", "--absolute-git-dir"]))?.split(/\r?\n/u) ?? [];
    return root && gitDir && isAbsolute(root) && isAbsolute(gitDir) ? { root: resolve(root), gitDir } : null;
  },
});

/** What radar shows of one worktree: two git processes, whatever the number of sessions in it. */
const worktreeStateProbe = defineProbeFamily<WorktreeLocation, WorktreeState>({
  id: "radar.worktreeState",
  ttlMs: RADAR_WORKSPACE_TTL_MS,
  maxStaleMs: RADAR_WORKSPACE_MAX_STALE_MS,
  timeoutMs: SESSION_BRIEF_GIT_TIMEOUT_MS * 3,
  maxKeys: 256,
  idleKeyTtlMs: RADAR_IDLE_KEY_TTL_MS,
  maxConcurrentKeys: RADAR_GIT_CONCURRENCY,
  normalizeKey: ({ root, gitDir }) => JSON.stringify([root, gitDir]),
  run: async (key) => {
    const [root, gitDir] = JSON.parse(key) as [string, string];
    // Marks first: a change during the git reads then differs from them on the next read.
    const marks = await readWorktreeMarks(gitDir);
    const [symbolicBranch, porcelain] = await Promise.all([
      runBoundedGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      runBoundedGit(root, ["status", "--porcelain"]),
    ]);
    const branch = symbolicBranch?.trim()
      || (await runBoundedGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim()
      || null;
    return {
      marks,
      branch,
      ...(porcelain !== null ? parsePorcelainDirtyFiles(porcelain) : { dirtyFiles: [], changedCount: 0 }),
      complete: porcelain !== null,
    };
  },
});

/**
 * The held value now, and a due refresh once the answer is out. Starting git
 * for every worktree on this thread takes 10 to 20 ms, which the read that
 * found them due would otherwise wait for.
 */
function heldThenRefresh<T>(handle: { snapshot(): ProbeSnapshot<T>; read(): ProbeSnapshot<T> }): T | null {
  const held = handle.snapshot();
  if (held.status !== "fresh" && !held.refreshing) setTimeout(() => handle.read(), RADAR_REFRESH_DELAY_MS).unref();
  return held.value;
}

async function locateWorktree(cwd: string): Promise<WorktreeLocation | null> {
  const handle = worktreeLocationProbe.for(cwd);
  const held = handle.snapshot();
  if (held.at === null || (held.value === null && held.ageMs! > RADAR_WORKSPACE_MAX_STALE_MS)) {
    return (await handle.fresh({ maxAgeMs: RADAR_WORKSPACE_MAX_STALE_MS })).value;
  }
  // A folder outside git has no mark to watch, so it is asked again sooner, behind the answer.
  if (held.value === null && held.ageMs! > RADAR_WORKSPACE_TTL_MS && !held.refreshing) {
    handle.invalidate("may be in git now");
  }
  return heldThenRefresh(handle);
}

async function readWorktreeState(location: WorktreeLocation, marks: WorktreeMarks): Promise<WorktreeState | null> {
  const handle = worktreeStateProbe.for(location);
  const held = handle.snapshot();
  if (held.value?.marks?.head === marks.head) {
    if ((held.value.marks.index !== marks.index || !held.value.complete) && !held.refreshing) {
      handle.invalidate("index changed");
    }
    return heldThenRefresh(handle);
  }
  if (held.value) handle.invalidate("HEAD moved");
  return (await handle.fresh()).value;
}

/**
 * The workspace fields radar shows, shared by every session in a worktree and
 * by every radar read. A moved HEAD (commit, checkout, reset) is read again
 * before the answer. An edit that git has not recorded is at most
 * {@link RADAR_WORKSPACE_MAX_STALE_MS} behind. `headCommit`, `ahead` and
 * `behind` stay null: radar does not show them, and a brief reads them live.
 */
export async function readRadarWorkspace(cwd: string | null): Promise<ObservedSessionWorkspaceFootprint> {
  if (!cwd || !isAbsolute(cwd) || cwd.length > 4096 || /[\x00-\x1f]/u.test(cwd)) return unavailableWorkspace();
  const directory = resolve(cwd);
  try {
    if (!(await stat(directory)).isDirectory()) return unavailableWorkspace();
  } catch {
    return unavailableWorkspace();
  }

  let location = await locateWorktree(directory);
  let marks = location && await readWorktreeMarks(location.gitDir);
  if (location && !marks) {
    // The worktree was removed or made again since it was located.
    worktreeLocationProbe.invalidate(directory, "git directory is gone");
    location = (await worktreeLocationProbe.for(directory).fresh()).value;
    marks = location && await readWorktreeMarks(location.gitDir);
  }
  if (!location || !marks) return unavailableWorkspace();

  const state = await readWorktreeState(location, marks);
  return {
    ...unavailableWorkspace(),
    available: true,
    repoRoot: location.root,
    repoName: basename(location.root) || null,
    branch: state?.branch ?? null,
    dirtyFiles: state?.dirtyFiles ?? [],
    changedCount: state?.changedCount ?? 0,
  };
}

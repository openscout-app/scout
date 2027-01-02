/** `GET /v1/worktrees` and `POST /v1/worktrees/retire`. Local callers only. */

/** What is using a worktree now. Any of these blocks its removal. */
export type WorktreeActiveSession = {
  /** `session`: an agent session. `terminal`: a shell or program in a terminal. `process`: any other process. */
  kind: "session" | "terminal" | "process";
  id: string;
  label: string;
  harness?: string;
  state?: string;
  agentId?: string;
  pid?: number;
};

/** How a branch's work reached the default branch. A rebase merge reads as `squash`. */
export type WorktreeMergeKind = "ancestry" | "squash" | "none";

export type WorktreeGitFacts = {
  /** Git status reports any change, including untracked files. */
  dirty: boolean;
  /** Untracked files that are not ignored. */
  untracked: number;
  /** Commits on HEAD that `baseRef` does not have. A squash-merged branch stays ahead. */
  ahead: number;
  /** Commits on `baseRef` that HEAD does not have. */
  behind: number;
  /** The default branch the counts compare with, such as `origin/main`. Null when the repository has none. */
  baseRef: string | null;
  /** False for a branch that has no commits of its own, even though its tip is part of the base. */
  mergedIntoBase: boolean;
  mergeKind: WorktreeMergeKind;
  /**
   * Ignored paths that removal deletes, secrets such as `.env` first. An ignored
   * folder is one entry that ends in `/`. At most 200 entries.
   */
  ignoredFiles: string[];
  /** Every ignored path found. More than `ignoredFiles.length` when the list was cut. */
  ignoredFileCount: number;
};

export type WorktreeSize = {
  /**
   * Bytes no other file shares: removing the worktree frees at least this much.
   * Null until measured, and where the file system or the installed supervisor
   * cannot report it.
   */
  privateBytes: number | null;
  /** Allocated blocks as `du` counts them. Reads high for APFS clones. */
  approxDuBytes: number | null;
  /** A measurement is queued or running. Values from the last one stay in place. */
  scanning: boolean;
};

export type WorktreeReclaim = { reclaimable: boolean; reason: string };

export type WorktreeInventoryEntry = {
  path: string;
  /** The repository's main checkout, or the bare repository. */
  canonicalRepoRoot: string;
  repoName: string;
  /** Null when HEAD is detached. */
  branch: string | null;
  head: string;
  /** `scout`: Scout made it for an agent. The hourly sweep retires only these. */
  origin: "scout" | "linked";
  activeSessions: WorktreeActiveSession[];
  /** Null until the background scan reads it. */
  git: WorktreeGitFacts | null;
  /** Null when the folder cannot be measured. */
  size: WorktreeSize | null;
  /** Null until both Git state and live use are known. */
  reclaim: WorktreeReclaim | null;
};

export type WorktreeInventory = {
  generatedAt: number;
  worktrees: WorktreeInventoryEntry[];
  totalCount: number;
  activeCount: number;
  reclaimableCount: number;
  /** Sum of the private sizes measured so far. */
  totalPrivateBytes: number;
  reclaimablePrivateBytes: number;
  /** Every worktree has been measured at least once. */
  sizesReady: boolean;
  /** Repositories that could not be read. */
  warnings: string[];
};

export type WorktreeRetireRequest = {
  /** Exact worktree folders. Nothing else is touched. */
  paths: string[];
  /** Report what would happen and change nothing. */
  dryRun?: boolean;
};

export type WorktreeRetireResult = Pick<WorktreeInventoryEntry, "path" | "activeSessions" | "git"> & {
  /** Null when `path` is not a linked worktree. */
  canonicalRepoRoot: string | null;
  repoName: string | null;
  branch: string | null;
  head: string | null;
  origin: WorktreeInventoryEntry["origin"] | null;
  action: "retired" | "would_retire" | "kept";
  /** Why it was kept, or why it is safe to remove. */
  reason: string;
  /** Every reason it was kept. Empty when it was or would be retired. */
  blockers: string[];
  /** Ignored paths that removal deletes, as in `WorktreeGitFacts`. */
  ignoredFiles: string[];
  ignoredFileCount: number;
  /** From the last background measurement. Null when there is none. */
  privateBytes: number | null;
  /** Only a `scout/` branch that Git calls merged is deleted. A linked worktree's branch stays. */
  branchDeleted: boolean;
};

export type WorktreeRetireReport = {
  dryRun: boolean;
  startedAt: number;
  finishedAt: number;
  /** One result for each requested path, in the order given. */
  worktrees: WorktreeRetireResult[];
  /** Worktrees retired or, in a dry run, retirable. */
  retired: number;
  kept: number;
  /** Known private bytes of those worktrees. */
  privateBytes: number;
};

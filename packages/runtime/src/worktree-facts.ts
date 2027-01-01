import type { WorktreeGitFacts } from "@openscout/protocol";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { defaultBranchRefs } from "./agent-workspace-retirement.js";
import { ProbeCommandError } from "./system-probes/exec.js";
import { worktreeGit, type RegisteredWorktree } from "./worktree-git.js";

export type WorktreeRepository = {
  /** The main checkout, or the bare repository. */
  root: string;
  name: string;
  commonGitDir: string;
};

/** A default branch to check merges against, `origin`'s first. */
export type WorktreeBase = { ref: string; name: string; commit: string };

export type WorktreeFacts = {
  git: WorktreeGitFacts;
  /** Changed paths Git tracks. Untracked files are counted apart. */
  trackedChanges: number;
  /** Paths marked `assume-unchanged` or `skip-worktree`: Git status can miss edits to them. */
  hiddenPaths: boolean;
  /** The default branch itself is checked out here. */
  onDefaultBranch: boolean;
  /** The base that has the work. Null when `mergeKind` is `none`. */
  mergedInto: string | null;
};

type MergeFacts = Pick<WorktreeGitFacts, "ahead" | "behind" | "mergeKind"> & Pick<WorktreeFacts, "mergedInto">;
/** Merge results by branch, tip and base commits. They never change for the same key. */
export type WorktreeMergeCache = Map<string, MergeFacts>;

const MAX_IGNORED_FILES = 200;
const LARGE_OUTPUT_BYTES = 64 * 1024 * 1024;
const SECRET_NAME = /^\.env(?:\.|$)|^\.dev\.vars|^\.(?:npmrc|netrc|pgpass)$|^id_(?:rsa|ecdsa|ed25519)|credential|secret|\.(?:pem|key|p8|p12|pfx|tfstate|sqlite3?|db)$/i;

export function isSecretPath(path: string): boolean {
  return SECRET_NAME.test(basename(path));
}

export async function readWorktreeBases(repo: WorktreeRepository): Promise<WorktreeBase[]> {
  const refs = await defaultBranchRefs(repo.root, (args, options) =>
    worktreeGit(options.cwd, args, { timeoutMs: options.timeoutMs }));
  const bases = await Promise.all(refs.map(async (ref) => ({
    ref,
    name: ref.replace(/^refs\/(?:heads|remotes)\//, ""),
    commit: (await worktreeGit(repo.root, ["rev-parse", "--verify", `${ref}^{commit}`])).stdout.trim(),
  })));
  return bases.sort((a, b) => Number(b.ref.startsWith("refs/remotes/")) - Number(a.ref.startsWith("refs/remotes/")));
}

/** Exit code 1 is how these Git commands say "no". Anything else is a failure. */
async function gitSaysYes(cwd: string, args: readonly string[]): Promise<boolean> {
  try {
    await worktreeGit(cwd, args);
    return true;
  } catch (error) {
    if (error instanceof ProbeCommandError && error.exitCode === 1) return false;
    throw error;
  }
}

/**
 * Whether `head`, already part of `base`, holds work that was merged. A branch
 * that was just created is also part of the base, and must not read as merged.
 */
async function hasMergedWork(worktree: RegisteredWorktree, repo: WorktreeRepository, base: WorktreeBase): Promise<boolean> {
  if (worktree.head !== base.commit) {
    // A tip off the base's own line of commits came in through a merge commit.
    const { stdout } = await worktreeGit(repo.root,
      ["rev-list", "--first-parent", "--parents", `${worktree.head}..${base.commit}`], { maxStdoutBytes: LARGE_OUTPUT_BYTES });
    const oldest = stdout.trimEnd().split("\n").at(-1)?.split(" ");
    if (oldest?.[1] !== worktree.head) return true;
  }
  // A fast-forward leaves no trace in the base. The reflog says whether the
  // tip was committed on this branch or only reached by creating or moving it.
  const ref = worktree.branch ? `refs/heads/${worktree.branch}` : "HEAD";
  const { stdout } = await worktreeGit(worktree.path,
    ["log", "--walk-reflogs", "--max-count=500", "--no-show-signature", "--no-color", "--format=%H %gs", ref, "--"],
    { maxStdoutBytes: LARGE_OUTPUT_BYTES });
  const entries = stdout.split("\n").filter(Boolean).map((line) => ({ commit: line.slice(0, line.indexOf(" ")), action: line.slice(line.indexOf(" ") + 1) }));
  const committed = (entry: { action: string }) => /^(?:commit|cherry-pick|revert|am)\b/.test(entry.action);
  return entries.some((entry) => entry.commit === worktree.head
    && (committed(entry) || (/^rebase\b.*\bfinish\b/.test(entry.action) && entries.some(committed))));
}

/**
 * Whether the base already has every change on `head`, although not the commits
 * themselves: a squash or rebase merge.
 */
async function isSquashMerged(head: string, ahead: number, repo: WorktreeRepository, base: WorktreeBase): Promise<boolean> {
  let mergeBase: string;
  try {
    mergeBase = (await worktreeGit(repo.root, ["merge-base", base.commit, head])).stdout.trim();
  } catch (error) {
    if (error instanceof ProbeCommandError && error.exitCode === 1) return false;
    throw error;
  }
  const trees = await worktreeGit(repo.root, ["rev-parse", `${head}^{tree}`, `${mergeBase}^{tree}`, `${base.commit}^{tree}`]);
  const [headTree, mergeBaseTree, baseTree] = trees.stdout.trim().split("\n");
  // Commits that add up to no change cannot be found in the base.
  if (!headTree || headTree === mergeBaseTree) return false;

  // These commands write objects. Keep them out of the repository.
  const objects = await mkdtemp(join(tmpdir(), "scout-worktree-"));
  const identity = { NAME: "scout", EMAIL: "scout@localhost", DATE: "@0 +0000" };
  const env = {
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(repo.commonGitDir, "objects")),
    ...Object.fromEntries(Object.entries(identity).flatMap(([key, value]) => [[`GIT_AUTHOR_${key}`, value], [`GIT_COMMITTER_${key}`, value]])),
  };
  const patchesInBase = async (commit: string): Promise<boolean> => {
    const { stdout } = await worktreeGit(repo.root,
      ["rev-list", "--cherry-mark", "--right-only", `${base.commit}...${commit}`], { env, maxStdoutBytes: LARGE_OUTPUT_BYTES });
    // `=` marks a commit whose patch is in the base. Merge commits are never marked.
    const commits = stdout.split("\n").filter(Boolean);
    return commits.length > 0 && commits.every((line) => line.startsWith("="));
  };
  try {
    // Merging the branch again would change nothing.
    const merged = await worktreeGit(repo.root, ["merge-tree", "--write-tree", "--no-messages", base.commit, head], { env })
      .then(({ stdout }) => stdout.trim(), () => null); // A conflict, or Git before 2.38.
    if (merged !== null && merged === baseTree) return true;
    // The base has moved on over the same lines. Look for the branch's whole
    // diff as one commit, then for each of its commits.
    const squash = await worktreeGit(repo.root, ["commit-tree", headTree, "-p", mergeBase, "-m", "squash"], { env });
    return await patchesInBase(squash.stdout.trim()) || (ahead > 1 && await patchesInBase(head));
  } finally {
    await rm(objects, { recursive: true, force: true });
  }
}

async function readMergeFacts(
  worktree: RegisteredWorktree,
  repo: WorktreeRepository,
  bases: readonly WorktreeBase[],
  cache?: WorktreeMergeCache,
): Promise<MergeFacts> {
  const [first] = bases;
  if (!first) return { ahead: 0, behind: 0, mergeKind: "none", mergedInto: null };
  const key = [repo.commonGitDir, worktree.path, worktree.branch, worktree.head, ...bases.map((base) => base.commit)].join("\0");
  const known = cache?.get(key);
  if (known) return known;

  const counts = await worktreeGit(repo.root, ["rev-list", "--left-right", "--count", `${first.commit}...${worktree.head}`]);
  const [behind = 0, ahead = 0] = counts.stdout.trim().split(/\s+/).map(Number);
  const facts: MergeFacts = { ahead, behind, mergeKind: "none", mergedInto: null };
  const distinct = bases.filter((base, index) => bases.findIndex((other) => other.commit === base.commit) === index);
  let contained = false;
  for (const base of distinct) {
    if (!await gitSaysYes(repo.root, ["merge-base", "--is-ancestor", worktree.head, base.commit])) continue;
    contained = true;
    if (await hasMergedWork(worktree, repo, base)) {
      Object.assign(facts, { mergeKind: "ancestry", mergedInto: base.name });
      break;
    }
  }
  if (!contained) {
    for (const base of distinct) {
      if (await isSquashMerged(worktree.head, ahead, repo, base)) {
        Object.assign(facts, { mergeKind: "squash", mergedInto: base.name });
        break;
      }
    }
  }
  cache?.set(key, facts);
  return facts;
}

/**
 * Read one worktree's state from Git. Throws when the folder is no longer the
 * worktree that Git registered, or when its HEAD moved since it was listed.
 */
export async function readWorktreeFacts(
  worktree: RegisteredWorktree,
  repo: WorktreeRepository,
  bases: readonly WorktreeBase[],
  cache?: WorktreeMergeCache,
): Promise<WorktreeFacts> {
  const { path } = worktree;
  // A linked worktree has a .git file. A folder reused for a separate clone,
  // or one that lost its pointer, is not the registered worktree.
  if (!(await lstat(join(path, ".git"))).isFile()) throw new Error("the folder is not the worktree Git registered");
  const identity = await worktreeGit(path, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "HEAD"]);
  const [topLevel, commonGitDir, head] = identity.stdout.trimEnd().split("\n");
  if (!topLevel || !commonGitDir || await realpath(topLevel) !== path || await realpath(commonGitDir) !== repo.commonGitDir) {
    throw new Error("the folder is not the worktree Git registered");
  }
  if (head !== worktree.head) throw new Error("its HEAD moved while Scout was reading it");

  // Override status settings that can hide untracked files or changed submodules.
  const status = await worktreeGit(path,
    ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"],
    { timeoutMs: 120_000, maxStdoutBytes: LARGE_OUTPUT_BYTES });
  const records = status.stdout.split("\0").filter(Boolean);
  const ignored = records.filter((record) => record.startsWith("!! ")).map((record) => record.slice(3));
  const untracked = records.filter((record) => record.startsWith("?? ")).length;
  const trackedChanges = records.length - ignored.length - untracked;
  const flags = await worktreeGit(path, ["ls-files", "-v", "-z"], { maxStdoutBytes: LARGE_OUTPUT_BYTES });

  const rank = (file: string): number => isSecretPath(file) ? 0 : file.endsWith("/") ? 2 : 1;
  ignored.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));

  const { mergedInto, ...merge } = await readMergeFacts(worktree, repo, bases, cache);
  const onDefaultBranch = worktree.branch !== null && bases.some((base) => base.ref === `refs/heads/${worktree.branch}`);
  const mergeKind = onDefaultBranch ? "none" : merge.mergeKind;
  return {
    git: {
      dirty: trackedChanges + untracked > 0,
      untracked,
      ahead: merge.ahead,
      behind: merge.behind,
      baseRef: bases[0]?.name ?? null,
      mergedIntoBase: mergeKind !== "none",
      mergeKind,
      ignoredFiles: ignored.slice(0, MAX_IGNORED_FILES),
      ignoredFileCount: ignored.length,
    },
    trackedChanges,
    hiddenPaths: flags.stdout.split("\0").some((record) => /^[a-zS] /.test(record)),
    onDefaultBranch,
    mergedInto: mergeKind === "none" ? null : mergedInto,
  };
}

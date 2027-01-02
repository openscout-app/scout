/**
 * Which git checkout a folder is in and, for a linked worktree, which main
 * checkout it belongs to.
 *
 * Permission grants and rules follow a repository into its linked worktrees,
 * so this answer decides what an agent may do. A `.git` file is only a claim:
 * anyone who can write a folder can write `gitdir: <someone else's repo>` into
 * it. The claim counts only when the repository confirms it, by naming this
 * same folder in the `gitdir` file git keeps on its side. A submodule, a
 * symlink, a bare repository, an unreadable file or any mismatch is an
 * ordinary checkout that inherits nothing.
 *
 * Reads files only. It never runs git, so it is safe on the runtime's hot paths.
 */

import { lstatSync, readFileSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export type GitCheckout = {
  /** The checkout's own top folder, symlinks resolved. */
  root: string;
  /** The main checkout of a verified linked worktree. Otherwise the same as `root`. */
  repoRoot: string;
  /** True only for a linked worktree its repository confirms. */
  linked: boolean;
};

/** Git's pointer files hold one path. Anything longer is not one. */
const MAX_POINTER_BYTES = 8 * 1024;
const MAX_LINK_HOPS = 16;
const MAX_VERIFIED = 512;

type Verified = { repoRoot: string; files: ReadonlyArray<{ path: string; stamp: string }> };
/**
 * Confirmed worktrees by real path. Every hit compares the three pointer files
 * with what was verified, so a changed, moved or removed one is read again.
 * Failures are not kept: a worktree that `git worktree repair` fixes counts at once.
 */
const verified = new Map<string, Verified>();

/** The checkout that holds `cwd`, or null outside git. `cwd` may be a file, or not exist yet. */
export function resolveGitCheckout(cwd: string): GitCheckout | null {
  if (!cwd || !isAbsolute(cwd)) return null;
  for (let root = canonicalPath(cwd); ; root = dirname(root)) {
    const marker = entryAt(join(root, ".git"));
    if (marker) {
      const repoRoot = marker === "unreadable" || !marker.isFile() ? null : linkedRepoRoot(root, marker);
      return repoRoot ? { root, repoRoot, linked: true } : { root, repoRoot: root, linked: false };
    }
    if (dirname(root) === root) return null;
  }
}

/**
 * The real path of `path`, with the part that does not exist yet kept as
 * written. A dangling symlink resolves to where a write through it would land.
 */
export function canonicalPath(path: string, hops = 0): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    // Missing, or a link to something missing: resolve what does exist.
  }
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  const here = join(canonicalPath(parent, hops), basename(absolute));
  if (hops >= MAX_LINK_HOPS) return here;
  let target: string;
  try {
    target = readlinkSync(here);
  } catch {
    return here;
  }
  return canonicalPath(resolve(dirname(here), target), hops + 1);
}

function entryAt(path: string): Stats | "unreadable" | null {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : "unreadable";
  }
}

/** The main checkout for the worktree at `root`, or null when its repository does not confirm it. */
function linkedRepoRoot(root: string, marker: Stats): string | null {
  const known = verified.get(root);
  if (known?.files.every((file) => stampAt(file.path) === file.stamp)) return known.repoRoot;
  verified.delete(root);
  try {
    // Stamped before it is read, so a change in between is never kept as verified.
    const stamped = (path: string) => ({ path, stamp: stampAt(path) ?? "" });
    const files = [stamped(join(root, ".git"))];
    const claim = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readPointer(join(root, ".git"), marker))?.[1];
    if (!claim) return null;

    // `<main>/.git/worktrees/<name>` and nothing else. A submodule's folder is
    // under `.git/modules`, and so is a worktree of a submodule.
    const admin = realpathSync(resolve(root, claim));
    const gitDir = dirname(dirname(admin));
    const repoRoot = dirname(gitDir);
    if (basename(dirname(admin)) !== "worktrees" || basename(gitDir) !== ".git" || repoRoot.split(sep).includes(".git")) return null;

    const commonPath = join(admin, "commondir");
    const backPath = join(admin, "gitdir");
    files.push(stamped(commonPath), stamped(backPath));
    if (realpathSync(resolve(admin, readPointer(commonPath).trim())) !== gitDir) return null;

    // The back-pointer: the repository's own record of where this worktree is.
    const back = resolve(admin, readPointer(backPath).replace(/\r?\n$/, ""));
    const backRoot = dirname(back);
    if (basename(back) !== ".git" || lstatSync(backRoot).isSymbolicLink() || realpathSync(backRoot) !== root) return null;

    if (files.every((file) => file.stamp)) {
      if (verified.size >= MAX_VERIFIED) verified.clear();
      verified.set(root, { repoRoot, files });
    }
    return repoRoot;
  } catch {
    return null;
  }
}

/** A pointer file's text. Throws unless it is a small regular file. */
function readPointer(path: string, stats = lstatSync(path)): string {
  if (!stats.isFile() || stats.size > MAX_POINTER_BYTES) throw new Error("not a git pointer file");
  return readFileSync(path, "utf8");
}

function stampAt(path: string): string | null {
  try {
    const stats = lstatSync(path);
    return stats.isFile() ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}` : null;
  } catch {
    return null;
  }
}

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { canonicalPath, resolveGitCheckout } from "./git-checkout.js";
import { execSystemFile } from "./system-probes/exec.js";

const base = realpathSync(mkdtempSync(join(tmpdir(), "scout-git-checkout-")));
const main = join(base, "app");
const worktree = join(base, "trees", "feature");
afterAll(() => rmSync(base, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execSystemFile("git", [
  "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "protocol.file.allow=always", ...args,
], { cwd, timeoutMs: 20_000 });
const unlinked = (root: string) => ({ root, repoRoot: root, linked: false });
const linked = (root: string, repoRoot = main) => ({ root, repoRoot, linked: true });

/** A folder whose `.git` file says whatever the test wants. */
function claiming(name: string, pointer: string): string {
  const folder = join(base, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, ".git"), pointer);
  return folder;
}

beforeAll(async () => {
  mkdirSync(join(main, "packages", "web"), { recursive: true });
  await git(main, "init", "-q", "-b", "main");
  await git(main, "commit", "-q", "--allow-empty", "-m", "Start");
  await git(main, "worktree", "add", "-q", "-b", "feature", worktree);
  mkdirSync(join(worktree, "packages", "web"), { recursive: true });
});

describe("resolveGitCheckout", () => {
  test("a main checkout is its own repository, from any folder or file in it", () => {
    for (const path of [main, join(main, "packages", "web"), join(main, "not", "there", "yet.ts")]) {
      expect(resolveGitCheckout(path)).toEqual(unlinked(main));
    }
    expect(resolveGitCheckout(join(base, "trees"))).toBeNull();
    expect(resolveGitCheckout("relative/path")).toBeNull();
  });

  test("a linked worktree git made belongs to its main checkout, with absolute or relative pointers", () => {
    expect(resolveGitCheckout(worktree)).toEqual(linked(worktree));
    expect(resolveGitCheckout(join(worktree, "packages", "web", "new.ts"))).toEqual(linked(worktree));

    // What `worktree.useRelativePaths` writes.
    const admin = join(main, ".git", "worktrees", "relative");
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(admin, "gitdir"), "../../../../trees/relative/.git\n");
    const relative = claiming("trees/relative", "gitdir: ../../app/.git/worktrees/relative\n");
    expect(resolveGitCheckout(relative)).toEqual(linked(relative));
  });

  test("a .git file the repository does not confirm inherits nothing", () => {
    const admin = join(main, ".git", "worktrees", "feature");
    const forged = [
      claiming("forged/worktree", `gitdir: ${admin}\n`),
      claiming("forged/repository", `gitdir: ${join(main, ".git")}\n`),
      claiming("forged/missing", `gitdir: ${join(main, ".git", "worktrees", "none")}\n`),
      claiming("forged/dots", `gitdir: ${join(main, ".git")}/modules/../worktrees/feature\n`),
      claiming("forged/garbage", "not a pointer\n"),
      claiming("forged/oversized", `gitdir: ${admin}${" ".repeat(10_000)}\n`),
    ];
    for (const folder of forged) expect(resolveGitCheckout(folder)).toEqual(unlinked(folder));

    // Its own repository-shaped folder names the forger, but the common directory is someone else's.
    const fake = join(base, "forged", "own", "x", ".git", "worktrees", "y");
    mkdirSync(fake, { recursive: true });
    const own = claiming("forged/own", `gitdir: ${fake}\n`);
    writeFileSync(join(fake, "gitdir"), `${join(own, ".git")}\n`);
    writeFileSync(join(fake, "commondir"), `${join(main, ".git")}\n`);
    expect(resolveGitCheckout(own)).toEqual(unlinked(own));
  });

  test("a symlink never carries one checkout's identity to another folder", () => {
    const borrowed = join(base, "borrowed");
    mkdirSync(borrowed);
    symlinkSync(join(worktree, ".git"), join(borrowed, ".git"));
    expect(resolveGitCheckout(borrowed)).toEqual(unlinked(borrowed));

    // A link inside a worktree is judged where it lands.
    const outside = join(base, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(worktree, "way-out"));
    expect(resolveGitCheckout(join(worktree, "way-out"))).toBeNull();
    // A link to the worktree is the worktree.
    symlinkSync(worktree, join(base, "alias"));
    expect(resolveGitCheckout(join(base, "alias"))).toEqual(linked(worktree));
  });

  test("a submodule, and a worktree of one, inherit nothing", async () => {
    const library = join(base, "library");
    mkdirSync(library);
    await git(library, "init", "-q", "-b", "main");
    await git(library, "commit", "-q", "--allow-empty", "-m", "Start");
    await git(main, "submodule", "--quiet", "add", library, "vendor/library");
    const submodule = join(main, "vendor", "library");
    expect(readFileSync(join(submodule, ".git"), "utf8")).toContain(".git/modules/");
    expect(resolveGitCheckout(submodule)).toEqual(unlinked(submodule));

    const tree = join(base, "trees", "library");
    await git(submodule, "worktree", "add", "-q", "-b", "feature", tree);
    expect(resolveGitCheckout(tree)).toEqual(unlinked(tree));
  });

  test("a worktree of a bare repository has no main checkout to inherit from", async () => {
    const bare = join(base, "bare.git");
    await git(base, "clone", "-q", "--bare", main, bare);
    const tree = join(base, "trees", "bare");
    await git(bare, "worktree", "add", "-q", "-b", "from-bare", tree);
    expect(resolveGitCheckout(tree)).toEqual(unlinked(tree));
  });

  test("a verified worktree is read again when its pointers change, in both directions", async () => {
    const before = join(base, "trees", "moving");
    const after = join(base, "trees", "moved");
    await git(main, "worktree", "add", "-q", "-b", "moving", before);
    expect(resolveGitCheckout(before)).toEqual(linked(before));
    renameSync(before, after);
    expect(resolveGitCheckout(after)).toEqual(unlinked(after));
    await git(main, "worktree", "repair", after);
    expect(resolveGitCheckout(after)).toEqual(linked(after));

    // Someone else's folder at the old path cannot reuse the earlier answer.
    const squatter = claiming("trees/moving", readFileSync(join(after, ".git"), "utf8"));
    expect(resolveGitCheckout(squatter)).toEqual(unlinked(squatter));
    await git(main, "worktree", "remove", "--force", after);
    expect(resolveGitCheckout(after)).toBeNull();
  });
});

test("canonicalPath follows a dangling link to where a write through it would land", () => {
  const folder = join(base, "links");
  mkdirSync(folder);
  symlinkSync(join(main, "new-file.ts"), join(folder, "dangling"));
  symlinkSync(join(folder, "loop-b"), join(folder, "loop-a"));
  symlinkSync(join(folder, "loop-a"), join(folder, "loop-b"));
  expect(canonicalPath(join(folder, "dangling"))).toBe(join(main, "new-file.ts"));
  expect(canonicalPath(join(folder, "missing", "file.ts"))).toBe(join(folder, "missing", "file.ts"));
  expect(canonicalPath(join(folder, "loop-a"))).toStartWith(folder);
});

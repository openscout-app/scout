import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOpenPullRequestLabelProvider,
  parseGitHead,
  parseGitHubRepo,
  parseOriginUrl,
  readGitCheckout,
  type GhExec,
} from "./agent-label-open-pr.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "open-pr-"));
  dirs.push(dir);
  return dir;
}

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A main checkout on `main` with a GitHub origin, and a linked worktree on `feat/x`. */
function repoWithWorktree(origin = "git@github.com:openscout-app/scout.git") {
  const root = tempDir();
  const main = join(root, "scout");
  const git = join(main, ".git");
  write(join(git, "HEAD"), "ref: refs/heads/main\n");
  write(join(git, "config"), `[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/other/fork.git\n[remote "origin"]\n\turl = ${origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  write(join(git, "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n");
  const wtGit = join(git, "worktrees", "scout-x");
  write(join(wtGit, "HEAD"), "ref: refs/heads/feat/x\n");
  write(join(wtGit, "commondir"), "../..\n");
  const worktree = join(root, "scout-x");
  write(join(worktree, ".git"), `gitdir: ${wtGit}\n`);
  mkdirSync(join(worktree, "packages", "runtime"), { recursive: true });
  return { main, worktree };
}

function ghReturning(rows: unknown[], calls: string[][] = []): GhExec {
  return async (args) => {
    calls.push([...args]);
    return { stdout: JSON.stringify(rows), stderr: "", exitCode: 0 };
  };
}

describe("git checkout reading", () => {
  test("HEAD: a branch, or nothing when detached", () => {
    expect(parseGitHead("ref: refs/heads/feat/agents-call\n")).toBe("feat/agents-call");
    expect(parseGitHead("3f2a9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b\n")).toBeUndefined();
    expect(parseGitHead(undefined)).toBeUndefined();
  });

  test("origin: ssh, scp-style and https GitHub URLs", () => {
    expect(parseGitHubRepo("git@github.com:openscout-app/scout.git")).toBe("openscout-app/scout");
    expect(parseGitHubRepo("ssh://git@github.com/openscout-app/scout.git")).toBe("openscout-app/scout");
    expect(parseGitHubRepo("ssh://git@github.com:22/openscout-app/scout")).toBe("openscout-app/scout");
    expect(parseGitHubRepo("https://github.com/openscout-app/scout.git")).toBe("openscout-app/scout");
    expect(parseGitHubRepo("https://user@github.com/openscout-app/scout/")).toBe("openscout-app/scout");
    expect(parseGitHubRepo("https://gitlab.com/openscout-app/scout.git")).toBeUndefined();
    expect(parseGitHubRepo("/srv/git/scout.git")).toBeUndefined();
    expect(parseOriginUrl('[remote "upstream"]\n\turl = a\n[remote "origin"]\n\turl = b\n')).toBe("b");
    expect(parseOriginUrl('[remote "upstream"]\n\turl = a\n')).toBeUndefined();
  });

  test("a linked worktree's .git file leads to its HEAD and, through commondir, to the shared config", async () => {
    const { main, worktree } = repoWithWorktree();
    expect(await readGitCheckout(join(worktree, "packages", "runtime"))).toEqual({
      branch: "feat/x", repo: "openscout-app/scout", defaultBranch: "main",
    });
    expect(await readGitCheckout(main)).toEqual({ branch: "main", repo: "openscout-app/scout", defaultBranch: "main" });
    expect(await readGitCheckout(tempDir())).toBeUndefined();
    expect(await readGitCheckout("relative/path")).toBeUndefined();
  });
});

describe("has:open-pr provider", () => {
  test("labels agents whose branch has an open PR; default branch, detached, forks and no repo get none; one gh call per repo", async () => {
    const { main, worktree } = repoWithWorktree("https://github.com/openscout-app/scout.git");
    const detached = tempDir();
    write(join(detached, ".git", "HEAD"), "3f2a9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b\n");
    write(join(detached, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:openscout-app/scout.git\n');
    const calls: string[][] = [];
    const provider = createOpenPullRequestLabelProvider({
      exec: ghReturning([
        { number: 2705, headRefName: "feat/x", url: "https://github.com/openscout-app/scout/pull/2705", title: "x", isDraft: false, isCrossRepository: false },
        { number: 2710, headRefName: "feat/x", isCrossRepository: false },
        { number: 9, headRefName: "main", isCrossRepository: true },
        { number: 11, headRefName: "feat/y", isCrossRepository: true },
      ], calls),
    });
    const result = await provider.resolve([
      { agentId: "wt", local: true, checkoutPaths: [worktree] },
      { agentId: "main", local: true, checkoutPaths: [main] },
      { agentId: "card", local: true, checkoutPaths: [main], branch: "feat/y" },
      { agentId: "detached", local: true, checkoutPaths: [detached] },
      { agentId: "remote", local: false, checkoutPaths: [], branch: "feat/x" },
      { agentId: "nowhere", local: true, checkoutPaths: [tempDir()] },
    ]);
    expect(Object.fromEntries(result.labels)).toEqual({
      wt: [["has", "open-pr"], ["pr", "2705"], ["pr", "2710"]],
    });
    expect(result.warnings).toEqual([]);
    expect(calls).toEqual([["pr", "list", "--repo", "openscout-app/scout", "--state", "open", "--limit", "500", "--json", "number,headRefName,url,title,isDraft,isCrossRepository"]]);
  });

  test("the card's branch wins over the checkout's HEAD", async () => {
    const { main } = repoWithWorktree();
    const provider = createOpenPullRequestLabelProvider({ exec: ghReturning([{ number: 3, headRefName: "feat/card", isCrossRepository: false }]) });
    const result = await provider.resolve([{ agentId: "a", local: true, checkoutPaths: [main], branch: "feat/card" }]);
    expect(result.labels.get("a")).toEqual([["has", "open-pr"], ["pr", "3"]]);
  });

  test("caches a repo's list for 60 s", async () => {
    const { worktree } = repoWithWorktree();
    let now = 1_000;
    const calls: string[][] = [];
    const provider = createOpenPullRequestLabelProvider({ exec: ghReturning([], calls), now: () => now });
    const subjects = [{ agentId: "a", local: true, checkoutPaths: [worktree] }];
    await provider.resolve(subjects);
    now += 59_000;
    await provider.resolve(subjects);
    expect(calls).toHaveLength(1);
    now += 2_000;
    await provider.resolve(subjects);
    expect(calls).toHaveLength(2);
  });

  test("gh failing or missing yields a warning and no labels, and is not cached", async () => {
    const { worktree } = repoWithWorktree();
    let attempts = 0;
    const failing = createOpenPullRequestLabelProvider({
      exec: async () => { attempts++; return { stdout: "", stderr: "gh: To get started, run: gh auth login", exitCode: 4 }; },
    });
    const subjects = [{ agentId: "a", local: true, checkoutPaths: [worktree] }];
    const result = await failing.resolve(subjects);
    expect(result.labels.size).toBe(0);
    expect(result.warnings).toEqual(["has:open-pr: gh pr list --repo openscout-app/scout failed (gh exited 4: gh: To get started, run: gh auth login); its agents get no pr labels."]);
    await failing.resolve(subjects);
    expect(attempts).toBe(2);

    const missing = createOpenPullRequestLabelProvider({ exec: async () => { throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }); } });
    const gone = await missing.resolve(subjects);
    expect(gone.labels.size).toBe(0);
    expect(gone.warnings![0]).toContain("spawn gh ENOENT");
  });

  test("no repo among the subjects means no gh call", async () => {
    let attempts = 0;
    const provider = createOpenPullRequestLabelProvider({ exec: async () => { attempts++; return { stdout: "[]", stderr: "", exitCode: 0 }; } });
    await provider.resolve([{ agentId: "a", local: true, checkoutPaths: [tempDir()] }, { agentId: "r", local: false, checkoutPaths: [] }]);
    expect(attempts).toBe(0);
  });
});

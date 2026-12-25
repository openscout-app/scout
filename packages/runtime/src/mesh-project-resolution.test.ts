import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildMeshProjectHint,
  clearGitOriginRemoteCache,
  gitRemoteSlugsMatch,
  isTransientOrWorktreePath,
  normalizeGitRemoteSlug,
  parseGitOriginRemoteFromConfig,
  readGitOriginRemoteSlug,
  readGitOriginRemoteSlugCached,
  resolveRemoteProjectRoot,
} from "./mesh-project-resolution.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "scout-proj-res-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearGitOriginRemoteCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("mesh project resolution", () => {
  test("normalizes SSH, HTTPS, credentialed, and bare git remote slugs", () => {
    expect(normalizeGitRemoteSlug("git@github.com:example-org/demo-repo.git")).toBe("github.com/example-org/demo-repo");
    expect(normalizeGitRemoteSlug("https://github.com/Example-Org/Demo-Repo.git")).toBe("github.com/example-org/demo-repo");
    expect(normalizeGitRemoteSlug("https://ghp_secret_token@github.com/example-org/demo-repo.git")).toBe("github.com/example-org/demo-repo");
    expect(normalizeGitRemoteSlug("ssh://git@github.com:22/example-org/demo-repo")).toBe("github.com/example-org/demo-repo");
    expect(normalizeGitRemoteSlug("example-org/demo-repo")).toBe("example-org/demo-repo");
    expect(normalizeGitRemoteSlug("single-name")).toBeNull();

    expect(gitRemoteSlugsMatch("github.com/example-org/demo-repo", "example-org/demo-repo")).toBe(true);
    expect(gitRemoteSlugsMatch("example-org/demo-repo", "git@github.com:example-org/demo-repo.git")).toBe(true);
    expect(gitRemoteSlugsMatch("github.com/example-org/other-repo", "example-org/demo-repo")).toBe(false);
  });

  test("parses [remote \"origin\"] from .git/config and follows linked worktree gitdir/commondir", () => {
    const config = [
      "[core]",
      "\trepositoryformatversion = 0",
      '[remote "upstream"]',
      "\turl = git@github.com:other/upstream.git",
      '[remote "origin"]',
      "\turl = git@github.com:example-org/widget.git",
      "\tfetch = +refs/heads/*:refs/remotes/origin/*",
    ].join("\n");
    expect(parseGitOriginRemoteFromConfig(config)).toBe("github.com/example-org/widget");

    const root = makeTempDir();
    const repoDir = join(root, "widget");
    const worktreeGitDir = join(repoDir, ".git", "worktrees", "wt-1");
    const worktreeDir = join(root, "widget-wt-1");
    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(worktreeDir, { recursive: true });
    writeFileSync(join(repoDir, ".git", "config"), config);
    writeFileSync(join(worktreeGitDir, "commondir"), "../..\n");
    writeFileSync(join(worktreeDir, ".git"), `gitdir: ${worktreeGitDir}\n`);

    expect(readGitOriginRemoteSlug(repoDir)).toBe("github.com/example-org/widget");
    expect(readGitOriginRemoteSlug(worktreeDir)).toBe("github.com/example-org/widget");
    expect(readGitOriginRemoteSlugCached(repoDir, 1_000)).toBe("github.com/example-org/widget");
  });

  test("a known origin is read again after 15 minutes, a missing one after one", () => {
    const root = makeTempDir();
    const [known, late] = ["known", "late"].map((name) => {
      mkdirSync(join(root, name, ".git"), { recursive: true });
      return join(root, name);
    }) as [string, string];
    const origin = (directory: string, name: string) =>
      writeFileSync(join(directory, ".git", "config"), `[remote "origin"]\n\turl = https://github.com/example-org/${name}.git\n`);
    origin(known, "before");
    expect([known, late].map((directory) => readGitOriginRemoteSlugCached(directory, 0))).toEqual(["github.com/example-org/before", null]);
    origin(known, "after");
    origin(late, "late");
    expect(readGitOriginRemoteSlugCached(late, 59_999)).toBeNull();
    expect(readGitOriginRemoteSlugCached(late, 60_000)).toBe("github.com/example-org/late");
    expect(readGitOriginRemoteSlugCached(known, 15 * 60_000 - 1)).toBe("github.com/example-org/before");
    expect(readGitOriginRemoteSlugCached(known, 15 * 60_000)).toBe("github.com/example-org/after");
  });

  test("builds portable project hints for local checkouts, repo names, and org/repo slugs", () => {
    const fakeHome = "/Users/alice";
    const localCheckout = "/Users/alice/dev/example/widget";
    expect(buildMeshProjectHint(localCheckout, {
      homeDir: fakeHome,
      isDirectory: (path) => path === localCheckout,
      readGitRemote: () => "github.com/example-org/widget",
    })).toEqual({
      gitRemote: "github.com/example-org/widget",
      name: "widget",
      relativePath: "dev/example/widget",
    });

    expect(buildMeshProjectHint("widget", { homeDir: fakeHome, isDirectory: () => false })).toEqual({
      name: "widget",
    });

    expect(buildMeshProjectHint("example-org/widget", { homeDir: fakeHome, isDirectory: () => false })).toEqual({
      gitRemote: "example-org/widget",
      name: "widget",
      relativePath: "example-org/widget",
    });
  });

  test("resolves direct path, cross-home git remote, basename fallback, and canonical over worktree/tmp", () => {
    const peerDirs = new Set([
      "/Users/bob/code/widget",
      "/Users/bob/code/widget-wt",
      "/tmp/widget",
      "/Users/bob/code/.claude/worktrees/widget",
      "/Users/bob/code/solo-app",
    ]);
    const remotes: Record<string, string | null> = {
      "/Users/bob/code/widget": "github.com/example-org/widget",
      "/Users/bob/code/widget-wt": "github.com/example-org/widget",
      "/tmp/widget": "github.com/example-org/widget",
      "/Users/bob/code/.claude/worktrees/widget": "github.com/example-org/widget",
      "/Users/bob/code/solo-app": null,
    };
    const worktrees = new Set(["/Users/bob/code/widget-wt"]);
    const baseOpts = {
      candidateRoots: [...peerDirs],
      nodeId: "peer-node",
      homeDir: "/Users/bob",
      isDirectory: (p: string) => peerDirs.has(p),
      readGitRemote: (p: string) => remotes[p] ?? null,
      isWorktree: (p: string) => worktrees.has(p),
    };

    // 1. Direct path fast path.
    expect(resolveRemoteProjectRoot({
      ...baseOpts,
      projectPath: "/Users/bob/code/widget",
    })).toEqual({ ok: true, projectRoot: "/Users/bob/code/widget", matchKind: "direct" });

    // 2. Cross-home git remote match prefers canonical checkout over linked worktree & tmp.
    expect(resolveRemoteProjectRoot({
      ...baseOpts,
      projectPath: "/Users/alice/dev/widget",
      projectHint: { gitRemote: "github.com/example-org/widget", name: "widget" },
    })).toEqual({ ok: true, projectRoot: "/Users/bob/code/widget", matchKind: "git_remote" });

    // 3. Logical org/repo slug resolves via git remote.
    expect(resolveRemoteProjectRoot({
      ...baseOpts,
      projectPath: "example-org/widget",
    })).toEqual({ ok: true, projectRoot: "/Users/bob/code/widget", matchKind: "git_remote" });

    // 4. Basename fallback when git remote is unavailable.
    expect(resolveRemoteProjectRoot({
      ...baseOpts,
      projectPath: "solo-app",
    })).toEqual({ ok: true, projectRoot: "/Users/bob/code/solo-app", matchKind: "basename" });

    // 5. Unknown project returns project_unknown.
    expect(resolveRemoteProjectRoot({
      ...baseOpts,
      projectPath: "nonexistent-repo",
    })).toMatchObject({ ok: false, reason: "project_unknown" });

    expect(isTransientOrWorktreePath("/private/tmp/demo")).toBe(true);
    expect(isTransientOrWorktreePath("/Users/bob/.codex/worktrees/demo")).toBe(true);
    expect(isTransientOrWorktreePath("/Users/bob/code/widget")).toBe(false);
  });

  test("returns project_ambiguous with candidate list when multiple canonical checkouts match equally", () => {
    const dirs = new Set(["/Users/bob/work/app", "/Users/bob/personal/app"]);
    const remotes: Record<string, string | null> = {
      "/Users/bob/work/app": "github.com/example-org/app",
      "/Users/bob/personal/app": "github.com/example-org/app",
    };

    const result = resolveRemoteProjectRoot({
      projectPath: "app",
      projectHint: { gitRemote: "github.com/example-org/app", name: "app" },
      candidateRoots: [...dirs],
      nodeId: "peer-node",
      homeDir: "/Users/bob",
      isDirectory: (p) => dirs.has(p),
      readGitRemote: (p) => remotes[p] ?? null,
      isWorktree: () => false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok && result.reason === "project_ambiguous") {
      expect(result.candidates).toEqual(["/Users/bob/personal/app", "/Users/bob/work/app"]);
      expect(result.detail).toContain("Candidates on peer-node:");
    } else {
      throw new Error(`Expected project_ambiguous, got ${JSON.stringify(result)}`);
    }

    // relativePath suffix breaks the tie cleanly when caller came from a matching relative layout.
    const narrowed = resolveRemoteProjectRoot({
      projectPath: "/Users/alice/work/app",
      projectHint: { gitRemote: "github.com/example-org/app", name: "app", relativePath: "work/app" },
      candidateRoots: [...dirs],
      nodeId: "peer-node",
      homeDir: "/Users/bob",
      isDirectory: (p) => dirs.has(p),
      readGitRemote: (p) => remotes[p] ?? null,
      isWorktree: () => false,
    });
    expect(narrowed).toEqual({ ok: true, projectRoot: "/Users/bob/work/app", matchKind: "git_remote" });
  });
});

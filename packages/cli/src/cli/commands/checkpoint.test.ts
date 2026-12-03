import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { CHECKPOINT_SCHEMA, validateCheckpoint, type ScoutCheckpoint } from "@openscout/protocol";

import { createScoutCommandContext } from "../context.ts";
import { runCheckpointCommand, type CheckpointVerifyReport } from "./checkpoint.ts";

const tempDirs: string[] = [];

function createTempGitRepo(): { repoDir: string; baseHead: string; currentHead: string } {
  const root = mkdtempSync(join(tmpdir(), "scout-checkpoint-test-"));
  tempDirs.push(root);
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test Author",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test Author",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();

  git("init", "-b", "main");
  git("remote", "add", "origin", "https://ghp_supersecret@github.com/openscout-app/scout.git");
  git("remote", "add", "localbox", "/tmp/some-local-mirror");
  git("remote", "add", "lan", "ssh://art@arts-mini.local/repo.git");

  writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf8");
  git("add", "README.md");
  git("commit", "-m", "Initial commit");
  const baseHead = git("rev-parse", "HEAD");

  git("checkout", "-b", "feat/checkpoint-demo");
  mkdirSync(join(repoDir, "docs"), { recursive: true });
  mkdirSync(join(repoDir, "packages", "sub"), { recursive: true });
  writeFileSync(join(repoDir, "docs", "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  writeFileSync(join(repoDir, "packages", "sub", "index.ts"), "export const ok = true;\n", "utf8");
  git("add", ".");
  git("commit", "-m", "Add demo files");
  const currentHead = git("rev-parse", "HEAD");

  return { repoDir, baseHead, currentHead };
}

function makeCtx(cwd: string, mode: "plain" | "json" = "plain") {
  const out: string[] = [];
  const err: string[] = [];
  const context = createScoutCommandContext({
    cwd,
    env: {
      PATH: process.env.PATH,
      // Explicitly point broker at a dead port to prove zero runtime dependency.
      OPENSCOUT_BROKER_URL: "http://127.0.0.1:1",
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    outputMode: mode,
    isTty: false,
  });
  return { context, out, err };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("scout checkpoint CLI", () => {
  test("creates and strictly verifies a clean committed checkpoint offline with sanitized output", async () => {
    const { repoDir, baseHead, currentHead } = createTempGitRepo();
    const outFile = join(repoDir, "..", "checkpoint.json");

    const create = makeCtx(repoDir, "plain");
    await runCheckpointCommand(create.context, [
      "--base",
      "main",
      "--check",
      "test -f index.ts",
      "--cwd",
      "packages/sub",
      "--attach",
      "docs/shot.png",
      "--note",
      "Clean check passed on HEAD.",
      "--session",
      "ses-abc",
      "--harness",
      "codex",
      "--model",
      "gpt-6.2-astra",
      "--out",
      outFile,
    ]);

    const raw = readFileSync(outFile, "utf8");
    expect(raw.includes(repoDir)).toBe(false);
    expect(raw.includes(homedir())).toBe(false);
    expect(raw.includes(hostname())).toBe(false);
    expect(raw.includes("ghp_supersecret")).toBe(false);
    expect(raw.includes("arts-mini.local")).toBe(false);

    const parsed = JSON.parse(raw) as ScoutCheckpoint;
    const validated = validateCheckpoint(parsed);
    expect(validated.ok).toBe(true);
    expect(parsed.schema).toBe(CHECKPOINT_SCHEMA);
    expect(parsed.subject.head).toBe(currentHead);
    expect(parsed.subject.base).toBe(baseHead);
    expect(parsed.subject.dirty).toBe(false);
    expect(parsed.subject.remotes).toEqual(["github.com/openscout-app/scout"]);
    expect(parsed.subject.branch).toBe("feat/checkpoint-demo");
    expect(parsed.checks).toHaveLength(1);
    expect(parsed.checks[0]?.cwd).toBe("packages/sub");
    expect(parsed.checks[0]?.exitCode).toBe(0);
    expect(parsed.checks[0]?.revision).toBe(currentHead);
    expect(parsed.checks[0]?.evidence).toBe("observed");
    expect(parsed.assets).toHaveLength(1);
    expect(parsed.assets[0]?.path).toBe("docs/shot.png");
    expect(parsed.assets[0]?.mediaType).toBe("image/png");
    expect(parsed.assets[0]?.gitBlob).toMatch(/^[a-f0-9]{40}$/);
    expect(parsed.source).toEqual({
      kind: "session",
      harness: "codex",
      nativeSessionId: "ses-abc",
      model: "gpt-6.2-astra",
    });
    expect(parsed.missing).toEqual([]);

    const verify = makeCtx(repoDir, "json");
    await runCheckpointCommand(verify.context, ["verify", outFile, "--strict"]);
    const report = JSON.parse(verify.out.join("\n")) as CheckpointVerifyReport;
    expect(report.ok).toBe(true);
    expect(report.headPresent).toBe(true);
    expect(report.basePresent).toBe(true);
    expect(report.baseIsAncestor).toBe(true);
    expect(report.assets[0]?.status).toBe("matched_worktree");
    expect(report.unboundChecks).toBe(0);
    expect(report.failedChecks).toBe(0);
  });

  test("dirty checkout identifies committed HEAD, leaves check unbound, and includes no unselected files", async () => {
    const { repoDir, currentHead } = createTempGitRepo();
    // Dirty tracked file + unselected untracked file
    writeFileSync(join(repoDir, "README.md"), "# Dirty edit\n", "utf8");
    writeFileSync(join(repoDir, "unselected.txt"), "should not appear\n", "utf8");

    const create = makeCtx(repoDir, "plain");
    await runCheckpointCommand(create.context, [
      "--check",
      "true",
      "--out",
      "-",
    ]);

    const raw = create.out.join("\n");
    const parsed = JSON.parse(raw) as ScoutCheckpoint;
    expect(validateCheckpoint(parsed).ok).toBe(true);
    expect(parsed.subject.head).toBe(currentHead);
    expect(parsed.subject.dirty).toBe(true);
    expect(parsed.checks[0]?.exitCode).toBe(0);
    expect(parsed.checks[0]?.revision).toBeNull();
    expect(parsed.assets).toEqual([]);
    expect(parsed.missing).toEqual(["base_unknown", "worktree_dirty", "check_unbound"]);
    expect(raw.includes("unselected.txt")).toBe(false);

    const outFile = join(repoDir, "..", "dirty-checkpoint.json");
    writeFileSync(outFile, `${raw}\n`, "utf8");

    // Non-strict verify succeeds with warnings
    const verifyLoose = makeCtx(repoDir, "json");
    await runCheckpointCommand(verifyLoose.context, ["verify", outFile]);
    const looseReport = JSON.parse(verifyLoose.out.join("\n")) as CheckpointVerifyReport;
    expect(looseReport.ok).toBe(true);
    expect(looseReport.unboundChecks).toBe(1);
    expect(looseReport.warnings.length).toBeGreaterThan(0);

    // Strict verify fails because worktree was dirty and check was unbound
    const verifyStrict = makeCtx(repoDir, "plain");
    await expect(runCheckpointCommand(verifyStrict.context, ["verify", outFile, "--strict"])).rejects.toThrow(
      /strict:/,
    );
  });

  test("marks a check unbound when the check itself dirties the worktree", async () => {
    const { repoDir } = createTempGitRepo();

    const create = makeCtx(repoDir, "plain");
    await runCheckpointCommand(create.context, [
      "--base",
      "main",
      "--check",
      "echo artifact > generated.tmp",
      "--out",
      "-",
    ]);

    const parsed = JSON.parse(create.out.join("\n")) as ScoutCheckpoint;
    expect(parsed.subject.dirty).toBe(true);
    expect(parsed.checks[0]?.exitCode).toBe(0);
    expect(parsed.checks[0]?.revision).toBeNull();
    expect(parsed.missing).toEqual(["worktree_dirty", "check_unbound"]);
  });

  test("verifies committed asset via gitBlob fallback even after worktree file changes", async () => {
    const { repoDir } = createTempGitRepo();
    const outFile = join(repoDir, "..", "blob-checkpoint.json");

    const create = makeCtx(repoDir, "plain");
    await runCheckpointCommand(create.context, [
      "--base",
      "main",
      "--check",
      "true",
      "--attach",
      "docs/shot.png",
      "--out",
      outFile,
    ]);

    // Later edit the file in the working tree
    writeFileSync(join(repoDir, "docs", "shot.png"), Buffer.from([9, 9, 9, 9]));

    const verify = makeCtx(repoDir, "json");
    await runCheckpointCommand(verify.context, ["verify", outFile, "--strict"]);
    const report = JSON.parse(verify.out.join("\n")) as CheckpointVerifyReport;
    expect(report.ok).toBe(true);
    expect(report.assets[0]?.status).toBe("matched_git_blob");
  });

  test("rejects forbidden secret paths, .openscout paths, and escaping symlinks", async () => {
    const { repoDir } = createTempGitRepo();
    const outsideFile = join(repoDir, "..", "outside.txt");
    writeFileSync(outsideFile, "outside\n", "utf8");
    writeFileSync(join(repoDir, ".env.local"), "SECRET=1\n", "utf8");
    mkdirSync(join(repoDir, ".openscout"), { recursive: true });
    writeFileSync(join(repoDir, ".openscout", "state.json"), "{}\n", "utf8");
    symlinkSync(outsideFile, join(repoDir, "docs", "escape.txt"));

    for (const badPath of [".env.local", ".openscout/state.json", "docs/escape.txt", outsideFile]) {
      const ctx = makeCtx(repoDir, "plain");
      await expect(runCheckpointCommand(ctx.context, ["--attach", badPath])).rejects.toThrow();
    }
  });
});

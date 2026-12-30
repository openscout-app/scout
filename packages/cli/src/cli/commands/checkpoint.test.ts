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

  test("publishes Show assets or fenced check results over the selected socket", async () => {
    const { repoDir, currentHead } = createTempGitRepo();
    const sockPath = join(repoDir, "..", "broker.sock");
    const savedBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
    const savedBrokerPort = process.env.OPENSCOUT_BROKER_PORT;
    const savedFetch = globalThis.fetch;
    const savedSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH;

    let capturedPath: string | undefined;
    let capturedBody: Record<string, unknown> | undefined;
    const lookups: Record<string, string>[] = [];
    const server = Bun.serve({
      unix: sockPath,
      async fetch(request) {
        capturedPath = new URL(request.url).pathname;
        if (capturedPath === "/v1/work/session-actor") {
          lookups.push(Object.fromEntries(new URL(request.url).searchParams));
          return Response.json({ actorId: "agent-test" });
        }
        capturedBody = (await request.json()) as Record<string, unknown>;
        if (capturedPath === "/v1/work/checkpoint") {
          if (capturedBody.leaseGeneration !== 2) {
            return Response.json({ code: "work_claim_stale_generation", workId: "work-1", error: "Old lease.", hint: "Refresh." }, { status: 409 });
          }
          return Response.json({ workId: "work-1", checkpoint: { id: "chk-1" } });
        }
        return Response.json(
          {
            show: { id: "cp-show-1", title: "Ready checkpoint" },
            shows: [{ id: "cp-show-1" }, { id: "cp-show-2" }],
            url: "http://127.0.0.1:43120/show/cp-show-1",
          },
          { status: 201 },
        );
      },
    });

    try {
      // Never fall back to an installed runtime if a local config selects a different port.
      process.env.OPENSCOUT_BROKER_PORT = "1";
      process.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:1";
      process.env.OPENSCOUT_BROKER_SOCKET_PATH = sockPath;
      globalThis.fetch = (() => { throw new Error("checkpoint must use its fixture socket"); }) as unknown as typeof fetch;

      const out: string[] = [];
      const context = createScoutCommandContext({
        cwd: repoDir,
        env: {
          PATH: process.env.PATH,
          OPENSCOUT_AGENT: "agent-test",
          CODEX_THREAD_ID: "session-test",
        },
        stdout: (line) => out.push(line),
        stderr: () => {},
        outputMode: "plain",
        isTty: false,
      });

      await runCheckpointCommand(context, [
        "--base",
        "main",
        "--check",
        "test -f packages/sub/index.ts",
        "--attach",
        "docs/shot.png",
        "--note",
        "All checks green.",
        "--show",
        "--title",
        "Ready checkpoint",
        "--audience",
        "review",
      ]);

      expect(capturedPath).toBe("/v1/shows");
      expect(capturedBody?.title).toBe("Ready checkpoint");
      expect(capturedBody?.caption).toBe("All checks green.");
      expect(capturedBody?.audience).toBe("review");
      expect(Array.isArray(capturedBody?.paths)).toBe(true);
      expect((capturedBody?.paths as string[])[0]?.endsWith("/docs/shot.png")).toBe(true);
      const cp = capturedBody?.checkpoint as ScoutCheckpoint;
      expect(cp.schema).toBe(CHECKPOINT_SCHEMA);
      expect(cp.subject.head).toBe(currentHead);
      expect(out.join("\n")).toContain("http://127.0.0.1:43120/show/cp-show-1");
      expect(out.join("\n")).toContain("(2 exhibits)");

      const flags = ["--work-id", "work-1", "--expected-head", "none", "--check", "test -f missing"];
      await expect(runCheckpointCommand(context, flags)).rejects.toThrow("--lease-generation");
      await expect(runCheckpointCommand(context, [...flags, "--lease-generation", "1"])).rejects.toThrow("Old lease");
      expect(lookups).toEqual([]); // A pinned sender never needs a lookup.
      const subdirectory = {
        ...context, cwd: join(repoDir, "packages", "sub"),
        env: { PATH: process.env.PATH, CODEX_THREAD_ID: "session-test" },
      };
      await runCheckpointCommand(subdirectory, [...flags, "--lease-generation", "2"]);
      expect(lookups).toEqual([{ harness: "codex", sessionId: "session-test", workId: "work-1", leaseGeneration: "2" }]);
      expect(capturedPath).toBe("/v1/work/checkpoint");
      expect(capturedBody).toMatchObject({
        actorId: "agent-test", sessionAddress: "session-test", workId: "work-1", leaseGeneration: 2,
        expectedHeadCommit: null, headCommit: currentHead, status: "progress", requestId: expect.stringMatching(/^verify-/),
        verification: { subject: { head: currentHead }, checks: [{ revision: currentHead, exitCode: 1 }] },
      });
      expect(out.join("\n")).toContain("work-1 · chk-1");

      // Rejects --title/--audience without --show and --show with --out -
      await expect(runCheckpointCommand(context, ["--title", "Oops"])).rejects.toThrow("--title requires --show");
      await expect(runCheckpointCommand(context, ["--audience", "pair"])).rejects.toThrow("--audience requires --show");
      await expect(runCheckpointCommand(context, ["--show", "--out", "-"])).rejects.toThrow(
        "--show cannot be combined with --out -",
      );
    } finally {
      server.stop(true);
      globalThis.fetch = savedFetch;
      if (savedBrokerPort === undefined) delete process.env.OPENSCOUT_BROKER_PORT;
      else process.env.OPENSCOUT_BROKER_PORT = savedBrokerPort;
      if (savedBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
      else process.env.OPENSCOUT_BROKER_URL = savedBrokerUrl;
      if (savedSocketPath === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
      else process.env.OPENSCOUT_BROKER_SOCKET_PATH = savedSocketPath;
    }
  });
});

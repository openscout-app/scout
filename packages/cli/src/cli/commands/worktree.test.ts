import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WorktreeInventory, WorktreeRetireReport, WorktreeRetireRequest } from "@openscout/protocol";
import { execSystemFile } from "@openscout/runtime/setup";
import { createScoutCommandContext } from "../context.ts";
import { scoutCommandHelp } from "../command-help.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import { loadScoutCommandHandler } from "./index.ts";
import { parseWorktreeCommandOptions, renderWorktreeCommandHelp } from "./worktree.ts";

test("parses worktree options and rejects invalid invocations", () => {
  expect(parseWorktreeCommandOptions(["list"], "/work")).toEqual({
    command: "list", projectRoot: "/work", dryRun: false, json: false,
  });
  expect(parseWorktreeCommandOptions(["gc", "--project", "repo", "--base=topic", "--dry-run", "--json"], "/work"))
    .toEqual({ command: "gc", projectRoot: "/work/repo", baseRef: "topic", dryRun: true, json: true });
  expect(parseWorktreeCommandOptions(["--help"], "/work")).toBeNull();
  expect(parseWorktreeCommandOptions(["list", "--base", "help"], "/work")).toMatchObject({ baseRef: "help" });
  expect(parseWorktreeCommandOptions(["list", "--all", "--json"], "/work")).toMatchObject({ all: true, projectRoot: "/work", json: true });
  expect(() => parseWorktreeCommandOptions(["gc", "--all"], "/work")).toThrow("only to scout worktree list");
  expect(() => parseWorktreeCommandOptions(["list", "--all", "--base", "main"], "/work")).toThrow("--base does not go with --all");
  expect(() => parseWorktreeCommandOptions(["list", "--dry-run"], "/work")).toThrow("only to scout worktree gc");
  expect(() => parseWorktreeCommandOptions(["gc", "--base", "--json"], "/work")).toThrow("--base requires");
  expect(() => parseWorktreeCommandOptions(["gc", "--force"], "/work")).toThrow("Unknown worktree option");
  expect(() => parseWorktreeCommandOptions(["gc", "--project="], "/work")).toThrow("--project requires");
  expect(() => parseWorktreeCommandOptions(["prune"], "/work")).toThrow("Use scout worktree list or scout worktree gc");
});

test("registers worktree help and never requests a broker restart", () => {
  const help = scoutCommandHelp(["worktree"], "test");
  expect(help).toMatchObject({ provider: "builtin", subcommands: { list: {}, gc: {} } });
  expect(scoutCommandHelp(["worktree", "gc"], "test")).toMatchObject({
    flags: expect.arrayContaining([{ name: "--dry-run", takesValue: false }, { name: "--base", takesValue: true }]),
  });
  expect(renderWorktreeCommandHelp()).toContain("git branch -d");
  expect(shouldEnsureBrokerUptodateForCommand("worktree", ["gc"])).toBe(false);
});

test("lists every worktree and retires exact folders through the runtime", async () => {
  const git = {
    dirty: false, untracked: 0, ahead: 2, behind: 1, baseRef: "origin/main", mergedIntoBase: true,
    mergeKind: "squash" as const, ignoredFiles: [".env", "node_modules/"], ignoredFileCount: 2,
  };
  const entry = { canonicalRepoRoot: "/srv/app", repoName: "app", head: "a".repeat(40), origin: "linked" as const, activeSessions: [] };
  const inventory: WorktreeInventory = {
    generatedAt: 0, totalCount: 2, activeCount: 0, reclaimableCount: 1, totalPrivateBytes: 3 * 1024 ** 2,
    reclaimablePrivateBytes: 3 * 1024 ** 2, sizesReady: false, warnings: [],
    worktrees: [
      { ...entry, path: "/srv/done", branch: "done", git, size: { privateBytes: 3 * 1024 ** 2, approxDuBytes: 9 * 1024 ** 2, scanning: false }, reclaim: { reclaimable: true, reason: "squash-merged into origin/main" } },
      { ...entry, path: "/srv/new", branch: "new", git: null, size: { privateBytes: null, approxDuBytes: null, scanning: true }, reclaim: null },
    ],
  };
  const calls: Array<{ path: string; query: string; body: unknown }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() as WorktreeRetireRequest : null;
      calls.push({ path: url.pathname, query: url.search, body });
      if (url.pathname === "/v1/worktrees") return Response.json(inventory);
      if (url.pathname !== "/v1/worktrees/retire" || !body) return new Response(null, { status: 404 });
      return Response.json({
        dryRun: body.dryRun ?? false, startedAt: 0, finishedAt: 0, retired: 1, kept: 0, privateBytes: 3 * 1024 ** 2,
        worktrees: [{
          ...entry, path: body.paths[0]!, branch: "done", git, action: "would_retire", reason: "squash-merged into origin/main",
          blockers: [], ignoredFiles: git.ignoredFiles, ignoredFileCount: 2, privateBytes: 3 * 1024 ** 2, branchDeleted: false,
        }],
      } satisfies WorktreeRetireReport);
    },
  });
  try {
    const stdout: string[] = [];
    const context = createScoutCommandContext({
      cwd: "/srv/app", env: { OPENSCOUT_BROKER_URL: server.url.href }, stdout: line => stdout.push(line), stderr: () => undefined,
    });
    const run = await loadScoutCommandHandler("worktree");
    await run(context, ["list", "--all", "--json"]);
    expect(JSON.parse(stdout.pop()!)).toEqual(inventory);
    await run(context, ["list", "--all"]);
    const listed = stdout.pop()!;
    expect(listed).toContain("2 linked worktrees: 0 in use, 1 reclaimable (frees at least 3 MB).");
    expect(listed).toContain("/srv/new  [new]  measuring");
    expect(listed).toContain("still checking in the background");

    await run(context, ["retire", "../done", "--dry-run"]);
    const preview = stdout.pop()!;
    expect(preview).toContain("Dry run: would remove 1 of 1 worktree, at least 3 MB. Nothing was changed.");
    expect(preview).toContain("ignored files it would delete: .env, node_modules/");
    expect(calls).toEqual([
      { path: "/v1/worktrees", query: "?project=%2Fsrv%2Fapp", body: null },
      { path: "/v1/worktrees", query: "?project=%2Fsrv%2Fapp", body: null },
      { path: "/v1/worktrees/retire", query: "", body: { paths: ["/srv/done"], dryRun: true } },
    ]);
  } finally {
    await server.stop(true);
  }
});

test("reports local live sessions in JSON and previews offline without mutating worktrees", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "scout-cli-worktree-")));
  const workspaceDir = join(root, ".scout-worktrees");
  const active = join(workspaceDir, "live");
  const candidate = join(workspaceDir, "candidate");
  const requests = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.add(path);
      if (path === "/v1/spine/head") return Response.json({ nodeId: "local-test-node", seq: 1, storeEpoch: "test:1" });
      if (path === "/v1/spine/flight") return Response.json({ items: [], hasMore: false });
      if (path === "/v1/spine/endpoint") return Response.json({ hasMore: false, items: [
        { id: "live", agentId: "a", nodeId: "local-test-node", state: "working", cwd: join(active, "src") },
        { id: "stopped", agentId: "b", nodeId: "local-test-node", state: "stopped", cwd: candidate },
        { id: "remote", agentId: "c", nodeId: "remote-test-node", state: "working", cwd: candidate },
      ] });
      return new Response(null, { status: 404 });
    },
  });
  try {
    const git = async (...args: string[]) => (await execSystemFile("git", args, { cwd: root, timeoutMs: 10_000 })).stdout;
    await git("init", "-q", "-b", "main");
    await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Initial", "--allow-empty");
    await mkdir(workspaceDir);
    await git("worktree", "add", "-q", "-b", "scout/live", active);
    await git("worktree", "add", "-q", "-b", "scout/candidate", candidate);
    await mkdir(join(active, "src"));

    const stdout: string[] = [];
    const stderr: string[] = [];
    const brokerUrl = server.url.href;
    const context = createScoutCommandContext({
      cwd: root, env: { OPENSCOUT_BROKER_URL: brokerUrl },
      stdout: line => stdout.push(line), stderr: line => stderr.push(line),
    });
    const run = await loadScoutCommandHandler("worktree");
    await run(context, ["gc", "--dry-run", "--json"]);
    const report = JSON.parse(stdout.pop()!);
    expect(report).toMatchObject({ dryRun: true, projectRoot: root });
    expect(report.worktrees).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: active, action: "skipped", skipReason: "active" }),
      expect.objectContaining({ path: candidate, action: "would_remove" }),
    ]));
    expect(new Set(requests)).toEqual(new Set(["/v1/spine/head", "/v1/spine/endpoint", "/v1/spine/flight"]));
    expect(stderr).toEqual([]);

    await server.stop(true);
    await run({ ...context, cwd: active }, ["gc", "--project", root, "--dry-run"]);
    expect(stdout.pop()).toContain(`would remove: ${candidate}`);
    expect(stderr[0]).toContain("could not check active sessions");
    const registrations = await git("worktree", "list", "--porcelain");
    expect(registrations).toContain(active);
    expect(registrations).toContain(candidate);
  } finally {
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

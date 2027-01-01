import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AgentEndpoint, WorktreeInventory, WorktreeInventoryEntry, WorktreeRetireReport } from "@openscout/protocol";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { WorktreeRetirementService } from "./agent-workspace-retirement.js";
import { handleWorktreeRetirementRoute } from "./broker-worktree-retirement-http.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { createRuntimeRegistrySnapshot } from "./registry.js";
import { execSystemFile } from "./system-probes/exec.js";
import { WorktreeInventoryService, type WorktreeInventoryOptions } from "./worktree-inventory.js";
import { decodeLsofPath, type FolderProcess } from "./worktree-processes.js";
import { measureWorktree } from "./worktree-size.js";

const NODE = "node-1";
const temp = realpathSync(mkdtempSync(join(tmpdir(), "scout-inventory-")));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const identity = { GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return (await execSystemFile("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env: { ...env, ...identity }, timeoutMs: 20_000 })).stdout.trim();
}

async function makeRepo(name: string): Promise<string> {
  const root = join(temp, name, "app");
  mkdirSync(root, { recursive: true });
  await git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, ".gitignore"), ".env\nnode_modules/\n.scout-worktrees/\n");
  writeFileSync(join(root, "shared.txt"), "one\ntwo\nthree\n");
  await git(root, "add", ".");
  await git(root, "commit", "-qm", "init");
  return root;
}

async function commit(cwd: string, file: string, body = `${file}\n`): Promise<void> {
  writeFileSync(join(cwd, file), body);
  await git(cwd, "add", file);
  await git(cwd, "commit", "-qm", `change ${file}`);
}

/** A linked worktree next to the repository, on a new branch of the same name. */
async function linked(root: string, name: string, path = join(root, "..", name)): Promise<string> {
  await git(root, "worktree", "add", "-q", "-b", name, path, "main");
  return realpathSync(path);
}

/** A linked worktree whose work reached main through a merge commit. */
async function merged(root: string, name: string, path?: string): Promise<string> {
  const worktree = await linked(root, name, path);
  await commit(worktree, `${name.replaceAll("/", "-")}.txt`);
  await git(root, "merge", "-q", "--no-ff", "-m", `merge ${name}`, name);
  return worktree;
}

function endpoint(cwd: string, overrides: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id: "endpoint.a", agentId: "session-a", nodeId: NODE, transport: "tmux", harness: "claude", state: "offline",
    sessionId: "session-a", cwd, metadata: { source: "scout-cardless-session", cardless: true, startedAt: 1 }, ...overrides,
  };
}

function makeService(root: string, overrides: Partial<WorktreeInventoryOptions> & { endpoints?: AgentEndpoint[] } = {}): WorktreeInventoryService {
  const { endpoints = [], ...options } = overrides;
  const snapshot = createRuntimeRegistrySnapshot({ endpoints: Object.fromEntries(endpoints.map((entry) => [entry.id, entry])) });
  return new WorktreeInventoryService({
    nodeId: NODE,
    snapshot: () => snapshot,
    isEndpointAlive: () => false,
    releaseEndpoints: async () => undefined,
    knownPaths: () => [root],
    readProcesses: async () => [],
    measure: async () => ({ privateBytes: 1_000, approxDuBytes: 5_000 }),
    ...options,
  });
}

/** Poll the way a client does, until every background scan has reported. */
async function settled(service: WorktreeInventoryService): Promise<WorktreeInventory> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const inventory = await service.list();
    if (inventory.sizesReady && inventory.worktrees.every((entry) => entry.reclaim !== null)) return inventory;
    await Bun.sleep(25);
  }
  throw new Error("background scans did not finish");
}

const byBranch = (inventory: WorktreeInventory): Record<string, WorktreeInventoryEntry> =>
  Object.fromEntries(inventory.worktrees.map((entry) => [entry.branch ?? "detached", entry]));

describe("listing", () => {
  test("returns every linked worktree before any size is known, then fills sizes in", async () => {
    const root = await makeRepo("many");
    const names = Array.from({ length: 44 }, (_, index) => `topic-${index}`);
    for (const name of names) await linked(root, name);
    await linked(root, "scout/quill", join(root, ".scout-worktrees", "quill"));
    await linked(root, "renamed", join(root, ".scout-worktrees", "other"));

    let finishScans!: () => void;
    const held = new Promise<void>((resolve) => { finishScans = resolve; });
    const measured: string[] = [];
    const service = makeService(root, {
      // The repository is found from a folder inside one of its worktrees.
      knownPaths: () => [],
      endpoints: [endpoint(join(root, "..", "topic-7"))],
      measure: async (path) => {
        measured.push(path);
        await held;
        return { privateBytes: 1_000, approxDuBytes: 5_000 };
      },
    });

    const first = await service.list();
    expect(first).toMatchObject({ totalCount: 46, totalPrivateBytes: 0, sizesReady: false, warnings: [] });
    expect(first.worktrees.map((entry) => entry.branch).sort()).toEqual([...names, "renamed", "scout/quill"].sort());
    expect(first.worktrees.every((entry) => entry.size?.scanning && entry.size.privateBytes === null)).toBe(true);
    expect(first.worktrees[0]).toMatchObject({ canonicalRepoRoot: root, repoName: "app" });
    expect(first.worktrees.filter((entry) => entry.origin === "scout").map((entry) => entry.branch)).toEqual(["scout/quill"]);
    expect(measured).toHaveLength(2);

    finishScans();
    const done = await settled(service);
    expect(done).toMatchObject({ totalCount: 46, totalPrivateBytes: 46_000, sizesReady: true, reclaimableCount: 0 });
    expect(done.worktrees[0]?.size).toEqual({ privateBytes: 1_000, approxDuBytes: 5_000, scanning: false });
    expect(measured).toHaveLength(46);
  }, 60_000);

  test("lists a worktree that cannot be measured, and a repository that cannot be read", async () => {
    const root = await makeRepo("unmeasured");
    await linked(root, "topic");
    const broken = join(temp, "unmeasured", "broken");
    mkdirSync(join(broken, ".git"), { recursive: true });
    const inventory = await settled(makeService(root, { knownPaths: () => [root, broken], measure: async () => { throw new Error("no"); } }));
    expect(inventory.worktrees).toMatchObject([{ branch: "topic", size: null }]);
    expect(inventory.sizesReady).toBe(true);
    expect(inventory.warnings).toEqual([expect.stringContaining(broken)]);
  });
});

describe("cleanup verdict", () => {
  let root: string;
  let entries: Record<string, WorktreeInventoryEntry>;
  let inventory: WorktreeInventory;
  let objectsBefore: string;
  let objectsAfter: string;

  beforeAll(async () => {
    root = await makeRepo("verdicts");
    const squashed = await linked(root, "squashed");
    await commit(squashed, "squashed-a.txt");
    await commit(squashed, "squashed-b.txt");
    writeFileSync(join(squashed, ".env"), "TOKEN=x\n");
    mkdirSync(join(squashed, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(squashed, "node_modules", "pkg", "index.js"), "");
    await git(root, "merge", "-q", "--squash", "squashed");
    await git(root, "commit", "-qm", "squashed (#1)");

    // Main rewrites the same lines after the squash, so only the patch matches.
    const overwritten = await linked(root, "overwritten");
    await commit(overwritten, "shared.txt", "ONE\ntwo\nthree\n");
    await commit(overwritten, "shared.txt", "ONE\nTWO\nthree\n");
    await git(root, "merge", "-q", "--squash", "overwritten");
    await git(root, "commit", "-qm", "overwritten (#2)");
    await commit(root, "shared.txt", "1\n2\nthree\n");

    // The same for a rebase merge, which copies each commit.
    const rebased = await linked(root, "rebased");
    await commit(rebased, "shared.txt", "1\n2\n3\n");
    await commit(rebased, "shared.txt", "1\n2\n3\n4\n");
    await commit(root, "elsewhere.txt");
    await git(root, "cherry-pick", "rebased~1", "rebased");
    await commit(root, "shared.txt", "one again\n");

    const partly = await linked(root, "partly-merged");
    await commit(partly, "partly-a.txt");
    await git(root, "merge", "-q", "--squash", "partly-merged");
    await git(root, "commit", "-qm", "partly (#3)");
    await commit(partly, "partly-b.txt");

    const noChange = await linked(root, "no-net-change");
    await git(noChange, "commit", "-q", "--allow-empty", "-m", "nothing");

    await merged(root, "merged");
    await linked(root, "fresh-behind");
    await commit(root, "later.txt");

    const fastForward = await linked(root, "fast-forward");
    await commit(fastForward, "fast-forward.txt");
    await git(root, "merge", "-q", "--ff-only", "fast-forward");
    await linked(root, "fresh");

    writeFileSync(join(await merged(root, "edited"), "edited.txt"), "changed\n");
    writeFileSync(join(await merged(root, "untracked"), "new.txt"), "new\n");
    await git(await merged(root, "hidden"), "update-index", "--assume-unchanged", "hidden.txt");
    await git(root, "worktree", "lock", await merged(root, "locked"));
    await git(root, "worktree", "add", "-q", "--detach", join(root, "..", "detached"), "main");
    // The default branch, checked out in a linked worktree with its own commit.
    await git(root, "switch", "-q", "--detach");
    await git(root, "worktree", "add", "-q", join(root, "..", "main-checkout"), "main");
    await commit(join(root, "..", "main-checkout"), "on-main.txt");

    objectsBefore = await git(root, "count-objects");
    inventory = await settled(makeService(root));
    objectsAfter = await git(root, "count-objects");
    entries = byBranch(inventory);
  }, 60_000);

  test.each(["squashed", "overwritten", "rebased"])("%s: finds work that reached main as other commits", (branch) => {
    expect(entries[branch]).toMatchObject({
      git: { dirty: false, mergedIntoBase: true, mergeKind: "squash", ahead: 2 },
      reclaim: { reclaimable: true, reason: expect.stringContaining("squash-merged into main") },
    });
  });

  test.each(["merged", "fast-forward"])("%s: finds commits that are part of main", (branch) => {
    expect(entries[branch]).toMatchObject({
      git: { mergedIntoBase: true, mergeKind: "ancestry", ahead: 0, baseRef: "main" },
      reclaim: { reclaimable: true },
    });
  });

  test.each(["fresh", "fresh-behind", "detached"])("%s: does not call a checkout without commits merged", (branch) => {
    expect(entries[branch]).toMatchObject({
      git: { ahead: 0, mergedIntoBase: false, mergeKind: "none" },
      reclaim: { reclaimable: false, reason: "no commits of its own yet" },
    });
  });

  test.each([
    ["partly-merged", "2 commits not in main"],
    ["no-net-change", "1 commit not in main"],
    ["edited", "1 uncommitted change"],
    ["untracked", "1 untracked file"],
    ["hidden", "paths marked assume-unchanged or skip-worktree can hide edits"],
    ["locked", "locked with git worktree lock"],
    ["main", "the default branch main is checked out here"],
  ])("%s: keeps it and says why", (branch, reason) => {
    expect(entries[branch]?.reclaim).toEqual({ reclaimable: false, reason });
  });

  test("names the ignored files removal would delete, secrets first", () => {
    expect(entries.squashed?.git).toMatchObject({ ignoredFiles: [".env", "node_modules/"], ignoredFileCount: 2 });
    expect(entries.squashed?.reclaim?.reason).toContain("removal also deletes .env, 1 other ignored path");
  });

  test("adds up the reclaimable sizes and writes nothing to the repository", () => {
    expect(inventory).toMatchObject({ reclaimableCount: 5, reclaimablePrivateBytes: 5_000, activeCount: 0 });
    expect(objectsAfter).toBe(objectsBefore);
  });
});

describe("retiring", () => {
  test("previews, then removes only the named worktree and keeps its branch", async () => {
    const root = await makeRepo("explicit");
    const done = await merged(root, "done");
    const other = await merged(root, "other");
    writeFileSync(join(done, ".env"), "TOKEN=x\n");
    const service = makeService(root);
    await settled(service);

    const preview = await service.retire({ paths: [done], dryRun: true });
    expect(preview).toMatchObject({
      dryRun: true, retired: 1, kept: 0, privateBytes: 1_000,
      worktrees: [{ path: done, origin: "linked", action: "would_retire", blockers: [], ignoredFiles: [".env"], ignoredFileCount: 1 }],
    });
    expect(existsSync(join(done, ".env"))).toBe(true);

    const report = await service.retire({ paths: [done] });
    expect(report).toMatchObject({ retired: 1, worktrees: [{ action: "retired", branchDeleted: false, ignoredFiles: [".env"] }] });
    expect(existsSync(done)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(await git(root, "branch", "--list", "done")).toContain("done");
    expect((await service.list()).worktrees.map((entry) => entry.path)).toEqual([other]);
  });

  test("checks again at removal time instead of trusting the list or a preview", async () => {
    const root = await makeRepo("recheck");
    const worktree = await merged(root, "done");
    const moved = await merged(root, "moved");
    const service = makeService(root);
    expect((await settled(service)).reclaimableCount).toBe(2);
    expect((await service.retire({ paths: [worktree, moved], dryRun: true })).retired).toBe(2);

    writeFileSync(join(worktree, "late.txt"), "late\n");
    await commit(moved, "more.txt");
    const report = await service.retire({ paths: [worktree, moved] });
    expect(report.worktrees.map((entry) => [entry.action, entry.reason])).toEqual([
      ["kept", "1 untracked file"],
      ["kept", "1 commit not in main"],
    ]);
    expect(existsSync(join(worktree, "late.txt"))).toBe(true);
  });

  test("a live session or a process that starts after the preview keeps the worktree", async () => {
    const root = await makeRepo("live");
    const worktree = await merged(root, "done");
    mkdirSync(join(worktree, "node_modules"));
    let alive = false;
    let running: FolderProcess[] = [];
    const service = makeService(root, {
      endpoints: [endpoint(worktree, { state: "working" })],
      isEndpointAlive: () => alive,
      readProcesses: async () => running,
    });
    expect((await service.retire({ paths: [worktree], dryRun: true })).retired).toBe(1);

    alive = true;
    expect((await service.retire({ paths: [worktree] })).worktrees[0]).toMatchObject({
      action: "kept", blockers: ["live claude session session-a"],
      activeSessions: [{ kind: "session", id: "session-a", harness: "claude", state: "working" }],
    });

    alive = false;
    running = [
      { pid: 10, ppid: 1, command: "zsh", cwd: join(worktree, "node_modules"), terminal: true },
      { pid: 11, ppid: 10, command: "node", cwd: worktree, terminal: true },
      { pid: 12, ppid: 1, command: "node", cwd: `${worktree}-sibling`, terminal: false },
    ];
    expect((await service.retire({ paths: [worktree] })).worktrees[0]).toMatchObject({
      action: "kept", blockers: ["zsh (pid 10) is running here in a terminal"],
      activeSessions: [{ kind: "terminal", pid: 10 }],
    });
    expect((await service.list()).activeCount).toBe(1);
    expect(existsSync(worktree)).toBe(true);
  });

  test("sees a real process in the worktree, and keeps everything when processes cannot be read", async () => {
    const root = await makeRepo("process");
    const worktree = await merged(root, "done", join(root, "..", "dépôt \\ done"));
    const stop = join(root, "..", "stop");
    const shell = execSystemFile("sh", ["-c", 'until [ -e "$0" ]; do sleep 0.1; done', stop], { cwd: worktree, timeoutMs: 20_000 });
    try {
      const report = await makeService(root, { readProcesses: undefined }).retire({ paths: [worktree] });
      expect(report.worktrees[0]).toMatchObject({ action: "kept", activeSessions: [{ pid: expect.any(Number), label: "sh" }] });
    } finally {
      writeFileSync(stop, "");
      await shell;
    }
    const blind = makeService(root, { readProcesses: async () => { throw new Error("lsof is missing"); } });
    expect((await blind.retire({ paths: [worktree] })).worktrees[0]).toMatchObject({
      action: "kept", reason: "could not check for running processes: lsof is missing",
    });
    expect(existsSync(worktree)).toBe(true);
  });

  test("refuses paths that are not exactly a linked worktree, and one that holds another checkout", async () => {
    const root = await makeRepo("exact");
    const outer = await merged(root, "outer");
    const inner = await linked(root, "inner", join(outer, "node_modules", "inner"));
    const service = makeService(root);
    const report = await service.retire({ paths: [root, join(outer, "node_modules"), join(temp, "missing"), outer] });
    expect(report.worktrees.map((entry) => entry.reason)).toEqual([
      "not the folder of a linked Git worktree",
      "not the folder of a linked Git worktree",
      "no folder at this path",
      `contains 1 other checkout, such as ${inner}`,
    ]);
    expect(report).toMatchObject({ retired: 0, kept: 4 });
    expect(existsSync(inner)).toBe(true);
  });

  test("stops a dead session's endpoint first, and deletes a merged branch Scout made", async () => {
    const root = await makeRepo("scout-made");
    const worktree = await merged(root, "scout/quill", join(root, ".scout-worktrees", "quill"));
    const released: string[] = [];
    let fail = true;
    const service = makeService(root, {
      endpoints: [endpoint(worktree)],
      releaseEndpoints: async (endpoints) => {
        if (fail) throw new Error("store is read only");
        expect(existsSync(worktree)).toBe(true);
        released.push(...endpoints.map((entry) => entry.id));
      },
    });
    expect((await service.retire({ paths: [worktree] })).worktrees[0]).toMatchObject({
      action: "kept", reason: "could not stop the session endpoint first: store is read only",
    });
    fail = false;
    expect((await service.retire({ paths: [worktree] })).worktrees[0]).toMatchObject({ origin: "scout", action: "retired", branchDeleted: true });
    expect(released).toEqual(["endpoint.a"]);
    expect(existsSync(worktree)).toBe(false);
    expect(await git(root, "branch", "--list", "scout/*")).toBe("");
  });

  test("the hourly sweep never touches a linked worktree the inventory calls reclaimable", async () => {
    const root = await makeRepo("sweep");
    const mine = await merged(root, "done");
    const disguised = await merged(root, "renamed", join(root, ".scout-worktrees", "other"));
    const agent = await merged(root, "scout/quill", join(root, ".scout-worktrees", "quill"));
    expect((await settled(makeService(root))).reclaimableCount).toBe(3);

    const snapshot = createRuntimeRegistrySnapshot({});
    const sweep = new WorktreeRetirementService({
      nodeId: NODE, snapshot: () => snapshot, isEndpointAlive: () => false, releaseEndpoints: async () => undefined,
      settings: () => ({ enabled: true, idleHours: -1 }),
    });
    const report = await sweep.sweep({ trigger: "periodic", projectRoots: [root] });
    expect(report.worktrees.filter((entry) => entry.action === "retired").map((entry) => entry.path)).toEqual([agent]);
    expect(existsSync(mine)).toBe(true);
    expect(existsSync(disguised)).toBe(true);
  });
});

describe("HTTP", () => {
  const call = async (inventory: WorktreeInventoryService, method: string, path: string, body?: unknown, request: Record<string, unknown> = {}) => {
    let status = 0;
    let text = "";
    const response = {
      writeHead: (code: number) => { status = code; },
      end: (chunk?: unknown) => { text += String(chunk ?? ""); },
      setHeader: () => undefined, write: () => true, on: () => undefined,
    } as unknown as RuntimeHttpResponseLike;
    const incoming = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method, url: path, headers: { "content-type": "application/json", ...request.headers as object },
      transportContext: request.transportContext ?? { transport: "unix-socket", operator: true },
    }) as unknown as RuntimeHttpRequestLike;
    const handled = await handleWorktreeRetirementRoute(incoming, response, new URL(path, "http://localhost"), { inventory });
    return { handled, status, body: text ? JSON.parse(text) as unknown : null };
  };

  test("serves local callers and refuses remote ones, browsers and inexact paths", async () => {
    const root = await makeRepo("http");
    const worktree = await merged(root, "done");
    const inventory = makeService(root, { knownPaths: () => [] });

    const listed = await call(inventory, "GET", `/v1/worktrees?project=${encodeURIComponent(root)}`);
    expect(listed.status).toBe(200);
    expect((listed.body as WorktreeInventory).worktrees.map((entry) => entry.path)).toEqual([worktree]);

    const preview = await call(inventory, "POST", "/v1/worktrees/retire", { paths: [worktree], dryRun: true });
    expect(preview.status).toBe(200);
    expect((preview.body as WorktreeRetireReport).worktrees[0]?.action).toBe("would_retire");

    for (const body of [{}, { paths: [] }, { paths: ["done"] }, { paths: [worktree], force: true }]) {
      expect((await call(inventory, "POST", "/v1/worktrees/retire", body)).status).toBe(400);
    }
    const remote = { transportContext: { transport: "remote" } };
    expect((await call(inventory, "GET", "/v1/worktrees", undefined, remote)).status).toBe(403);
    expect((await call(inventory, "POST", "/v1/worktrees/retire", { paths: [worktree] }, remote)).status).toBe(403);
    expect((await call(inventory, "POST", "/v1/worktrees/retire", { paths: [worktree] }, { headers: { origin: "https://example.com" } })).status).toBe(403);
    expect(existsSync(worktree)).toBe(true);
  });
});

test("measures with scoutd, and falls back to du when scoutd does not know the command", async () => {
  const folder = join(temp, "measured");
  mkdirSync(folder);
  writeFileSync(join(folder, "file"), "x".repeat(64 * 1024));
  const scoutd = (name: string, body: string): string => {
    const path = join(temp, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };
  const current = scoutd("scoutd-current", `[ "$*" = "tree-size ${folder} --exclude ${folder}/inner" ] && echo '{"privateBytes":10,"allocatedBytes":20}'`);
  expect(await measureWorktree(folder, [`${folder}/inner`], current)).toEqual({ privateBytes: 10, approxDuBytes: 20 });
  const older = scoutd("scoutd-older", "echo 'unknown command: tree-size' >&2; exit 1");
  const approximate = await measureWorktree(folder, [], older);
  expect(approximate?.privateBytes).toBeNull();
  expect(approximate?.approxDuBytes).toBeGreaterThanOrEqual(64 * 1024);
  expect(await measureWorktree(join(folder, "missing"), [], older)).toBeNull();
});

test("decodes the folder names lsof escapes", () => {
  expect(decodeLsofPath("/work/caf\\xc3\\xa9\\\\x41")).toBe("/work/café\\x41");
  expect(decodeLsofPath("/work/plain")).toBe("/work/plain");
});

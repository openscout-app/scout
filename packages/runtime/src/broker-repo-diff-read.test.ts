import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { createCoreRepoDiffRead, createRepoDiffReadHandler, parseRepoDiffRead, REPO_DIFF_READ_LIMITS } from "./broker-repo-diff-read.js";
import { createBrokerHttpRouter, type BrokerHttpRouterDeps } from "./broker-http-router.js";
import { meshRouteTierFor, grantSatisfiesRouteTier } from "./mesh-route-matrix.js";
import type { ScoutRepoDiffSnapshot, RepoDiffSnapshotOptions } from "./repo-diff/index.js";
const root = realpathSync(mkdtempSync(join(tmpdir(), "scout-repo-read-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const url = (query = "") => new URL(`http://local/v1/repo-diff/worktree?path=${encodeURIComponent(root)}${query}`);
const snapshot = { schema: "openscout.repo.diff/v1", worktreePath: root, layers: [], coverage: { files: 0 } } as unknown as ScoutRepoDiffSnapshot;

test("worktree read carries fixed budgets, exact filters and refs to the public diff producer", async () => {
  let received: RepoDiffSnapshotOptions | undefined;
  const read = createRepoDiffReadHandler(async options => { received = options; return snapshot; });
  const result = await read(url("&file=src/a.ts&file=src/a.ts&layers=staged&baseRef=main&tier=summary"));
  expect(result.status).toBe(200);
  expect(received).toMatchObject({ worktreePath: root, paths: ["src/a.ts"], layers: ["staged"], baseRef: "main", limits: { ...REPO_DIFF_READ_LIMITS, includeRawPatch: false, includeParsedHunks: false } });
  expect(result.body).toMatchObject({ layers: [], scope: { kind: "worktree", filteredPaths: ["src/a.ts"] } });
});

test("invalid queries never reach a backend", async () => {
  let calls = 0;
  const read = createRepoDiffReadHandler(async () => { calls++; return snapshot; });
  for (const query of ["&file=../secret", "&file=/tmp/secret", "&file=:(glob)**", "&file=*.ts", "&layers=branch,branch", "&layers=nope", "&tier=nope", "&baseRef=-o", "&path=/other", "&timeoutMs=999999", "&file=.", ...["&file=x".repeat(201)]]) {
    expect((await read(url(query))).status, query).toBe(400);
  }
  expect(calls).toBe(0);
  await expect(parseRepoDiffRead(new URL("http://local/?path=relative"))).rejects.toThrow();
});

test("missing worktree and unavailable backend remain distinct failures, never empty diffs", async () => {
  const read = createRepoDiffReadHandler(async () => { throw new Error("missing scoutd capability"); });
  expect(await read(url())).toEqual({ status: 503, body: { error: "repo_diff_unavailable" } });
  expect(await read(new URL(`http://local/?path=${root}/missing`))).toEqual({ status: 404, body: { error: "repo_diff_path_not_found" } });
  expect((await createRepoDiffReadHandler(async () => snapshot)(url())).status).toBe(200);
});

test("restricted principals receive indistinguishable 403 denials across out-of-policy paths and dangling symlinks while canonical aliases work", async () => {
  const allowedDir = join(root, "allowed");
  const allowedAlias = join(root, "allowed-alias");
  const secretDir = join(root, "secret");
  const secretFile = join(secretDir, "file.txt");
  const escapeLink = join(allowedDir, "escape");
  const danglingLink = join(allowedDir, "dangling");
  const loopA = join(allowedDir, "loop-a");
  const loopB = join(allowedDir, "loop-b");
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(secretFile, "classified");
  symlinkSync(allowedDir, allowedAlias);
  symlinkSync(secretDir, escapeLink);
  symlinkSync(join(secretDir, "nonexistent"), danglingLink);
  symlinkSync(loopB, loopA);
  symlinkSync(loopA, loopB);

  let backendCalls = 0;
  const read = createRepoDiffReadHandler(async (opts) => { backendCalls += 1; return { ...snapshot, worktreePath: opts.worktreePath }; });
  // Match production's exact canonical-path evaluator.
  const permits = (repo: string) => repo === allowedDir;

  // Noncanonical alias to the authorized repo (like macOS /var -> /private/var) succeeds.
  const aliasRes = await read(new URL(`http://local/?path=${encodeURIComponent(allowedAlias)}`), permits, { restricted: true });
  expect(aliasRes.status).toBe(200);
  expect(backendCalls).toBe(1);

  // Parent-directory file filter through a differently named alias is rejected before reaching the backend.
  const aliasTraversal = await read(
    new URL(`http://local/?path=${encodeURIComponent(allowedAlias)}&file=${encodeURIComponent("../allowed-alias/secret.txt")}`),
    permits,
    { restricted: true },
  );
  expect(aliasTraversal).toEqual({ status: 400, body: { error: "invalid_repo_diff_query" } });
  expect(backendCalls).toBe(1);

  for (const candidate of [
    secretDir,
    join(secretDir, "missing"),
    secretFile,
    escapeLink,
    danglingLink,
    loopA,
  ]) {
    expect(await read(new URL(`http://local/?path=${encodeURIComponent(candidate)}`), permits, { restricted: true })).toEqual({
      status: 403,
      body: { error: "principal_policy_denied" },
    });
  }
  expect(backendCalls).toBe(1);

  // Unrestricted local caller receives distinct filesystem diagnostics.
  expect(await read(new URL(`http://local/?path=${encodeURIComponent(join(allowedDir, "missing"))}`))).toEqual({
    status: 404,
    body: { error: "repo_diff_path_not_found" },
  });
  expect(await read(new URL(`http://local/?path=${encodeURIComponent(secretFile)}`))).toEqual({
    status: 400,
    body: { error: "invalid_repo_diff_query" },
  });
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const lockedDir = join(allowedDir, "locked");
    mkdirSync(lockedDir, { recursive: true });
    chmodSync(lockedDir, 0o000);
    try {
      expect(await read(new URL(`http://local/?path=${encodeURIComponent(join(lockedDir, "sub"))}`))).toEqual({
        status: 403,
        body: { error: "repo_diff_path_unreadable" },
      });
      // Restricted caller probing inside an unreadable path still gets indistinguishable 403 denial.
      expect(await read(new URL(`http://local/?path=${encodeURIComponent(join(lockedDir, "sub"))}`), permits)).toEqual({
        status: 403,
        body: { error: "principal_policy_denied" },
      });
    } finally {
      chmodSync(lockedDir, 0o700);
    }
  }
});

test("overload is bounded and releases its slot on failure", async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const read = createRepoDiffReadHandler(async () => { await pending; throw new Error("unavailable"); });
  const first = read(url()), second = read(url());
  expect(await read(url())).toMatchObject({ status: 503, body: { error: "repo_diff_busy" } });
  finish(); await Promise.all([first, second]);
  expect((await read(url())).body).toEqual({ error: "repo_diff_unavailable" });
});

class Response extends EventEmitter {
  status = 0; body = ""; writableEnded = false;
  writeHead(status: number) { this.status = status; }
  end(body = "") { this.body += body; this.writableEnded = true; }
}
test("router mounts a local-only read and never invokes web control", async () => {
  let calls = 0;
  const route = createBrokerHttpRouter({ brokerService: {} as never, host: "localhost", port: 1, runtime: {},
    readRepoDiff: async () => { calls++; return snapshot; },
    webControl: new Proxy({}, { get() { throw new Error("must not access web"); } }),
  } as unknown as BrokerHttpRouterDeps);
  for (const context of [undefined, { transport: "remote", grant: { tier: "control" } }, { transport: "local", scoped: {} }, { transport: "local", guest: {} }]) {
    const response = new Response();
    await route({ method: "GET", url: url().pathname + url().search, headers: {}, transportContext: context } as any, response as any);
    expect(response.status).toBe(context ? 403 : 200);
  }
  expect(calls).toBe(1);
  // Unrestricted loopback callers receive differentiated 404/400 filesystem diagnostics through the HTTP router.
  const missingRes = new Response();
  await route({ method: "GET", url: `/v1/repo-diff/worktree?path=${encodeURIComponent(join(root, "no-such-dir"))}`, headers: {} } as any, missingRes as any);
  expect(missingRes.status).toBe(404);
  expect(JSON.parse(missingRes.body)).toEqual({ error: "repo_diff_path_not_found" });

  const filePath = join(root, "plain-file.txt");
  writeFileSync(filePath, "hello");
  const fileRes = new Response();
  await route({ method: "GET", url: `/v1/repo-diff/worktree?path=${encodeURIComponent(filePath)}`, headers: {} } as any, fileRes as any);
  expect(fileRes.status).toBe(400);
  expect(JSON.parse(fileRes.body)).toEqual({ error: "invalid_repo_diff_query" });

  const tier = meshRouteTierFor("GET", "/v1/repo-diff/worktree");
  expect(tier).toBe("local");
  expect(grantSatisfiesRouteTier("observe", tier)).toBe(false);
  expect(grantSatisfiesRouteTier("control", tier)).toBe(false);
});


test("production adapter uses scoutd only, with no spawn/Cargo fallback and exact response identity", async () => {
  let captured: unknown[] = [];
  const read = createCoreRepoDiffRead(async (...args) => { captured = args; return snapshot; });
  const options = await parseRepoDiffRead(url("&layers=unstaged"));
  expect((await read(options)).worktreePath).toBe(root);
  expect(captured[0]).toBeNull();
  expect(captured[2]).toBe(6_500);
  expect(captured[3]).toBe("diff");
  expect(captured[1]).toMatchObject({ worktreePath: root, limits: REPO_DIFF_READ_LIMITS });
  await expect(createCoreRepoDiffRead(async () => ({ ...snapshot, worktreePath: "/other" }))(options)).rejects.toThrow();
});

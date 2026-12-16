// End-to-end checks on throwaway repositories. Network and the Scout runtime
// are not needed: sweeps run with --offline and the runtime URL points nowhere.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entry = join(import.meta.dir, "main.ts");
let root = "";

const GIT_IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };

async function run(cwd: string, argv: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(argv, { cwd, env: { ...process.env, ...GIT_IDENTITY, ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

async function sh(cwd: string, ...args: string[]) {
  const result = await run(cwd, args);
  if (result.code !== 0) throw new Error(`${args.join(" ")} failed: ${result.err}`);
  return result.out.trim();
}

function dev(cwd: string, ...args: string[]) {
  return run(cwd, [process.execPath, entry, ...args], { OPENSCOUT_BROKER_URL: "http://127.0.0.1:9" });
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "scout-dev-test-")));
  const ws = join(root, "ws");
  await sh(root, "git", "init", "-q", "--bare", "-b", "main", "origin.git");
  await sh(root, "git", "clone", "-q", join(root, "origin.git"), join(ws, "app"));
  await sh(join(ws, "app"), "git", "commit", "-q", "--allow-empty", "-m", "Start");
  await sh(join(ws, "app"), "git", "push", "-q", "origin", "main");
  writeFileSync(join(ws, "scout-dev.conf"), `worktrees = ${join(root, "wts")}\nlinks = app\nrepo = app ${join(root, "origin.git")}\nrepo = second ${join(root, "origin.git")}\nsibling = native ${join(root, "native")}\n`);
});

afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

test("help and version come from the extension", async () => {
  expect((await dev(root, "--help")).out).toContain("scout dev winddown");
  expect((await dev(root)).out).toContain("scout dev worktree new");
  expect((await dev(root, "--version")).out.trim()).toMatch(/^scout dev \d+\.\d+\.\d+$/);
  expect((await dev(root, "bogus")).code).toBe(2);
  expect((await dev(root, "worktree", "bogus")).code).toBe(2);
});

test("new, ls, path and rm manage a workspace worktree", async () => {
  const ws = join(root, "ws");
  const made = await dev(ws, "worktree", "new", "app", "feature-one");
  expect(made.code).toBe(0);
  const path = join(root, "wts", "app", "feature-one");
  expect(made.out.trim().split("\n").pop()).toBe(path);
  expect((await dev(ws, "worktree", "path", "app", "feature-one")).out.trim()).toBe(path);
  expect((await dev(ws, "worktree", "ls")).out).toContain("feature-one");
  expect((await dev(ws, "worktree", "new", "app", "app")).code).not.toBe(0); // reserved by links
  writeFileSync(join(path, "draft.txt"), "x");
  expect((await dev(ws, "worktree", "rm", "app", "feature-one")).code).not.toBe(0); // dirty
  rmSync(join(path, "draft.txt"));
  expect((await dev(ws, "worktree", "rm", "app", "feature-one")).code).toBe(0);
  expect(existsSync(path)).toBe(false);
});

test("sweep is a dry run by default", async () => {
  const ws = join(root, "ws");
  await dev(ws, "worktree", "new", "app", "merged-topic");
  const path = join(root, "wts", "app", "merged-topic");
  const dry = await dev(ws, "worktree", "sweep", "--older-than", "0", "--offline", "--repo", join(ws, "app"));
  expect(dry.code).toBe(0);
  expect(dry.out).toContain("merged-topic");
  expect(existsSync(path)).toBe(true);
  const applied = await dev(ws, "worktree", "sweep", "--older-than", "0", "--offline", "--apply", "--repo", join(ws, "app"));
  expect(applied.code).toBe(0);
  expect(existsSync(path)).toBe(false);
});

test("list and gc see .scout-worktrees and warn when the runtime is away", async () => {
  const app = join(root, "ws", "app");
  await sh(app, "git", "worktree", "add", "-q", "-b", "scout/done", join(app, ".scout-worktrees", "done"), "main");
  const list = await dev(app, "worktree", "list", "--json");
  expect(list.err).toContain("could not check active sessions");
  expect(JSON.parse(list.out).worktrees[0]).toMatchObject({ name: "done", eligible: true });
  const dry = await dev(app, "worktree", "gc", "--dry-run");
  expect(dry.out).toContain("would remove: ");
  expect(existsSync(join(app, ".scout-worktrees", "done"))).toBe(true);
  expect((await dev(app, "worktree", "gc")).out).toContain("removed: ");
  expect(existsSync(join(app, ".scout-worktrees", "done"))).toBe(false);
  expect((await dev(app, "worktree", "list", "--dry-run")).code).toBe(2);
});

test("workspace is a dry run, then clones, links and writes AGENTS.md once", async () => {
  const ws = join(root, "ws");
  mkdirSync(join(root, "native"));
  const dry = await dev(ws, "workspace");
  expect(dry.code).toBe(0);
  expect(dry.out).toContain("ok       app");
  expect(dry.out).toContain("would    clone second");
  expect(dry.out).toContain("would    link native");
  expect(existsSync(join(ws, "second"))).toBe(false);
  const applied = await dev(ws, "workspace", "--apply");
  expect(applied.code).toBe(0);
  expect(existsSync(join(ws, "second", ".git"))).toBe(true);
  expect(lstatSync(join(ws, "native")).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(ws, "AGENTS.md"), "utf8")).toContain("scout dev worktree new");
  writeFileSync(join(ws, "AGENTS.md"), "hand-written\n");
  const again = await dev(ws, "workspace", "--apply");
  expect(again.out).toContain("Nothing to do.");
  expect(readFileSync(join(ws, "AGENTS.md"), "utf8")).toBe("hand-written\n");
});

test("the built artifact is relocatable and carries no local paths", async () => {
  const out = join(root, "artifact");
  await sh(root, "bun", "run", join(import.meta.dir, "..", "scripts", "build.ts"), out);
  const manifest = JSON.parse(readFileSync(join(out, "extension.json"), "utf8"));
  expect(manifest).toMatchObject({ api: 1, name: "dev", command: "bin/scout-dev", docs: "README.md" });
  expect(await sh(root, join(out, "bin", "scout-dev"), "--version")).toBe(`scout dev ${manifest.version}`);
  const code = readFileSync(join(out, "bin", "scout-dev"), "utf8");
  expect(code.startsWith("#!/usr/bin/env bun\n")).toBe(true);
  expect(code).not.toContain(import.meta.dir);
});

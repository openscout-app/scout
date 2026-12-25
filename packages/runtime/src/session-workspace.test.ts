import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RADAR_WORKSPACE_MAX_STALE_MS,
  RADAR_WORKSPACE_TTL_MS,
  readRadarWorkspace,
  readWorkspaceFootprint,
} from "./session-workspace.js";
import { execSystemFile, setExecSystemSpawnForTests } from "./system-probes/exec.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "session-workspace-")));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
let spawned: string[] = [];

beforeEach(() => {
  spawned = [];
  setExecSystemSpawnForTests(((file: string, args: string[], options: object) => {
    // The reader always asks for no optional locks. The fixture commands below do not.
    if (args[0] === "--no-optional-locks") spawned.push(args.find((arg) => /^(rev-parse|status|symbolic-ref)$/u.test(arg)) ?? "other");
    return spawn(file, args, options);
  }) as never);
});
afterEach(() => { setExecSystemSpawnForTests(null); setSystemTime(); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execSystemFile("git", args, { cwd, env, timeoutMs: 10_000 });
}

async function repo(name: string): Promise<string> {
  const dir = join(root, name);
  mkdirSync(join(dir, "src", "deep"), { recursive: true });
  await git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "src", "a.ts"), "1\n");
  writeFileSync(join(dir, "src", "deep", "b.ts"), "1\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-qm", "first");
  return dir;
}

/** What radar shows. A brief reads the rest live. */
const shown = ({ available, repoRoot, repoName, branch, dirtyFiles, changedCount }: Awaited<ReturnType<typeof readWorkspaceFootprint>>) =>
  ({ available, repoRoot, repoName, branch, dirtyFiles, changedCount });

const settle = async () => {
  for (let quiet = 0, seen = -1; quiet < 3;) {
    await Bun.sleep(30);
    quiet = spawned.length === seen ? quiet + 1 : 0;
    seen = spawned.length;
  }
};

test("shows what a live git read shows, in every kind of directory", async () => {
  const main = await repo("parity");
  writeFileSync(join(main, "src", "a.ts"), "2\n");
  writeFileSync(join(main, "src", "with space.ts"), "new\n");
  await git(main, "mv", "src/deep/b.ts", "src/deep/c.ts");
  const linked = join(root, "parity-linked");
  await git(main, "worktree", "add", "-q", "-b", "topic/x", linked);
  const detached = join(root, "parity-detached");
  await git(main, "worktree", "add", "-q", "--detach", detached);
  // A tag with the branch's name makes git print the longer `heads/…` form.
  const ambiguous = await repo("parity-ambiguous");
  await git(ambiguous, "tag", "main");
  const unborn = join(root, "parity-unborn");
  mkdirSync(unborn);
  await git(unborn, "init", "-q", "-b", "trunk");
  const bare = join(root, "parity.git");
  await git(root, "init", "-q", "--bare", bare);
  const plain = join(root, "plain");
  mkdirSync(plain);

  for (const cwd of [main, join(main, "src", "deep"), linked, detached, ambiguous, unborn, bare, join(main, ".git"),
    plain, join(root, "missing"), join(main, "src", "a.ts"), "relative/path", null]) {
    expect({ cwd, ...shown(await readRadarWorkspace(cwd)) }).toEqual({ cwd, ...shown(await readWorkspaceFootprint(cwd)) });
  }
  expect((await readRadarWorkspace(detached)).branch).toBe("HEAD");
  expect((await readRadarWorkspace(unborn)).branch).toBe("trunk");
});

test("sessions in one worktree share one git read, and a repeated read starts no process", async () => {
  const main = await repo("shared");
  const cwds = Array.from({ length: 12 }, (_, i) => join(main, "src", `s${i}`));
  for (const cwd of cwds) mkdirSync(cwd);

  await Promise.all(cwds.map(readRadarWorkspace));
  const count = (verb: string) => spawned.filter((name) => name === verb).length;
  expect({ locate: count("rev-parse"), status: count("status"), branch: count("symbolic-ref"), all: spawned.length })
    .toEqual({ locate: 12, status: 1, branch: 1, all: 14 });

  spawned = [];
  for (let i = 0; i < 5; i += 1) await Promise.all(cwds.map(readRadarWorkspace));
  expect(spawned).toEqual([]);
});

test("a commit, a checkout and a removed worktree show on the next read", async () => {
  const main = await repo("moves");
  const linked = join(root, "moves-linked");
  await git(main, "worktree", "add", "-q", "-b", "side", linked);
  writeFileSync(join(linked, "src", "a.ts"), "2\n");
  expect(shown(await readRadarWorkspace(linked))).toMatchObject({ branch: "side", dirtyFiles: ["src/a.ts"], changedCount: 1 });

  await git(linked, "commit", "-qam", "second");
  expect(shown(await readRadarWorkspace(linked))).toMatchObject({ branch: "side", dirtyFiles: [], changedCount: 0 });
  await git(linked, "checkout", "-q", "-b", "other");
  expect((await readRadarWorkspace(linked)).branch).toBe("other");

  await git(main, "worktree", "remove", "--force", linked);
  expect((await readRadarWorkspace(linked)).available).toBe(false);
  // The path comes back as another repository, with another git directory.
  renameSync(await repo("moves-again"), linked);
  expect(shown(await readRadarWorkspace(linked))).toMatchObject({ available: true, repoRoot: linked, branch: "main" });
});

test("an edit git has not recorded is refreshed behind the answer, and never served past the limit", async () => {
  const main = await repo("edits");
  expect((await readRadarWorkspace(main)).changedCount).toBe(0);
  const start = Date.now();

  appendFileSync(join(main, "src", "a.ts"), "edit\n");
  expect((await readRadarWorkspace(main)).changedCount).toBe(0);
  setSystemTime(start + RADAR_WORKSPACE_TTL_MS + 1_000);
  expect((await readRadarWorkspace(main)).changedCount).toBe(0);
  await settle();
  expect((await readRadarWorkspace(main)).changedCount).toBe(1);

  writeFileSync(join(main, "src", "new.ts"), "new\n");
  setSystemTime(Date.now() + RADAR_WORKSPACE_MAX_STALE_MS + 1_000);
  expect((await readRadarWorkspace(main)).changedCount).toBe(2);
});

test("a staged change refreshes the read at once, without waiting for its age", async () => {
  const main = await repo("staged");
  expect((await readRadarWorkspace(main)).changedCount).toBe(0);
  appendFileSync(join(main, "src", "a.ts"), "edit\n");
  await git(main, "add", ".");
  await readRadarWorkspace(main);
  await settle();
  expect((await readRadarWorkspace(main)).changedCount).toBe(1);
});

test("a folder outside git does not hold up a read, and shows once it is a repository", async () => {
  const [soon, late] = ["outside-soon", "outside-late"].map((name) => join(root, name));
  for (const dir of [soon!, late!]) {
    mkdirSync(dir);
    expect((await readRadarWorkspace(dir)).available).toBe(false);
    await git(dir, "init", "-q", "-b", "main");
  }
  const start = Date.now();
  spawned = [];
  expect((await readRadarWorkspace(soon!)).available).toBe(false);
  expect(spawned).toEqual([]);

  setSystemTime(start + RADAR_WORKSPACE_TTL_MS + 1_000);
  expect((await readRadarWorkspace(soon!)).available).toBe(false);
  await settle();
  expect((await readRadarWorkspace(soon!)).available).toBe(true);

  setSystemTime(start + RADAR_WORKSPACE_MAX_STALE_MS + 1_000);
  expect((await readRadarWorkspace(late!)).available).toBe(true);
});

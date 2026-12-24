import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { SQLiteKnowledgeStore } from "@openscout/runtime";

import type { ClueSearchResult } from "../clue-search.ts";
import { createScoutCommandContext } from "../context.ts";
import { runSearchCommand } from "./search.ts";

const PROJECT = "github.com/example/widgets";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let root: string;
let home: string;
let repo: string;
let elsewhere: string;
let firstRevision: string;

const execFileAsync = promisify(execFile);

async function git(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  return stdout.trim();
}

async function commit(file: string, content: string): Promise<string> {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), content);
  await git("add", "--", file);
  await git("commit", "--quiet", "--no-gpg-sign", "-m", `Change ${file}`);
  return await git("rev-parse", "HEAD");
}

function writeClue(file: string, overrides: Record<string, string | null> = {}, body = "**Cut:** the return transport needle."): void {
  const fields: Record<string, string | null> = {
    schema: "scout.clue/v1",
    scope: "project",
    project: PROJECT,
    branch: "main",
    revision: firstRevision,
    paths: "[src/route.ts]",
    author: "{ harness: claude, agent: lead }",
    trust: "agent",
    source: "[task:inv-4821]",
    written: new Date(Date.now() - HOUR).toISOString(),
    ...overrides,
  };
  const path = join(home, "clues", file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [
    "---",
    ...Object.entries(fields).filter(([, value]) => value !== null).map(([key, value]) => `${key}: ${value}`),
    "---",
    body,
    "",
  ].join("\n"));
}

async function run(args: string[], { cwd = repo, json = true }: { cwd?: string; json?: boolean } = {}): Promise<string> {
  const lines: string[] = [];
  await runSearchCommand(
    createScoutCommandContext({
      cwd,
      env: { ...process.env, OPENSCOUT_HOME: home },
      ...(json ? { outputMode: "json" as const } : {}),
      stdout: (line) => lines.push(line),
    }),
    args,
  );
  return lines.join("\n");
}

async function search(args: string[], options: { cwd?: string } = {}): Promise<ClueSearchResult> {
  return JSON.parse(await run(args, options)) as ClueSearchResult;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "scout-search-clues-"));
  home = join(root, "home");
  repo = join(root, "repo");
  elsewhere = join(root, "elsewhere");
  mkdirSync(repo, { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  await git("init", "--quiet", "--initial-branch=main");
  await git("remote", "add", "origin", "https://github.com/example/widgets.git");
  firstRevision = await commit("src/route.ts", "export const route = 1;\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("a missing clues directory returns nothing and is not created", async () => {
  expect(await search(["query", "needle", "--source", "clues"])).toEqual({
    q: "needle", source: "clues", hitCount: 0, hits: [], hidden: { moved: 0, expired: 0, orphaned: 0 }, malformed: [], truncated: false,
  });
  expect(await run(["query", "--source", "clues", "--stale"], { json: false })).toBe("0 clue(s)");
  expect(existsSync(join(home, "clues"))).toBe(false);
  expect(existsSync(home)).toBe(false);
});

test("a fresh clue is returned with its provenance and verdict", async () => {
  writeClue("widgets/route--origin.md");
  const result = await search(["query", "return transport", "--source", "clues"]);
  expect(result.hitCount).toBe(1);
  expect(result.hits[0]).toMatchObject({
    file: "widgets/route--origin.md",
    verdict: "fresh",
    reason: "current",
    offered: true,
    stale: false,
    scope: "project",
    project: PROJECT,
    branch: "main",
    revision: firstRevision,
    paths: ["src/route.ts"],
    author: { harness: "claude", agent: "lead", session: null },
    trust: "agent",
    trustVerified: false,
    source: ["task:inv-4821"],
    body: "**Cut:** the return transport needle.",
  });
  expect(Date.parse(result.hits[0]!.expires) - Date.parse(result.hits[0]!.written)).toBe(7 * DAY);

  const text = await run(["needle", "--source=clues"], { json: false });
  expect(text).toContain('1 clue(s) for "needle"');
  expect(text).toContain("1. [fresh] widgets/route--origin.md");
  expect(text).toContain(`project=${PROJECT} scope=project branch=main revision=${firstRevision.slice(0, 12)}`);
  expect(text).toContain("author=claude/lead trust=agent (self-declared) written=");
  expect(text).toContain("| **Cut:** the return transport needle.");
});

test("a clue stays fresh when the head moves but its paths do not", async () => {
  writeClue("route.md");
  await commit("README.md", "docs\n");
  const result = await search(["query", "needle", "--source", "clues"]);
  expect(result.hits.map((hit) => hit.verdict)).toEqual(["fresh"]);
});

test("a clue whose named path changed is moved: hidden by default, listed with --stale", async () => {
  writeClue("route.md");
  writeClue("readme.md", { paths: "[README.md]" });
  await commit("src/route.ts", "export const route = 2;\n");

  const byDefault = await search(["query", "needle", "--source", "clues"]);
  expect(byDefault.hits.map((hit) => [hit.file, hit.verdict])).toEqual([["readme.md", "fresh"]]);
  expect(byDefault.hidden).toEqual({ moved: 1, expired: 0, orphaned: 0 });

  const withStale = await search(["query", "needle", "--source", "clues", "--stale"]);
  expect(withStale.hits.map((hit) => [hit.file, hit.verdict])).toEqual([["readme.md", "fresh"], ["route.md", "moved"]]);
  expect(withStale.hits[1]).toMatchObject({ reason: "paths_changed", offered: false, stale: true, changedPaths: ["src/route.ts"] });
  expect(withStale.hidden).toEqual({ moved: 0, expired: 0, orphaned: 0 });

  const text = await run(["query", "needle", "--source", "clues"], { json: false });
  expect(text).toContain("1 stale clue(s) not shown (1 moved). Add --stale to list them.");
  expect(text).not.toContain("route.md");
});

test("an expired clue is hidden by default and listed with --stale, with or without the repository", async () => {
  writeClue("old.md", { written: new Date(Date.now() - 8 * DAY).toISOString() });
  writeClue("task.md", { scope: "task:inv-4821", written: new Date(Date.now() - 73 * HOUR).toISOString() });
  writeClue("kept.md", { written: new Date(Date.now() - 8 * DAY).toISOString(), expires: new Date(Date.now() + DAY).toISOString() });

  for (const cwd of [repo, elsewhere]) {
    const byDefault = await search(["query", "needle", "--source", "clues"], { cwd });
    expect(byDefault.hits.map((hit) => hit.file)).toEqual(["kept.md"]);
    expect(byDefault.hidden).toEqual({ moved: 0, expired: 2, orphaned: 0 });

    const withStale = await search(["query", "needle", "--source", "clues", "--stale"], { cwd });
    expect(withStale.hits.filter((hit) => hit.verdict === "expired").map((hit) => hit.file).sort()).toEqual(["old.md", "task.md"]);
    expect(withStale.hits.find((hit) => hit.file === "old.md")).toMatchObject({ reason: "past_expiry", offered: false, stale: true });
  }
});

test("a clue on a branch that is gone is orphaned", async () => {
  writeClue("gone.md", { branch: "fix-session-route" });
  expect((await search(["query", "needle", "--source", "clues"])).hidden).toEqual({ moved: 0, expired: 0, orphaned: 1 });
  const withStale = await search(["query", "needle", "--source", "clues", "--stale"]);
  expect(withStale.hits[0]).toMatchObject({ file: "gone.md", verdict: "orphaned", reason: "branch_gone", offered: false });

  await git("branch", "fix-session-route");
  expect((await search(["query", "needle", "--source", "clues"])).hits[0]).toMatchObject({ verdict: "fresh" });
});

test("a clue is unverified, never fresh, when its repository is not the one you are in", async () => {
  writeClue("route.md");
  writeClue("other.md", { project: "github.com/example/other" });

  const outside = await search(["query", "needle", "--source", "clues"], { cwd: elsewhere });
  expect(outside.hits.map((hit) => [hit.file, hit.verdict, hit.offered])).toEqual([
    ["other.md", "unverifiable", false],
    ["route.md", "unverifiable", false],
  ]);

  const inside = await search(["query", "needle", "--source", "clues"]);
  expect(inside.hits.map((hit) => [hit.file, hit.verdict])).toEqual([["route.md", "fresh"], ["other.md", "unverifiable"]]);
  expect(await run(["query", "needle", "--source", "clues"], { json: false })).toContain("2. [unverified] other.md");
});

test("a clue whose revision is unknown to the repository is unverified", async () => {
  writeClue("route.md", { revision: "1".repeat(40) });
  expect((await search(["query", "needle", "--source", "clues"])).hits[0]).toMatchObject({
    verdict: "unverifiable", reason: "revision_not_in_history", offered: false,
  });
});

test("malformed files are reported and never returned as hits", async () => {
  writeClue("good.md");
  writeClue("bad-revision.md", { revision: "802a47a6" });
  writeClue("too-long.md", {}, `needle ${"x".repeat(3000)}`);
  mkdirSync(join(home, "clues"), { recursive: true });
  writeFileSync(join(home, "clues", "plain.md"), "needle, but no front matter\n");
  writeFileSync(join(home, "clues", "notes.txt"), "needle in a file that is not Markdown\n");
  writeFileSync(join(home, "clues", ".hidden.md"), "needle\n");
  symlinkSync(join(home, "clues", "good.md"), join(home, "clues", "link.md"));

  for (const args of [["query", "needle", "--source", "clues"], ["query", "needle", "--source", "clues", "--stale"]]) {
    const result = await search(args);
    expect(result.hits.map((hit) => hit.file)).toEqual(["good.md"]);
    expect(result.malformed).toEqual([
      { file: "bad-revision.md", errors: ["revision must be a full Git object id (40 or 64 lowercase hex characters)"] },
      { file: "plain.md", errors: ["clue must start with a --- front matter block"] },
      { file: "too-long.md", errors: ["body exceeds 2048 bytes; write a note and link it"] },
    ]);
  }
  const text = await run(["query", "needle", "--source", "clues"], { json: false });
  expect(text).toContain("3 file(s) are not valid clues and were skipped:");
  expect(text).toContain("plain.md: clue must start with a --- front matter block");
});

test("the query, --project, --harness, --hours and --limit narrow the hits", async () => {
  writeClue("a.md");
  writeClue("b.md", { author: "{ harness: codex }", written: new Date(Date.now() - 30 * HOUR).toISOString() }, "A gotcha about the build needle.");
  writeClue("c.md", { project: "github.com/example/other" });

  const files = async (...args: string[]) => (await search(["query", ...args, "--source", "clues"])).hits.map((hit) => hit.file);
  expect(await files()).toEqual(["a.md", "b.md", "c.md"]);
  expect(await files("NEEDLE gotcha")).toEqual(["b.md"]);
  expect(await files("absent")).toEqual([]);
  expect(await files("src/route.ts")).toEqual(["a.md", "b.md", "c.md"]);
  expect(await files("needle", "--project", "other")).toEqual(["c.md"]);
  expect(await files("needle", "--project", PROJECT)).toEqual(["a.md", "b.md"]);
  expect(await files("needle", "--harness", "codex")).toEqual(["b.md"]);
  expect(await files("needle", "--hours", "24")).toEqual(["a.md", "c.md"]);
  expect(await files("needle", "--limit", "1")).toEqual(["a.md"]);
});

test("reading clues never opens the session index or writes to the clues folder", async () => {
  writeClue("a.md");
  const opened = spyOn(SQLiteKnowledgeStore.prototype, "assessCoverage");
  try {
    await search(["query", "needle", "--source", "clues", "--stale"]);
    expect(opened).not.toHaveBeenCalled();
  } finally {
    opened.mockRestore();
  }
  expect(await git("status", "--porcelain")).toBe("");
});

test("flags that do not apply are refused", async () => {
  await expect(run(["query", "needle", "--stale"])).rejects.toThrow("--stale applies to --source clues");
  await expect(run(["query", "needle", "--source", "clues", "--on", "build-host"])).rejects.toThrow("--on is not supported yet");
  await expect(run(["query", "needle", "--source", "clues", "--after", "x"])).rejects.toThrow("--after does not apply to --source clues");
  await expect(run(["query", "needle", "--source", "nope"])).rejects.toThrow("unsupported search source: nope (try: sessions|records|clues)");
  await expect(run(["query", "--source", "sessions"])).rejects.toThrow("search query requires text");
});

test("drift is found from a subdirectory of the repository", async () => {
  writeClue("route.md");
  await commit("src/route.ts", "export const route = 2;\n");
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  for (const cwd of [join(repo, "src"), join(repo, "src", "deep")]) {
    const result = await search(["query", "needle", "--source", "clues", "--stale"], { cwd });
    expect(result.hits.map((hit) => [hit.verdict, hit.changedPaths])).toEqual([["moved", ["src/route.ts"]]]);
  }
});

test("drift is found on a path Git would quote", async () => {
  const name = "src/h\u00e9llo w\u00f6rld.ts";
  firstRevision = await commit(name, "export const a = 1;\n");
  writeClue("unicode.md", { paths: JSON.stringify([name]) });
  expect((await search(["query", "needle", "--source", "clues"])).hits.map((hit) => hit.verdict)).toEqual(["fresh"]);
  await commit(name, "export const a = 2;\n");
  const result = await search(["query", "needle", "--source", "clues", "--stale"]);
  expect(result.hits.map((hit) => [hit.verdict, hit.changedPaths])).toEqual([["moved", [name]]]);
});

test("a clue path is a literal path, never pathspec magic", async () => {
  writeClue("magic.md", { paths: JSON.stringify(["src", ":(exclude)src/route.ts"]) });
  writeClue("glob.md", { paths: JSON.stringify(["src/*.md"]) });
  await commit("src/route.ts", "export const route = 2;\n");
  await commit("src/notes.md", "notes\n");
  const result = await search(["query", "needle", "--source", "clues", "--stale"]);
  expect(result.hits.map((hit) => [hit.file, hit.verdict, hit.changedPaths])).toEqual([
    ["glob.md", "fresh", []],
    ["magic.md", "moved", ["src/notes.md", "src/route.ts"]],
  ]);
});

test("a clue dated in the future is unverified, not fresh", async () => {
  writeClue("future.md", { written: new Date(Date.now() + 20 * DAY).toISOString() });
  writeClue("skew.md", { written: new Date(Date.now() + 60 * 1000).toISOString() });
  const result = await search(["query", "needle", "--source", "clues"]);
  expect(result.hits.map((hit) => [hit.file, hit.verdict, hit.reason, hit.offered])).toEqual([
    ["skew.md", "fresh", "current", true],
    ["future.md", "unverifiable", "written_in_future", false],
  ]);
});

test("control characters from clue files never reach the terminal", async () => {
  const escape = "\u001b";
  writeClue(`evil${escape}[2Jname.md`, {}, `needle ${escape}]0;title\u0007 one\rtwo\u009b31m\nsecond line`);
  writeClue("bad.md", { author: `{ harness: claude, "${escape}[31mkey": value }` });
  const text = await run(["query", "needle", "--source", "clues"], { json: false });
  expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  expect(text).toContain("evil\uFFFD[2Jname.md");
  expect(text).toContain("| needle \uFFFD]0;title\uFFFD one\uFFFDtwo\uFFFD31m");
  expect(text).toContain("| second line");
  expect(text).toContain("bad.md: unexpected author field: \"\uFFFD[31mkey\"");
  // JSON output escapes them itself.
  expect(await run(["query", "needle", "--source", "clues"])).not.toContain(escape);
});

test("a folder with more files than one search reads says so", async () => {
  mkdirSync(join(home, "clues"), { recursive: true });
  for (let index = 0; index <= 2000; index += 1) {
    writeFileSync(join(home, "clues", `${String(index).padStart(4, "0")}.md`), "x\n");
  }
  const result = await search(["query", "needle", "--source", "clues"]);
  expect(result.truncated).toBe(true);
  expect(result.malformed.length).toBe(2000);
  expect(await run(["query", "needle", "--source", "clues"], { json: false }))
    .toContain("Only the first 2000 clue files were read; the folder holds more.");
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ScoutCommandContext } from "../context.ts";
import { createScoutOutput, type ScoutOutputMode } from "../output.ts";
import { runMemoryCommand } from "./memory.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scout-memory-cli-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function run(args: string[], mode: ScoutOutputMode = "json"): Promise<string> {
  const lines: string[] = [];
  const stdout = (line: string) => lines.push(line);
  const context: ScoutCommandContext = {
    cwd: dir,
    env: { OPENSCOUT_HOME: dir },
    stdout,
    stderr: () => {},
    output: createScoutOutput(mode, stdout),
    isTty: false,
  };
  await runMemoryCommand(context, args);
  return lines.join("\n");
}

async function json<T = any>(args: string[]): Promise<T> {
  return JSON.parse(await run(args)) as T;
}

function seedLegacy() {
  const memory = join(dir, "memory");
  mkdirSync(memory);
  const path = join(memory, "memory.sqlite");
  const db = new Database(path, { create: true });
  try {
    db.exec(`CREATE TABLE memory_entries (
      id TEXT PRIMARY KEY, scope TEXT, title TEXT, body TEXT, tags TEXT, pinned INTEGER,
      trust TEXT, source_ref TEXT, verified_at INTEGER, created_at INTEGER, updated_at INTEGER,
      ttl_at INTEGER, superseded_by TEXT, forgotten_at INTEGER
    )`);
    const insert = db.query(`INSERT INTO memory_entries VALUES
      (?, ?, ?, 'Legacy text', '[]', 0, 'receipt', 'commit abc', 1000, 1000, 1000, NULL, NULL, NULL)`);
    for (let i = 0; i <= 6; i++) insert.run(`mem_${i}`, i === 0 ? "invalid" : "operator", `Note ${i}`);
  } finally {
    db.close();
  }
  return path;
}

describe("scout memory", () => {
  test("help lists every subcommand", async () => {
    const help = await run(["--help"], "plain");
    expect(help).toContain("repo:<owner>/<name>");
    for (const sub of ["put", "search", "list", "get", "supersede", "forget", "hot-block", "sync", "migrate", "rebuild", "dream", "proposals"]) {
      expect(help).toContain(`scout memory ${sub}`);
    }
  });

  test("dream previews by default, accepts all draft shapes and queues only on --write", async () => {
    const scope = "repo:team/demo";
    const args = ["dream", "--scope", scope, "--days", "2", "--max", "1"];
    const input = join(dir, "draft.json");
    const from = [...args, "--from", "draft.json"];
    const draft = {
      schema: "scout.memory-proposal/v1", scope, id: "id\u202e\x1b[31m", title: "Note\u2066\n\x1b[2J", kind: "keep_clue",
      body: "Remember this", generatedAt: Date.now(), expiresAt: Date.now() + 60_000,
      evidence: [{ kind: "session", ref: "abc" }],
    };
    writeFileSync(input, JSON.stringify([{ ...draft, ["__proto__"]: {} }]));
    await expect(run([...from, "--write"])).rejects.toThrow(/unknown fields/);
    writeFileSync(input, JSON.stringify(draft));
    const preview = await json([...from, "--json"]);
    expect(preview).toMatchObject({ dryRun: true, written: false, outputPath: null });
    expect(preview.batch.proposals[0].id).toBe(draft.id);
    writeFileSync(input, JSON.stringify([draft, { ...draft, id: "extra" }]));
    const plain = await run([...from, "--dry-run"], "plain");
    expect(plain).toContain("1 proposal, 1 skipped");
    expect(plain).toContain("Dry run: nothing written. Run with --write to queue for operator review.");
    expect(plain).not.toMatch(/[\x1b\u202e\u2066]/);
    expect(readdirSync(dir)).toEqual(["draft.json"]);
    writeFileSync(input, JSON.stringify(preview.batch));
    const result = await json([...from, "--write", "--json"]);
    expect(result.written).toBe(true);
    expect(JSON.parse(readFileSync(result.outputPath, "utf8"))).toEqual(result.batch);
    expect((await json(["proposals", "--scope", scope, "--json"])).proposals).toEqual(result.batch.proposals);
    expect((await json(["proposals", "--scope", "role:test"])).proposals).toEqual([]);
    const list = await run(["proposals"], "plain");
    expect(list).toMatch(/id.*keep_clue.*Note.*evidence: 1.*expires:/);
    expect(list).not.toMatch(/[\x1b\u202e\u2066]/);
    expect(list).toContain("Note���[2J");
    expect(await json([...from, "--write"])).toMatchObject({ written: false, skipped: 1 });
    expect(existsSync(join(dir, "cache"))).toBe(false);
  });

  test("dream without --from mines local entries and reports the queued path", async () => {
    await json(["put", "--scope", "room:demo", "--title", "Note", "--body", "Text", "--ttl-hours", "1"]);
    const output = await run(["dream", "--scope", "room:demo", "--write"], "plain");
    expect(output).toContain("promote_concept");
    expect(output).toContain(join(dir, "memory", "proposals", "dream-"));
  });

  test("reject conflicting flags, unsafe files and invalid drafts before queuing", async () => {
    const args = ["dream", "--scope", "repo:demo", "--write"];
    await expect(run([...args, "--dry-run"])).rejects.toThrow(/mutually exclusive/);
    await expect(run(["dream"])).rejects.toThrow(/requires --scope/);
    await expect(run(["proposals", "--write"])).rejects.toThrow(/unknown flag/);
    await expect(run(["proposals", "--scope", "operator"])).rejects.toThrow(/scope/);
    await expect(run([...args, "--from="])).rejects.toThrow(/--from requires a non-empty path/);
    const path = join(dir, "draft");
    symlinkSync(path, join(dir, "link"));
    writeFileSync(path, "[]");
    for (const file of ["link", "."]) await expect(run([...args, "--from", file])).rejects.toThrow(/regular file/);
    writeFileSync(path, " ".repeat(262145));
    await expect(run([...args, "--from", "draft"])).rejects.toThrow(/262144/);
    writeFileSync(path, JSON.stringify([{ id: "bad" }]));
    await expect(run([...args, "--from", "draft"])).rejects.toThrow(/evidence/);
    expect(existsSync(join(dir, "memory"))).toBe(false);
  });

  test("migrate previews only exportable rows without creating files or opening the cache", async () => {
    expect(await json(["migrate"])).toMatchObject({ found: false, dryRun: true, total: 0, sample: [] });
    expect(readdirSync(dir)).toEqual([]);
    const legacy = seedLegacy();
    const original = readFileSync(legacy);
    const preview = await json(["migrate", "--json"]);
    expect(preview).toMatchObject({
      found: true, dryRun: true, total: 7, written: 6, skipped: 0, failed: 1, markerPath: null,
      entriesDir: join(dir, "memory", "entries"),
    });
    expect(preview.sample).toHaveLength(5);
    expect(preview.sample[0]).toMatchObject({ id: "mem_1", scope: "operator", title: "Note 1" });
    expect(preview.failures).toMatchObject([{ id: "mem_0", scope: "invalid" }]);
    expect(preview.failures[0].reason).toContain("invalid memory scope");
    const plain = await run(["migrate", "--dry-run"], "plain");
    expect(plain).toMatch(/Dry run: would export 6 of 7.*0 skipped, 1 failed/);
    expect(plain).toContain(`mem_0  invalid: ${preview.failures[0].reason}`);
    await expect(run(["migrate", "--dry-run", "--apply"])).rejects.toThrow(/usage/);
    await expect(run(["rebuild", "--apply"])).rejects.toThrow(/usage/);
    expect(readdirSync(dir)).toEqual(["memory"]);
    expect(readdirSync(join(dir, "memory"))).toEqual(["memory.sqlite"]);
    expect(readFileSync(legacy)).toEqual(original);
  });

  test("migrate --apply keeps the backup and never overwrites an exported entry", async () => {
    const legacy = seedLegacy();
    const original = readFileSync(legacy);
    const report = await json(["migrate", "--apply", "--json"]);
    expect(report).toMatchObject({ dryRun: false, written: 6, skipped: 0, failed: 1, markerPath: null, backupPath: legacy });
    const file = join(report.entriesDir, "operator", "mem_1.md");
    const text = readFileSync(file, "utf8");
    expect(text).toContain("migratedFrom: legacy-sqlite");
    writeFileSync(file, text.replace("Legacy text", "Edited text"));
    expect(await json(["migrate", "--apply"])).toMatchObject({ written: 0, skipped: 6, failed: 1, sample: [] });
    expect(await run(["migrate", "--apply"], "plain")).toContain("kept untouched as backup");
    expect(readFileSync(legacy)).toEqual(original);
    expect(await json(["get", "mem_1"])).toMatchObject({ body: "Edited text", sourceRef: "commit abc" });
  });

  test("rebuild only indexes Markdown, restores a deleted cache and reports malformed files", async () => {
    seedLegacy();
    expect(await json(["rebuild"])).toMatchObject({ indexed: 0, skipped: [] });
    expect(readdirSync(join(dir, "memory"))).toEqual(["memory.sqlite"]);
    await json(["migrate", "--apply"]);
    await json(["list"]);
    const cachePath = join(dir, "cache", "memory", "index.sqlite");
    expect(existsSync(cachePath)).toBe(true);
    rmSync(join(dir, "cache"), { recursive: true });
    const file = join("entries", "bad.md");
    writeFileSync(join(dir, "memory", file), "not an entry");
    expect(await json(["rebuild", "--json"])).toMatchObject({
      indexed: 6, cachePath, skipped: [{ file, reason: expect.any(String) }],
    });
    expect(existsSync(cachePath)).toBe(true);
    expect((await json(["search", "Legacy"])).hits).toHaveLength(6);
    expect(await run(["rebuild"], "plain")).toContain(`${file}: `);
  });

  test("put, list and search distinguish repo, workspace and room scopes with the same slug", async () => {
    const scopes = ["repo:demo", "repo:demo/scout", "workspace:demo", "room:demo"];
    for (const scope of scopes) await json(["put", "--scope", scope, "--title", "Shared", "--body", "Note"]);
    for (const scope of scopes) {
      expect((await json(["list", "--scope", scope])).entries).toMatchObject([{ scope }]);
      expect((await json(["search", "Shared", "--scope", scope])).hits).toMatchObject([{ scope }]);
    }
  });

  test("put, get, list and search round-trip through Markdown and the index", async () => {
    const entry = await json(["put", "--scope", "project:scout", "--title", "Dev ports", "--body", "Runtime on 24400.",
      "--tags", "ports,dev", "--pinned", "--source", "commit abc123", "--trust", "receipt"]);
    expect(entry).toMatchObject({ scope: "project:scout", title: "Dev ports", tags: ["ports", "dev"], pinned: true, trust: "receipt", sourceRef: "commit abc123" });

    expect(await json(["get", entry.id])).toEqual(entry);
    expect((await json(["list", "--scope", "project:scout"])).entries.map((e: any) => e.id)).toEqual([entry.id]);
    expect((await json(["list", "--scope", "operator"])).entries).toEqual([]);
    const search = await json(["search", "runtime", "24400", "--limit", "5"]);
    expect(search.query).toBe("runtime 24400");
    expect(search.hits.map((h: any) => h.id)).toEqual([entry.id]);
  });

  test("--ttl-hours sets an expiry", async () => {
    const before = Date.now();
    const entry = await json(["put", "--scope", "operator", "--title", "t", "--body", "b", "--ttl-hours", "2"]);
    expect(entry.ttlAt).toBeGreaterThanOrEqual(before + 2 * 3_600_000);
  });

  test("supersede and forget", async () => {
    const old = await json(["put", "--scope", "operator", "--title", "Editor", "--body", "vim"]);
    const result = await json(["supersede", old.id, "--title", "Editor", "--body", "helix", "--source", "operator"]);
    expect(result.superseded.supersededBy).toBe(result.entry.id);
    expect((await json(["list"])).entries.map((e: any) => e.id)).toEqual([result.entry.id]);
    expect((await json(["list", "--include-superseded"])).entries.length).toBe(2);
    expect((await json(["search", "vim", "--include-superseded"])).hits.map((h: any) => h.id)).toEqual([old.id]);

    const forgotten = await json(["forget", result.entry.id]);
    expect(forgotten.forgottenAt).toEqual(expect.any(Number));
    expect((await json(["list"])).entries).toEqual([]);
  });

  test("hot-block takes several scopes and a byte cap", async () => {
    await json(["put", "--scope", "operator", "--title", "Op", "--body", "operator note"]);
    await json(["put", "--scope", "role:reviewer", "--title", "Rev", "--body", "reviewer note"]);
    const block = await json(["hot-block", "--scope", "operator", "--scope", "role:reviewer"]);
    expect(block.maxBytes).toBe(1536 + 3072);
    expect(block.text).toContain("## Memory · operator");
    expect(block.text).toContain("## Memory · role:reviewer");
    expect(block.entryIds.length).toBe(2);

    const plain = await run(["hot-block"], "plain");
    expect(plain).toContain("**Op**");
    expect(plain).not.toContain("Rev");

    const capped = await json(["hot-block", "--scope", "operator", "--max-bytes", "8"]);
    expect(capped.bytes).toBe(0);
  });

  test("sync writes Markdown mirrors", async () => {
    await json(["put", "--scope", "operator", "--title", "Op", "--body", "note"]);
    const result = await json(["sync", "--dir", "mirror"]);
    expect(result.dir).toBe(join(dir, "mirror"));
    expect(result.files).toEqual([join(dir, "mirror", "operator.md")]);
    expect(existsSync(join(dir, "mirror", "operator.md"))).toBe(true);
  });

  test("reports invalid input as a CLI error", async () => {
    await expect(run(["put", "--scope", "team:x", "--title", "t", "--body", "b"])).rejects.toThrow(/invalid memory scope/);
    await expect(run(["put", "--scope", "operator", "--title", "t"])).rejects.toThrow(/requires --body/);
    await expect(run(["put", "--scope", "operator", "--title", "t", "--body", "b", "--trust", "guess"])).rejects.toThrow(/invalid trust/);
    await expect(run(["get", "mem_missing"])).rejects.toThrow(/no memory entry/);
    await expect(run(["list", "--scope", "repo:a/b "])).rejects.toThrow(/invalid memory scope/);
    await expect(run(["list", "--bogus"])).rejects.toThrow(/unknown flag/);
    await expect(run(["search", "x", "--limit", "0"])).rejects.toThrow(/positive integer/);
    await expect(run(["teleport"])).rejects.toThrow(/unknown memory subcommand/);
  });
});

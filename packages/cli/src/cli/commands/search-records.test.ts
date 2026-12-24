import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRuntimeSqliteDatabase, resolveScoutRecordStorePath, type ScoutRecordSearchResult } from "@openscout/runtime/storage";

import { createScoutCommandContext } from "../context.ts";
import { runSearchCommand } from "./search.ts";

const ENV_KEYS = ["OPENSCOUT_SUPPORT_DIRECTORY", "OPENSCOUT_CONTROL_HOME"] as const;
let originalEnv: Array<string | undefined>;
let root: string;

beforeEach(() => {
  originalEnv = ENV_KEYS.map((key) => process.env[key]);
  root = mkdtempSync(join(tmpdir(), "scout-cli-search-records-"));
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = root;
  process.env.OPENSCOUT_CONTROL_HOME = join(root, "control");
});

afterEach(() => {
  ENV_KEYS.forEach((key, index) => {
    const value = originalEnv[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
  rmSync(root, { recursive: true, force: true });
});

function seedStore(): void {
  mkdirSync(join(root, "control"), { recursive: true });
  const db = openRuntimeSqliteDatabase(resolveScoutRecordStorePath(), { create: true });
  db.exec(`CREATE TABLE invocation (id TEXT PRIMARY KEY, requester_id TEXT NOT NULL, conversation_id TEXT, created_at INTEGER NOT NULL, data_json TEXT NOT NULL);
    CREATE TABLE decision (id TEXT PRIMARY KEY, actor_id TEXT, flight_id TEXT, conversation_id TEXT, decided_by TEXT, decided_at INTEGER, created_at INTEGER NOT NULL, data_json TEXT NOT NULL);`);
  db.query("INSERT INTO invocation VALUES ('inv-1', 'operator', 'conv-1', ?, ?)").run(Date.now() - 60_000, JSON.stringify({ task: "Plan the orchard rollout" }));
  db.query("INSERT INTO invocation VALUES ('inv-old', 'operator', 'conv-1', ?, ?)").run(Date.now() - 10 * 24 * 60 * 60 * 1000, JSON.stringify({ task: "Old orchard ask" }));
  db.query("INSERT INTO decision VALUES ('dec-1', 'agent-a', 'flight-9', 'conv-1', 'operator', ?, ?, ?)").run(Date.now() - 30_000, Date.now() - 40_000, JSON.stringify({ question: "Which orchard door?" }));
  db.close?.();
}

async function run(args: string[], outputMode: "plain" | "json" = "plain"): Promise<{ stdout: string }> {
  const lines: string[] = [];
  await runSearchCommand(createScoutCommandContext({ cwd: "/fixture", outputMode, stdout: (line) => lines.push(line) }), args);
  return { stdout: lines.join("\n") };
}

test("--source records prints record hits with their pointers, newest first", async () => {
  seedStore();

  const { stdout } = await run(["query", "orchard", "--source", "records"]);

  expect(stdout).toContain('3 record hit(s) for "orchard"');
  expect(stdout.indexOf("decision dec-1")).toBeLessThan(stdout.indexOf("ask inv-1"));
  expect(stdout.indexOf("ask inv-1")).toBeLessThan(stdout.indexOf("ask inv-old"));
  expect(stdout).toContain("Which orchard door?");
  expect(stdout).toContain("conversation=conv-1 flight=flight-9");
});

test("--source records prints control-free lines without changing JSON values", async () => {
  seedStore();
  const db = openRuntimeSqliteDatabase(resolveScoutRecordStorePath());
  const task = "orchard\x1b[31m note\x07";
  try {
    db.query("UPDATE invocation SET requester_id = ?, conversation_id = ?, data_json = ? WHERE id = 'inv-1'")
      .run("operator\x9b", "conv\r1", JSON.stringify({ task }));
  } finally {
    db.close?.();
  }
  const args = ["query", "orchard", "--source", "records"];
  const { stdout } = await run(args);
  expect(stdout).toContain("note");
  expect(stdout).not.toMatch(/[\x07\x1b\x9b\r]/);
  expect(JSON.parse((await run(args, "json")).stdout).hits[1].snippet).toBe(task);
});

test("--source records keeps the other hits when an impossible record date is stored", async () => {
  seedStore();
  const db = openRuntimeSqliteDatabase(resolveScoutRecordStorePath());
  try {
    db.exec("UPDATE invocation SET created_at = 9000000000000000 WHERE id = 'inv-1'");
  } finally {
    db.close?.();
  }
  const { stdout } = await run(["query", "orchard", "--source", "records"]);
  expect(stdout).toContain("ask inv-1  unknown time");
  expect(stdout).toContain("decision dec-1");
});

test("--source records honors --days, --limit and JSON output", async () => {
  seedStore();

  const windowed = await run(["query", "orchard", "--source=records", "--days", "1"]);
  expect(windowed.stdout).toContain("2 record hit(s)");
  expect(windowed.stdout).not.toContain("inv-old");

  const json = await run(["query", "orchard", "--source", "records", "--limit", "1"], "json");
  const payload = JSON.parse(json.stdout) as ScoutRecordSearchResult;
  expect(payload.source).toBe("records");
  expect(payload.hits.map((hit) => [hit.kind, hit.id, hit.actor])).toEqual([["decision", "dec-1", "operator"]]);
});

test("--source records reports a missing store without failing", async () => {
  const { stdout } = await run(["query", "orchard", "--source", "records"]);
  expect(stdout).toContain("0 record hit(s)");
  expect(stdout).toContain("no record store yet");
});

test("--source records rejects session-only options and unknown sources are named", async () => {
  await expect(run(["query", "orchard", "--source", "records", "--harness", "codex"])).rejects.toThrow("--harness does not apply to --source records");
  await expect(run(["query", "orchard", "--source", "records", "--on", "other-host"])).rejects.toThrow("--on does not apply to --source records");
  await expect(run(["query", "orchard", "--source", "nope"])).rejects.toThrow("unsupported search source: nope (try: sessions|records|clues)");
});

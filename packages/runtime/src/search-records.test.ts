import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveScoutRecordStorePath, searchScoutRecords } from "./search-records.js";
import { SPINE_SCHEMA_DDL } from "./spine/schema.js";
import { assertPlan } from "./sql-gate.js";
import { openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";

const ENV_KEYS = ["OPENSCOUT_SUPPORT_DIRECTORY", "OPENSCOUT_CONTROL_HOME"] as const;
let originalEnv: Array<string | undefined>;
let root: string;

beforeEach(() => {
  originalEnv = ENV_KEYS.map((key) => process.env[key]);
  root = mkdtempSync(join(tmpdir(), "scout-search-records-"));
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

function withStore(seed: (db: ControlPlaneSqliteDatabase) => void): void {
  mkdirSync(join(root, "control"), { recursive: true });
  const db = openRuntimeSqliteDatabase(resolveScoutRecordStorePath(), { create: true });
  try {
    db.exec(SPINE_SCHEMA_DDL);
    seed(db);
  } finally {
    db.close?.();
  }
}

function addMessage(db: ControlPlaneSqliteDatabase, input: { id: string; seq: number; body: string; at: number; replyTo?: string; metadata?: Record<string, unknown>; secondCopy?: boolean }): void {
  db.query(
    `INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, msg_class, body, reply_to_message_id, visibility, policy, created_at, rev, data_json)
     VALUES ('conv-1', ?, ?, 'agent-a', 'node-1', 'agent', ?, ?, 'workspace', 'durable', ?, 1, ?)`,
  ).run(input.seq, input.id, input.secondCopy ? input.body : "", input.replyTo ?? null, input.at, JSON.stringify({ id: input.id, body: input.body, metadata: input.metadata ?? {} }));
}

function addInvocation(db: ControlPlaneSqliteDatabase, id: string, task: string, at: number): void {
  db.query(
    `INSERT INTO invocation (id, requester_id, requester_node_id, target_actor_id, conversation_id, action, created_at, rev, data_json)
     VALUES (?, 'operator', 'node-1', 'agent-a', 'conv-1', 'consult', ?, 1, ?)`,
  ).run(id, at, JSON.stringify({ id, task, collaborationRecordId: "work-7" }));
}

function addDecision(db: ControlPlaneSqliteDatabase, id: string, question: string, answer: string, at: number): void {
  db.query(
    `INSERT INTO decision (id, kind, status, actor_id, flight_id, conversation_id, decided_by, decided_at, rev, created_at, updated_at, data_json)
     VALUES (?, 'question', 'answered', 'agent-a', 'flight-9', 'conv-1', 'operator', ?, 1, ?, ?, ?)`,
  ).run(id, at, at - 10, at, JSON.stringify({ id, question, answer: { by: "operator", text: answer } }));
}

function seedMixed(db: ControlPlaneSqliteDatabase): void {
  addInvocation(db, "inv-1", "Ship the orchard migration plan", 1_000);
  addMessage(db, { id: "msg-1", seq: 1, body: "Kickoff notes for the orchard work", at: 2_000 });
  addMessage(db, { id: "msg-2", seq: 2, body: "Orchard migration is done and verified", at: 3_000, replyTo: "msg-1", metadata: { flightId: "flight-9" } });
  addDecision(db, "dec-1", "Which orchard rollout door?", "Take the staged door", 4_000);
  db.query(
    `INSERT INTO flight (id, invocation_id, requester_id, target_actor_id, state, completed_at, rev, updated_at, data_json)
     VALUES ('flight-9', 'inv-1', 'operator', 'agent-a', 'completed', 5000, 1, 5000, ?)`,
  ).run(JSON.stringify({ id: "flight-9", output: "Finished the orchard rollout", conversationId: "conv-1" }));
  db.query(
    `INSERT INTO show (id, conversation_id, actor_id, title, kind, rev, created_at, updated_at, data_json)
     VALUES ('show-1', 'conv-1', 'agent-a', 'Orchard progress board', 'html', 1, 6000, 6000, ?)`,
  ).run(JSON.stringify({ id: "show-1", note: "weekly view" }));
}

test("finds asks, replies, decisions, flights and shows with provenance pointers", () => {
  withStore(seedMixed);

  const result = searchScoutRecords("orchard");

  expect(result.store).toBe("ok");
  expect(result.hits.map((hit) => [hit.kind, hit.id])).toEqual([
    ["show", "show-1"],
    ["flight", "flight-9"],
    ["decision", "dec-1"],
    ["reply", "msg-2"],
    ["message", "msg-1"],
    ["ask", "inv-1"],
  ]);
  expect(result.hitCount).toBe(6);
  const byId = Object.fromEntries(result.hits.map((hit) => [hit.id, hit]));
  expect(byId["inv-1"]).toEqual({
    kind: "ask", id: "inv-1", at: 1_000, actor: "operator",
    snippet: "Ship the orchard migration plan",
    conversationId: "conv-1", invocationId: "inv-1", workId: "work-7",
  });
  expect(byId["msg-2"]).toEqual({
    kind: "reply", id: "msg-2", at: 3_000, actor: "agent-a",
    snippet: "Orchard migration is done and verified",
    conversationId: "conv-1", flightId: "flight-9",
  });
  expect(byId["dec-1"]).toMatchObject({ kind: "decision", at: 4_000, actor: "operator", conversationId: "conv-1", flightId: "flight-9", snippet: "Which orchard rollout door?" });
  expect(byId["flight-9"]).toMatchObject({ actor: "agent-a", flightId: "flight-9", invocationId: "inv-1", conversationId: "conv-1", snippet: "Finished the orchard rollout" });
});

test("requires every term, ignores case, and searches decision answers", () => {
  withStore(seedMixed);

  expect(searchScoutRecords("MIGRATION orchard").hits.map((hit) => hit.id)).toEqual(["msg-2", "inv-1"]);
  expect(searchScoutRecords("staged door").hits.map((hit) => hit.id)).toEqual(["dec-1"]);
  expect(searchScoutRecords("no-such-term").hits).toEqual([]);
});

test("case folding and JSON escaping do not hide literal record text", () => {
  withStore((db) => addInvocation(db, "inv", 'CAFÉ "50%_off" today', 1));
  expect(searchScoutRecords("50%_off").hitCount).toBe(1);
  expect(searchScoutRecords("50%_of_").hitCount).toBe(0);
  expect(["café", '"50%_off"'].map(q => searchScoutRecords(q).hitCount)).toEqual([1, 1]);
});

test("finds a message whether or not its row still holds a second copy of the text", () => {
  withStore((db) => {
    addMessage(db, { id: "msg-old", seq: 1, body: "Copper lantern, older row", at: 1_000, secondCopy: true });
    addMessage(db, { id: "msg-new", seq: 2, body: "Copper lantern, newer row", at: 2_000 });
  });
  expect(searchScoutRecords("copper lantern").hits.map(({ id, snippet }) => [id, snippet])).toEqual([
    ["msg-new", "Copper lantern, newer row"], ["msg-old", "Copper lantern, older row"],
  ]);
});

test("a long pasted query does not overflow the SQLite expression tree", () => {
  const query = Array.from({ length: 1100 }, (_, i) => "word" + i).join(" ");
  withStore((db) => addInvocation(db, "inv", query, 1));
  expect(searchScoutRecords(query).hitCount).toBe(1);
});

test("matches record text, not record structure", () => {
  withStore(seedMixed);

  // "metadata" and "collaborationRecordId" are keys in the stored records.
  expect(searchScoutRecords("metadata").hits).toEqual([]);
  expect(searchScoutRecords("collaborationRecordId").hits).toEqual([]);
});

test("returns the newest records first and stops at the limit", () => {
  withStore((db) => {
    for (let index = 1; index <= 30; index += 1) {
      addMessage(db, { id: `msg-${String(index).padStart(2, "0")}`, seq: index, body: `pear note ${index}`, at: index * 100 });
    }
    addInvocation(db, "inv-new", "pear ask", 2_950);
  });

  const result = searchScoutRecords("pear", { limit: 3 });
  expect(result.hits.map((hit) => hit.id)).toEqual(["msg-30", "inv-new", "msg-29"]);
  expect(result.hitCount).toBe(3);

  expect(searchScoutRecords("pear", { sinceMs: 2_900 }).hits.map((hit) => hit.id)).toEqual(["msg-30", "inv-new", "msg-29"]);
  expect(searchScoutRecords("pear", { kinds: ["ask"] }).hits.map((hit) => hit.id)).toEqual(["inv-new"]);
});

test("keeps paging past records that only match in structure, across equal times", () => {
  // Every record holds the key "metadata"; only the oldest ones say it.
  withStore((db) => {
    for (let index = 1; index <= 180; index += 1) {
      addMessage(db, { id: `msg-${String(index).padStart(3, "0")}`, seq: index, body: index <= 2 ? "about metadata" : "nothing", at: 100 });
      addInvocation(db, `inv-${String(index).padStart(3, "0")}`, index === 1 ? "metadata" : "metadat", 50);
    }
  });
  const queries = spyOn(Database.prototype, "query");
  try {
    expect(searchScoutRecords("metadata").hits.map((hit) => hit.id)).toEqual(["msg-002", "msg-001", "inv-001"]);

    // Asks and shows page on an index. Messages, flights and decisions have
    // none in this order yet, so their pages still sort.
    const pages = [...new Set(queries.mock.calls.map(([sql]) => sql))].filter((sql) => / FROM (?:invocation|show) /.test(sql));
    expect(pages.length).toBeGreaterThan(1);
    const db = new Database(":memory:");
    db.exec(SPINE_SCHEMA_DDL);
    for (const sql of pages) {
      expect(sql).not.toContain("OFFSET");
      assertPlan(db, sql, { allow: sql.includes("(created_at, id) <") ? [] : ["walk"] });
    }
    db.close();
  } finally {
    queries.mockRestore();
  }
});

test("cuts a long record down to a snippet around the match", () => {
  withStore((db) => addMessage(db, { id: "msg-long", seq: 1, body: `${"filler ".repeat(100)}quince marker ${"tail ".repeat(100)}`, at: 1 }));

  const [hit] = searchScoutRecords("quince").hits;
  expect(hit!.snippet).toContain("quince marker");
  expect(hit!.snippet.length).toBeLessThanOrEqual(202);
  expect(hit!.snippet.startsWith("…")).toBe(true);
});

test("a missing store yields no hits and creates nothing", () => {
  expect(searchScoutRecords("orchard")).toEqual({ q: "orchard", source: "records", store: "missing", hitCount: 0, hits: [] });
  expect(readdirSync(root)).toEqual([]);
});

test("an empty store and a store without record tables yield no hits", () => {
  withStore(() => {});
  expect(searchScoutRecords("orchard")).toEqual({ q: "orchard", source: "records", store: "ok", hitCount: 0, hits: [] });
  expect(searchScoutRecords("   ").hits).toEqual([]);

  const bare = join(root, "bare.sqlite");
  const db = openRuntimeSqliteDatabase(bare, { create: true });
  db.exec("CREATE TABLE unrelated (id TEXT)");
  db.close?.();
  expect(searchScoutRecords("orchard", { storePath: bare }).hits).toEqual([]);
});

test("reading does not write to the store", () => {
  withStore(seedMixed);
  const before = readdirSync(join(root, "control")).sort();
  searchScoutRecords("orchard");
  expect(readdirSync(join(root, "control")).sort()).toEqual(before);
});

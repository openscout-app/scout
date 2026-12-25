import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  assertAction,
  assertBudget,
  assertPlan,
  counted,
  cteNames,
  plan,
  planDb,
  type Stat1Row,
} from "./sql-gate.js";

const DDL = [
  `CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX idx_conversations_updated ON conversations (updated_at DESC, id DESC)`,
  `CREATE TABLE messages (
     id TEXT PRIMARY KEY,
     conversation_id TEXT NOT NULL,
     actor_id TEXT,
     created_at INTEGER NOT NULL,
     body TEXT,
     metadata_json TEXT
   )`,
  `CREATE INDEX idx_messages_conversation_created ON messages (conversation_id, created_at DESC, id DESC)`,
];

const verdicts = (db: Database, sql: string): string[] => plan(db, sql).findings.map((finding) => finding.verdict);

let db: Database;

beforeEach(() => {
  db = planDb(DDL);
});

afterEach(() => {
  db.close();
});

function seed(conversations: number, messagesEach: number, bodyBytes = 10): void {
  const putConversation = db.prepare("INSERT INTO conversations (id, title, updated_at) VALUES (?, ?, ?)");
  const putMessage = db.prepare(
    "INSERT INTO messages (id, conversation_id, actor_id, created_at, body, metadata_json) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (let c = 0; c < conversations; c += 1) {
    putConversation.run(`conv_${c}`, `Conversation ${c}`, 1_700_000_000_000 + c);
    for (let m = 0; m < messagesEach; m += 1) {
      putMessage.run(`msg_${c}_${m}`, `conv_${c}`, "actor", 1_700_000_000_000 + m, "b".repeat(bodyBytes), "{}");
    }
  }
}

describe("plan verdicts", () => {
  test("an indexed seek with a LIMIT has no findings", () => {
    const sql = "SELECT id FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 20";
    const result = plan(db, sql, ["conv_1"]);
    expect(result.findings).toEqual([]);
    expect(result.lines.join("\n")).toContain("SEARCH messages USING");
    expect(() => assertPlan(db, sql, { params: ["conv_1"] })).not.toThrow();
  });

  test("a bare SCAN is refused, through an alias too", () => {
    expect(verdicts(db, "SELECT id FROM messages WHERE actor_id = ? LIMIT 5")).toEqual(["scan"]);
    expect(verdicts(db, "SELECT m.id FROM messages AS m WHERE m.actor_id = ? LIMIT 5")).toEqual(["scan"]);
    expect(verdicts(db, "SELECT m.id FROM messages m WHERE m.actor_id = ? LIMIT 5")).toEqual(["scan"]);
    expect(() => assertPlan(db, "SELECT id FROM messages WHERE actor_id = ? LIMIT 5")).toThrow(
      /plan refused: SELECT id FROM messages[\s\S]*\[scan\] SCAN messages[\s\S]*full plan:/,
    );
  });

  test("walk is its own verdict and is refused by default, even with a LIMIT", () => {
    const sql = "SELECT id FROM conversations ORDER BY updated_at DESC, id DESC LIMIT 20";
    expect(plan(db, sql).findings).toEqual([
      { verdict: "walk", detail: "SCAN conversations USING COVERING INDEX idx_conversations_updated" },
    ]);
    expect(() => assertPlan(db, sql)).toThrow(/\[walk\] SCAN conversations USING COVERING INDEX/);
    // Allowing a scan does not allow a walk.
    expect(() => assertPlan(db, sql, { allow: ["scan"] })).toThrow(/\[walk\]/);
  });

  test("an allowed walk passes only with a LIMIT", () => {
    const paged = "SELECT id FROM conversations ORDER BY updated_at DESC, id DESC LIMIT 20";
    const whole = "SELECT id FROM conversations ORDER BY updated_at DESC, id DESC";
    expect(() => assertPlan(db, paged, { allow: ["walk"] })).not.toThrow();
    expect(() => assertPlan(db, whole, { allow: ["walk", "unbounded"] })).toThrow(
      /\[walk\] SCAN conversations USING COVERING INDEX idx_conversations_updated \(an allowed walk still needs a LIMIT\)/,
    );
    // A LIMIT inside a string literal or a comment is not a LIMIT.
    expect(() =>
      assertPlan(db, `${whole} -- LIMIT 5`, { allow: ["walk", "unbounded"] })).toThrow(/still needs a LIMIT/);
    expect(() =>
      assertPlan(db, "SELECT id, 'LIMIT' AS word FROM conversations ORDER BY updated_at DESC, id DESC", {
        allow: ["walk", "unbounded"],
      })).toThrow(/still needs a LIMIT/);
  });

  test("USE TEMP B-TREE is a sort", () => {
    const sql = "SELECT id FROM messages WHERE conversation_id = ? ORDER BY body LIMIT 10";
    expect(verdicts(db, sql)).toEqual(["sort"]);
    expect(() => assertPlan(db, sql)).toThrow(/\[sort\] USE TEMP B-TREE FOR ORDER BY/);
    expect(() => assertPlan(db, sql, { allow: ["sort"] })).not.toThrow();
  });

  test("AUTOMATIC INDEX is an autoindex", () => {
    // Production-sized stats make the planner build an index for the unindexed join.
    const stat1: Stat1Row[] = [
      ["messages", "idx_messages_conversation_created", "500000 50 1 1"],
      ["messages", "sqlite_autoindex_messages_1", "500000 1"],
      ["conversations", "idx_conversations_updated", "10000 1 1"],
      ["conversations", "sqlite_autoindex_conversations_1", "10000 1"],
    ];
    const sized = planDb(DDL, stat1);
    try {
      const sql = "SELECT c.id FROM conversations c JOIN messages m ON m.body = c.title LIMIT 5";
      const found = plan(sized, sql).findings;
      expect(found.map((finding) => finding.verdict)).toContain("autoindex");
      expect(found.find((finding) => finding.verdict === "autoindex")!.detail).toMatch(/AUTOMATIC .*INDEX/);
      expect(() => assertPlan(sized, sql)).toThrow(/\[autoindex\]/);
    } finally {
      sized.close();
    }
  });

  test("a read with no LIMIT and no equality key is unbounded", () => {
    const ranged = "SELECT id FROM messages WHERE conversation_id >= ? AND conversation_id != ?";
    expect(verdicts(db, ranged)).toEqual(["unbounded"]);
    expect(() => assertPlan(db, ranged)).toThrow(/\[unbounded\] no LIMIT and no equality key: unbounded read/);
    expect(() => assertPlan(db, ranged, { allow: ["unbounded"] })).not.toThrow();

    // Equality on a bound key, a LIMIT, or a bound id list each bound the read.
    expect(verdicts(db, "SELECT id FROM messages WHERE conversation_id = ?")).toEqual([]);
    expect(verdicts(db, "SELECT id FROM messages WHERE conversation_id = :conversation")).toEqual([]);
    expect(verdicts(db, `${ranged} LIMIT 10`)).toEqual([]);
    expect(verdicts(db, "SELECT body FROM messages WHERE id IN (SELECT value FROM json_each(?))")).toEqual([]);
    // Writes are not reads.
    expect(verdicts(db, "DELETE FROM messages WHERE created_at < 0")).not.toContain("unbounded");
  });

  test("planDb loads recorded sqlite_stat1 rows into an empty database", () => {
    const sized = planDb(DDL, [["messages", "idx_messages_conversation_created", "500000 50 1 1"]]);
    try {
      expect(sized.query("SELECT tbl, idx, stat FROM sqlite_stat1").all()).toEqual([
        { tbl: "messages", idx: "idx_messages_conversation_created", stat: "500000 50 1 1" },
      ]);
      expect(sized.query("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 0 });
    } finally {
      sized.close();
    }
  });
});

describe("CTE names", () => {
  test("parses every name a WITH clause declares", () => {
    expect([...cteNames(`
      WITH RECURSIVE page (id, n) AS (SELECT 1, 2),
           "recent" AS MATERIALIZED (SELECT 1),
           tail AS NOT MATERIALIZED (SELECT ', fake AS (' AS text)
      SELECT a, b AS c FROM page -- , commented AS (
    `)]).toEqual(["page", "recent", "tail"]);
    expect(cteNames("SELECT id, title AS name FROM conversations").size).toBe(0);
  });

  test("a scan of a CTE's output is not charged to a base table", () => {
    // The CTE is named like a base table that it does not read.
    const sql = `WITH conversations AS MATERIALIZED (
                   SELECT id FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 5
                 )
                 SELECT id FROM conversations`;
    const result = plan(db, sql);
    expect(result.lines).toContain("SCAN conversations");
    expect(result.findings).toEqual([]);
  });

  test("an alias of a CTE is the CTE, and an alias of a base table is the table", () => {
    const viaCte = `WITH conversations AS MATERIALIZED (
                      SELECT id FROM messages WHERE conversation_id = ? LIMIT 5
                    )
                    SELECT page.id FROM conversations AS page`;
    expect(plan(db, viaCte).lines).toContain("SCAN page");
    expect(plan(db, viaCte).findings).toEqual([]);

    const viaTable = "SELECT page.id FROM conversations AS page WHERE page.title = ? LIMIT 5";
    expect(plan(db, viaTable).findings).toEqual([{ verdict: "scan", detail: "SCAN page" }]);
  });

  test("a schema-qualified name still reaches the base table a CTE shadows", () => {
    const sql = `WITH messages AS MATERIALIZED (SELECT id FROM main.messages WHERE actor_id = ? LIMIT 5)
                 SELECT id FROM messages`;
    const result = plan(db, sql);
    expect(result.lines).toContain("SCAN messages");
    expect(result.findings).toEqual([{ verdict: "scan", detail: "SCAN main.messages" }]);
  });

  test("a scan inside a CTE body is still charged to its base table", () => {
    const sql = `WITH counts AS (SELECT conversation_id, count(*) AS n FROM messages GROUP BY conversation_id)
                 SELECT conversation_id, n FROM counts LIMIT 10`;
    expect(plan(db, sql).findings).toEqual([
      { verdict: "walk", detail: "SCAN messages USING COVERING INDEX idx_messages_conversation_created" },
    ]);
  });

  test("a recursive CTE and a subquery alias are not base scans", () => {
    expect(plan(db, `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5)
                     SELECT i FROM n LIMIT 5`).findings).toEqual([]);
    expect(plan(db, `SELECT s.id FROM (SELECT id FROM messages WHERE conversation_id = ? LIMIT 5) AS s
                     LIMIT 5`).findings).toEqual([]);
  });
});

describe("counted work", () => {
  const countPerConversation = (database: Database): number[] => {
    const ids = database.query("SELECT id FROM conversations ORDER BY updated_at DESC, id DESC LIMIT 50").all() as {
      id: string;
    }[];
    const count = database.prepare("SELECT count(*) AS n FROM messages WHERE conversation_id = ?");
    return ids.map((row) => (count.get(row.id) as { n: number }).n);
  };
  const countInOneStatement = (database: Database): number[] =>
    (database
      .query(
        `SELECT (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id) AS n
           FROM conversations c ORDER BY c.updated_at DESC, c.id DESC LIMIT 50`,
      )
      .all() as { n: number }[]).map((row) => row.n);

  test("counts statements, rows and bytes for all, get, values, iterate, run and exec", () => {
    seed(3, 2);
    const { tally } = counted(db, () => {
      db.query("SELECT id FROM conversations WHERE id = ?").all("conv_0");
      db.query("SELECT id FROM conversations WHERE id = ?").get("conv_missing");
      db.prepare("SELECT id, body FROM messages WHERE conversation_id = ?").values("conv_1");
      for (const _row of db.query("SELECT id FROM messages WHERE conversation_id = ?").iterate("conv_2")) void _row;
      db.prepare("UPDATE conversations SET title = ? WHERE id = ?").run("renamed", "conv_0");
      db.run("UPDATE conversations SET title = ? WHERE id = ?", ["again", "conv_0"]);
      db.exec("UPDATE conversations SET title = 'exec' WHERE id = 'conv_0'");
    });
    expect(tally.statements).toBe(7);
    expect(tally.rows).toBe(1 + 0 + 2 + 2);
    // all: "conv_0" (6); values: 2 x ("msg_1_N" (7) + 10-byte body); iterate: 2 x "msg_2_N" (7).
    expect(tally.bytes).toBe(6 + 2 * 17 + 2 * 7);
    expect(tally.sql.get("SELECT id FROM conversations WHERE id = ?")).toEqual({ runs: 2, params: ["conv_missing"] });
  });

  test("restores the database and leaves cached statements untouched", () => {
    seed(1, 1);
    const cached = db.query("SELECT id FROM conversations WHERE id = ?");
    const first = counted(db, () => db.query("SELECT id FROM conversations WHERE id = ?").all("conv_0"));
    expect(first.tally.statements).toBe(1);
    expect(Object.hasOwn(db, "query")).toBe(false);
    expect(Object.hasOwn(db, "prepare")).toBe(false);
    expect(db.query("SELECT id FROM conversations WHERE id = ?")).toBe(cached);
    // A statement used outside counted() is not tallied, and a second run starts from zero.
    cached.all("conv_0");
    const second = counted(db, () => db.query("SELECT id FROM conversations WHERE id = ?").all("conv_0"));
    expect(first.tally.statements).toBe(1);
    expect(second.tally.statements).toBe(1);

    expect(() => counted(db, () => { throw new Error("work failed"); })).toThrow("work failed");
    expect(Object.hasOwn(db, "query")).toBe(false);
    expect(() => counted(db, async () => 1)).toThrow(/synchronous work/);
  });

  test("N+1: the statement budget refuses a statement per row and names it", () => {
    seed(50, 2);
    const { result, tally } = counted(db, () => countPerConversation(db));
    expect(result).toHaveLength(50);
    expect(tally.statements).toBe(51);
    expect(() => assertBudget(tally, { statements: 3 })).toThrow(
      /over budget: statements 51 > 3\nmost repeated \(50x\): SELECT count\(\*\) AS n FROM messages WHERE conversation_id = \?/,
    );
    expect(() => assertAction(db, () => countPerConversation(db), { statements: 3 }, ["walk"])).toThrow(
      /statements 51 > 3/,
    );
    expect(assertAction(db, () => countInOneStatement(db), { statements: 1, rows: 50 }, ["walk"])).toHaveLength(50);
  });

  test("the statement count does not grow with the rows", () => {
    seed(50, 1);
    const small = counted(db, () => countInOneStatement(db)).tally.statements;
    db.exec("DELETE FROM messages; DELETE FROM conversations");
    seed(150, 1);
    expect(counted(db, () => countInOneStatement(db)).tally.statements).toBe(small);
    expect(counted(db, () => countPerConversation(db)).tally.statements).toBe(51);
  });

  test("row budget", () => {
    seed(1, 40);
    const read = () =>
      db.query("SELECT id FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 100")
        .all("conv_0");
    expect(() => assertAction(db, read, { statements: 1, rows: 25 })).toThrow(/over budget: rows 40 > 25/);
    expect(assertAction(db, read, { statements: 1, rows: 40 })).toHaveLength(40);
  });

  test("byte budget", () => {
    seed(1, 10, 4096);
    const fat = () =>
      db.query("SELECT id, body FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 10")
        .all("conv_0");
    const lean = () =>
      db.query("SELECT id FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 10")
        .all("conv_0");
    expect(() => assertAction(db, fat, { rows: 10, bytes: 8192 })).toThrow(/over budget: bytes 41\d\d\d > 8192/);
    expect(assertAction(db, lean, { rows: 10, bytes: 8192 })).toHaveLength(10);
  });

  test("assertAction checks the plan of each read with the bindings it ran with", () => {
    seed(2, 2);
    const byActor = () => db.query("SELECT id FROM messages WHERE actor_id = ? LIMIT 5").all("actor");
    expect(() => assertAction(db, byActor, { statements: 1 })).toThrow(/\[scan\] SCAN messages/);
    // The same function, called once per shape of its dynamic WHERE.
    const follow = (key: "id" | "actor_id", value: string) =>
      db.query(`SELECT id FROM messages WHERE ${key} = ? LIMIT 1`).get(value);
    expect(assertAction(db, () => follow("id", "msg_0_0"), { statements: 1, rows: 1 })).toEqual({ id: "msg_0_0" });
    expect(() => assertAction(db, () => follow("actor_id", "actor"), { statements: 1, rows: 1 })).toThrow(/\[scan\]/);
  });
});

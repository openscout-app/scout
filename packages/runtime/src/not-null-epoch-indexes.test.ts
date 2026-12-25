import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { CONTROL_PLANE_INDEX_DDL } from "./control-plane-index-ddl.generated.js";
import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import { assertPlan, plan } from "./sql-gate.js";

/** Epoch milliseconds as a NOT NULL column folds: no `IS NULL` arm. */
const notNullEpochMs = (column: string): string =>
  `CASE WHEN CAST(${column} AS REAL) < 1000000000000 THEN CAST(CAST(${column} AS REAL) * 1000 AS INTEGER) ELSE CAST(${column} AS INTEGER) END`;

/** Epoch milliseconds as pairing's `sqlTimestampMsExpression` renders it. */
const epochMs = (column: string): string => `CASE
    WHEN ${column} IS NULL THEN NULL
    WHEN CAST(${column} AS REAL) < 1000000000000
      THEN CAST(CAST(${column} AS REAL) * 1000 AS INTEGER)
    ELSE CAST(${column} AS INTEGER)
  END`;

function migrated(): Database {
  const database = new Database(":memory:");
  migrateControlPlaneDatabaseSchema(database);
  return database;
}

function planText(database: Database, sql: string, params: unknown[]): string {
  return plan(database, sql, params).lines.join(" | ");
}

describe("NOT NULL epoch indexes", () => {
  const cases = [
    { table: "messages", column: "created_at", index: "idx_messages_epoch_seek_id" },
    { table: "delivery_attempts", column: "created_at", index: "idx_delivery_attempts_epoch_seek_id" },
    { table: "scout_dispatches", column: "dispatched_at", index: "idx_dispatches_epoch_seek_id" },
  ] as const;

  for (const { table, column, index } of cases) {
    test(`a normalized range on ${table}.${column} seeks ${index}`, () => {
      const database = migrated();
      const ms = notNullEpochMs(`t.${column}`);
      const sql = `SELECT t.id FROM ${table} t WHERE ${ms} >= ? ORDER BY ${ms} DESC, t.id LIMIT 50`;
      assertPlan(database, sql, { params: [Date.now() - 60_000] });
      expect(planText(database, sql, [0])).toContain(`SEARCH t USING COVERING INDEX ${index} (<expr>>?)`);
      database.close();
    });

    test(`the same range written with the IS NULL arm cannot seek ${table}`, () => {
      // Why the fold-free index exists: SQLite folds the arm out of WHERE.
      const database = migrated();
      const ms = epochMs(`t.${column}`);
      const sql = `SELECT t.id FROM ${table} t WHERE ${ms} >= ? ORDER BY ${ms} DESC, t.id LIMIT 50`;
      expect(planText(database, sql, [0])).not.toContain("SEARCH t");
      database.close();
    });
  }

  test("a page ordered by the folded form walks its index and stops at its LIMIT", () => {
    const database = migrated();
    for (const { table, column, index } of cases) {
      const sql = `SELECT t.id FROM ${table} t ORDER BY ${notNullEpochMs(`t.${column}`)} DESC, t.id LIMIT 50`;
      assertPlan(database, sql, { allow: ["walk"] });
      expect(planText(database, sql, [])).toBe(`SCAN t USING COVERING INDEX ${index}`);
    }
    database.close();
  });
});

describe("superseded IS NULL epoch indexes", () => {
  const DROPPED = ["idx_messages_epoch_id", "idx_delivery_attempts_epoch_id"];
  const epochIndexes = (database: Database): string[] =>
    (database.query("SELECT name FROM sqlite_schema WHERE type = 'index' AND name GLOB 'idx_*_epoch_id' ORDER BY name").all() as Array<{ name: string }>)
      .map((row) => row.name);

  test("an upgrade drops them from a store that has them, and a new store never gets them", () => {
    const database = migrated();
    const fresh = epochIndexes(database);
    for (const name of DROPPED) expect(fresh).not.toContain(name);

    // The store as the previous release left it: both indexes, and no 0044 in the ledger.
    database.exec(`CREATE INDEX idx_messages_epoch_id ON messages (${epochMs("created_at")} DESC, id)`);
    database.exec(`CREATE INDEX idx_delivery_attempts_epoch_id ON delivery_attempts (${epochMs("created_at")} DESC, id)`);
    database.exec("DELETE FROM __drizzle_migrations WHERE created_at = (SELECT MAX(created_at) FROM __drizzle_migrations)");
    migrateControlPlaneDatabaseSchema(database);
    expect(epochIndexes(database)).toEqual(fresh);
    database.close();
  });

  test("mirrors stop receiving them through CONTROL_PLANE_INDEX_DDL", () => {
    for (const name of DROPPED) {
      expect(CONTROL_PLANE_INDEX_DDL.some((sql) => sql.includes(name))).toBe(false);
    }
  });

  test("idx_dispatches_epoch_id stays while the web task list orders undelivered asks by it", () => {
    // packages/web/server/db/asks.ts in the apps repository, readDispatches.
    // Without the index this page scans and sorts every dispatch.
    const database = migrated();
    const sql = `SELECT sd.id, ${epochMs("sd.dispatched_at")} AS at FROM scout_dispatches sd
      WHERE sd.invocation_id IS NULL ORDER BY at DESC, sd.id DESC LIMIT 50`;
    expect(planText(database, sql, [])).toStartWith("SCAN sd USING INDEX idx_dispatches_epoch_id");
    database.close();
  });
});

describe("flight activity index", () => {
  // The default page of pairing's queryFlights (packages/pairing/src/db/runs.ts).
  const QUERY_FLIGHTS_SQL = `SELECT
    inv.flight_id AS id,
    inv.id AS invocation_id,
    inv.message_id,
    inv.target_agent_id,
    ac.display_name AS agent_name,
    inv.conversation_id,
    inv.collaboration_record_id,
    inv.state,
    inv.summary,
    inv.flight_metadata_json,
    json_extract(inv.flight_metadata_json, '$.dispatchOutcome.status') AS dispatch_outcome_status,
    ${epochMs("inv.started_at")} AS started_at,
    ${epochMs("inv.completed_at")} AS completed_at
  FROM invocations inv
  LEFT JOIN actors ac ON ac.id = inv.target_agent_id
  WHERE inv.flight_id IS NOT NULL
  ORDER BY COALESCE(${epochMs("inv.started_at")}, ${epochMs("inv.created_at")}, 0) DESC
  LIMIT 100`;

  test("the newest-first flight page walks the partial index and stops at its LIMIT", () => {
    const database = migrated();
    assertPlan(database, QUERY_FLIGHTS_SQL, { allow: ["walk"] });
    const detail = planText(database, QUERY_FLIGHTS_SQL, []);
    expect(detail).toContain("SCAN inv USING INDEX idx_invocations_flight_activity");
    expect(detail).not.toContain("TEMP B-TREE");
    database.close();
  });

  test("the index covers only invocations with a flight", () => {
    const database = migrated();
    const row = database
      .query("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'idx_invocations_flight_activity'")
      .get() as { sql: string } | null;
    expect(row?.sql).toEndWith("WHERE flight_id IS NOT NULL");
    database.close();
  });
});

test("mirrors receive the new indexes through CONTROL_PLANE_INDEX_DDL", () => {
  for (const name of [
    "idx_messages_epoch_seek_id",
    "idx_delivery_attempts_epoch_seek_id",
    "idx_dispatches_epoch_seek_id",
    "idx_invocations_flight_activity",
  ]) {
    expect(CONTROL_PLANE_INDEX_DDL.some((sql) => sql.includes(` ${name} `))).toBe(true);
  }
});

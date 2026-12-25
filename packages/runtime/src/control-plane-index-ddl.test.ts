import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import {
  CONTROL_PLANE_INDEX_DDL,
  CONTROL_PLANE_SQLITE_SCHEMA,
  applyControlPlaneIndexDdl,
  controlPlaneIndexDdlTable,
  readControlPlaneIndexDdl,
} from "./schema.js";

function indexNames(database: Database, table?: string): string[] {
  const rows = database
    .query("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name")
    .all() as Array<{ name: string; tbl_name: string }>;
  return rows.filter((row) => table === undefined || row.tbl_name === table).map((row) => row.name);
}

describe("CONTROL_PLANE_INDEX_DDL", () => {
  test("matches the index set of a freshly migrated control-plane database", () => {
    const database = new Database(":memory:");
    try {
      migrateControlPlaneDatabaseSchema(database);
      const migrated = readControlPlaneIndexDdl(database);
      expect(migrated.length).toBeGreaterThan(100);
      // On drift: bun run --cwd packages/runtime db:index-ddl
      expect([...CONTROL_PLANE_INDEX_DDL]).toEqual(migrated);
    } finally {
      database.close();
    }
  });

  test("gives a schema-string database the migration-only indexes", () => {
    const database = new Database(":memory:");
    const migrated = new Database(":memory:");
    try {
      database.exec(CONTROL_PLANE_SQLITE_SCHEMA);
      // The gap this export closes: the schema string alone leaves these out.
      expect(indexNames(database)).not.toContain("idx_invocations_flight_id");
      expect(indexNames(database)).not.toContain("idx_runtime_session_aliases_agent");

      const { applied, skipped } = applyControlPlaneIndexDdl(database);
      expect(applied + skipped.length).toBe(CONTROL_PLANE_INDEX_DDL.length);
      expect(indexNames(database)).toContain("idx_invocations_flight_id");
      expect(indexNames(database)).toContain("idx_runtime_session_aliases_agent");

      // Every table the database carries now has exactly core's indexes.
      migrateControlPlaneDatabaseSchema(migrated);
      const tables = (database.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>).map((row) => row.name);
      for (const table of tables) {
        expect({ table, indexes: indexNames(database, table) }).toEqual({ table, indexes: indexNames(migrated, table) });
      }
      // Only indexes on tables this database does not carry were skipped.
      for (const ddl of skipped) expect(tables).not.toContain(controlPlaneIndexDdlTable(ddl));

      // Re-running is a no-op.
      expect(() => applyControlPlaneIndexDdl(database)).not.toThrow();
    } finally {
      database.close();
      migrated.close();
    }
  });
});

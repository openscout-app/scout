/**
 * The control-plane index set after every migration has run.
 *
 * `CONTROL_PLANE_SQLITE_SCHEMA` alone does not create every index: some exist
 * only in the managed migrations or the imperative repair array, because their
 * columns can be absent on legacy tables when the raw schema runs. A store
 * that builds fresh tables from the schema string (a read mirror, a planning
 * database) applies this set afterwards to get the indexes core really has.
 *
 * The list is generated: `bun run --cwd packages/runtime db:index-ddl`.
 * `control-plane-index-ddl.test.ts` fails when it drifts from a migrated
 * database.
 */
import { CONTROL_PLANE_INDEX_DDL } from "./control-plane-index-ddl.generated.js";

export { CONTROL_PLANE_INDEX_DDL };

type IndexDdlDatabase = {
  exec(sql: string): unknown;
  query(sql: string): { all(...params: never[]): unknown[] };
};

/** Read a database's declared indexes as normalized, re-runnable DDL, sorted by index name. */
export function readControlPlaneIndexDdl(database: IndexDdlDatabase): string[] {
  const rows = database
    .query("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name")
    .all() as Array<{ sql: string }>;
  return rows.map((row) =>
    row.sql
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS )/i, "CREATE $1INDEX IF NOT EXISTS "),
  );
}

/** The table an index statement from `CONTROL_PLANE_INDEX_DDL` is declared on. */
export function controlPlaneIndexDdlTable(ddl: string): string {
  const match = /\sON\s+[`"]?(\w+)[`"]?\s*\(/i.exec(ddl);
  if (!match) throw new Error(`Cannot read the table of index statement: ${ddl}`);
  return match[1]!;
}

/**
 * Apply `CONTROL_PLANE_INDEX_DDL` to a database built from the schema string.
 * Indexes on tables the database does not carry are skipped and returned, so a
 * store with a subset of the tables still gets every index it can hold.
 */
export function applyControlPlaneIndexDdl(database: IndexDdlDatabase): { applied: number; skipped: string[] } {
  const tables = new Set(
    (database.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((row) => row.name),
  );
  const skipped: string[] = [];
  let applied = 0;
  for (const ddl of CONTROL_PLANE_INDEX_DDL) {
    if (!tables.has(controlPlaneIndexDdlTable(ddl))) {
      skipped.push(ddl);
      continue;
    }
    database.exec(ddl);
    applied += 1;
  }
  return { applied, skipped };
}

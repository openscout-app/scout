import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";

/** One table or index and the bytes its pages take. */
export type SqliteTableSize = {
  name: string;
  /** The table an index belongs to; the name itself for a table. */
  table: string;
  kind: "table" | "index";
  bytes: number;
};

export type SqliteTableSizeReport = {
  path: string;
  exists: boolean;
  pageSize: number;
  pageCount: number;
  /** Free pages: what incremental vacuum can still hand back. */
  freelistBytes: number;
  /** `PRAGMA auto_vacuum`; 2 lets the runtime return free pages while it runs. */
  autoVacuum: "none" | "full" | "incremental";
  /** Bytes in the `-wal` file beside it. */
  walBytes: number;
  totalBytes: number;
  /** The steady-state size one store should hold, and whether the file is under it. */
  targetBytes: number;
  withinTarget: boolean;
  /** Largest b-trees first: tables and indexes each count on their own. */
  objects: SqliteTableSize[];
  /** Largest tables first, each with its indexes added in. */
  tables: Array<{ table: string; bytes: number; indexBytes: number }>;
  error?: string;
};

/** Steady-state size of one runtime store. */
export const SQLITE_STORE_TARGET_BYTES = 200 * 1024 * 1024;

export const SQLITE_TABLE_SIZES_SQL = `SELECT d.name AS name, COALESCE(m.tbl_name, d.name) AS tbl,
  COALESCE(m.type, 'table') AS type, d.pgsize AS bytes
FROM dbstat AS d LEFT JOIN sqlite_schema AS m ON m.name = d.name
WHERE d.aggregate = TRUE`;

/**
 * Bytes per table and index of one SQLite file, through the `dbstat` virtual
 * table on a read-only connection. dbstat reads every page, about a second
 * per few hundred megabytes, so call it from a CLI or diagnostics process,
 * never on the runtime's event loop. WAL readers do not block the writer.
 */
export function measureSqliteTableSizes(path: string, options: { limit?: number; targetBytes?: number } = {}): SqliteTableSizeReport {
  const limit = Math.max(1, Math.floor(options.limit ?? 15));
  const targetBytes = options.targetBytes ?? SQLITE_STORE_TARGET_BYTES;
  const empty: SqliteTableSizeReport = {
    path, exists: existsSync(path), pageSize: 0, pageCount: 0, freelistBytes: 0, autoVacuum: "none", walBytes: 0,
    totalBytes: 0, targetBytes, withinTarget: true, objects: [], tables: [],
  };
  if (!empty.exists) return empty;
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as typeof import("bun:sqlite");
  let db: InstanceType<typeof Database> | null = null;
  try {
    db = new Database(path, { readonly: true, create: false });
    db.exec("PRAGMA busy_timeout = 1000");
    const pageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 0;
    const pageCount = db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count ?? 0;
    const freelist = db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()?.freelist_count ?? 0;
    const autoVacuum = db.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get()?.auto_vacuum ?? 0;
    const rows = db.query<{ name: string; tbl: string; type: string; bytes: number }, []>(SQLITE_TABLE_SIZES_SQL).all();
    const objects: SqliteTableSize[] = rows
      .map((row) => ({ name: row.name, table: row.tbl, kind: row.type === "index" ? "index" as const : "table" as const, bytes: row.bytes }))
      .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
    const byTable = new Map<string, { table: string; bytes: number; indexBytes: number }>();
    for (const object of objects) {
      const entry = byTable.get(object.table) ?? { table: object.table, bytes: 0, indexBytes: 0 };
      entry.bytes += object.bytes;
      if (object.kind === "index") entry.indexBytes += object.bytes;
      byTable.set(object.table, entry);
    }
    return {
      ...empty,
      pageSize,
      pageCount,
      freelistBytes: freelist * pageSize,
      autoVacuum: autoVacuum === 2 ? "incremental" : autoVacuum === 1 ? "full" : "none",
      walBytes: statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0,
      totalBytes: pageCount * pageSize,
      withinTarget: pageCount * pageSize <= targetBytes,
      objects: objects.slice(0, limit),
      tables: [...byTable.values()].sort((a, b) => b.bytes - a.bytes || a.table.localeCompare(b.table)).slice(0, limit),
    };
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : String(error) };
  } finally {
    db?.close();
  }
}

/**
 * SQLite EXPLAIN QUERY PLAN verifier enforcing the Hard Kernel zero-full-scan
 * invariant on every indexed read path.
 */
import type { Database } from "bun:sqlite";

export type SpineSqlParam = string | number | bigint | boolean | null | Uint8Array;

export interface ExplainedQuery {
  name: string;
  sql: string;
  params: readonly SpineSqlParam[];
}

export interface QueryPlanViolation {
  kind: "full_table_scan" | "temp_btree_sort" | "autoindex";
  detail: string;
}

export interface QueryPlanInspection {
  name: string;
  sql: string;
  details: string[];
  violations: QueryPlanViolation[];
  passed: boolean;
}

export interface QueryPlanAuditReport {
  passed: boolean;
  checkedCount: number;
  violationCount: number;
  inspections: QueryPlanInspection[];
}

interface ExplainRow {
  id: number;
  parent: number;
  notused: number;
  detail: string;
}

interface VdbeRow {
  addr: number;
  opcode: string;
  p1: number;
  p2: number;
  p3: number;
  p4: string | null;
}

interface SchemaRootRow {
  type: "table" | "index";
  name: string;
  tbl_name: string;
  rootpage: number;
}

interface SchemaCatalog {
  rootsByPage: Map<number, SchemaRootRow>;
  indexNames: Set<string>;
}

function loadSchemaCatalog(db: Database): SchemaCatalog {
  const rows = db
    .query<SchemaRootRow>(
      "SELECT type, name, tbl_name, rootpage FROM sqlite_master WHERE type IN ('table', 'index') AND rootpage > 0",
    )
    .all();
  const rootsByPage = new Map<number, SchemaRootRow>();
  const indexNames = new Set<string>();
  for (const row of rows) {
    rootsByPage.set(row.rootpage, row);
    if (row.type === "index") {
      indexNames.add(row.name.toLowerCase());
    }
  }
  return { rootsByPage, indexNames };
}

const INDEXED_SEEK_OPCODES = new Set(["SeekGE", "SeekLE", "SeekGT", "SeekLT", "SeekRowid"]);

/**
 * Inspect SQLite VDBE bytecode (`EXPLAIN <sql>`) to catch full table scans
 * regardless of quoted table aliases (e.g. `AS "constant row"` or
 * `AS "m USING INDEX fake"`).
 *
 * Any `OpenRead` on a base table rootpage (`sqlite_master.type = 'table'`)
 * driven by `Rewind` or `Last` without an indexed seek opcode on that cursor
 * is a genuine full table scan.
 */
function detectVdbeTableScans(
  db: Database,
  query: ExplainedQuery,
  catalog: SchemaCatalog,
): QueryPlanViolation[] {
  const rows = db.query<VdbeRow>(`EXPLAIN ${query.sql}`).all(...query.params);
  const cursorRoot = new Map<number, SchemaRootRow>();
  const soughtCursors = new Set<number>();
  const scannedCursors = new Map<number, string>();

  for (const row of rows) {
    if (row.opcode === "OpenRead") {
      const schemaEntry = catalog.rootsByPage.get(row.p2);
      if (schemaEntry) {
        cursorRoot.set(row.p1, schemaEntry);
      }
    } else if (INDEXED_SEEK_OPCODES.has(row.opcode)) {
      soughtCursors.add(row.p1);
    } else if (row.opcode === "Rewind" || row.opcode === "Last") {
      if (!scannedCursors.has(row.p1)) {
        scannedCursors.set(row.p1, row.opcode);
      }
    }
  }

  const violations: QueryPlanViolation[] = [];
  for (const [cursor, opcode] of scannedCursors) {
    const entry = cursorRoot.get(cursor);
    if (entry && entry.type === "table" && !soughtCursors.has(cursor)) {
      violations.push({
        kind: "full_table_scan",
        detail: `VDBE ${opcode} on table '${entry.name}' (rootpage ${entry.rootpage}) without indexed seek`,
      });
    }
  }
  return violations;
}

/**
 * Classify a single SQLite EXPLAIN QUERY PLAN `detail` string.
 *
 * Allowed indexed patterns:
 * - `SEARCH <table> USING INDEX <realIndex> ...`
 * - `SEARCH <table> USING COVERING INDEX <realIndex> ...`
 * - `SEARCH <table> USING PRIMARY KEY ...`
 * - `SEARCH <table> USING INTEGER PRIMARY KEY ...`
 * - `SCAN <table> USING [COVERING] INDEX <realIndex>` (verified against `sqlite_master` + VDBE)
 *
 * Forbidden patterns:
 * - Bare `SCAN <table>` (with no real index or primary key)
 * - `USE TEMP B-TREE FOR ORDER BY` / `USE TEMP B-TREE FOR GROUP BY`
 * - `AUTOMATIC COVERING INDEX` / `AUTOMATIC PARTIAL COVERING INDEX` (unindexed lookup)
 */
export function detectQueryPlanViolations(
  detail: string,
  knownIndexNames?: ReadonlySet<string>,
): QueryPlanViolation[] {
  const violations: QueryPlanViolation[] = [];
  const trimmed = detail.trim();

  if (/\bUSE TEMP B-TREE\b/i.test(trimmed)) {
    violations.push({
      kind: "temp_btree_sort",
      detail: trimmed,
    });
  }

  if (/\bAUTOMATIC\b.*\bINDEX\b/i.test(trimmed)) {
    violations.push({
      kind: "autoindex",
      detail: trimmed,
    });
  }

  // Detect table scans that do not traverse a real declared index or primary key.
  if (/^SCAN\s+/i.test(trimmed)) {
    const indexMatch = /\bUSING\s+(?:COVERING\s+)?INDEX\s+([^\s(]+)/i.exec(trimmed);
    const hasRealIndex =
      indexMatch !== null
      && (knownIndexNames === undefined || knownIndexNames.has(indexMatch[1]!.toLowerCase()));
    const usesPrimaryKey = /\bUSING\s+(?:INTEGER\s+)?PRIMARY\s+KEY\b/i.test(trimmed);
    const isExactConstantRow = /^SCAN\s+CONSTANT\s+ROW$/i.test(trimmed);
    if (!hasRealIndex && !usesPrimaryKey && !isExactConstantRow) {
      violations.push({
        kind: "full_table_scan",
        detail: trimmed,
      });
    }
  }

  return violations;
}

export function inspectQueryPlan(db: Database, query: ExplainedQuery): QueryPlanInspection {
  const catalog = loadSchemaCatalog(db);
  const stmt = db.query<ExplainRow>(`EXPLAIN QUERY PLAN ${query.sql}`);
  const rows = stmt.all(...query.params);
  const details = rows.map((row) => String(row.detail));
  const eqpViolations = details.flatMap((detail) =>
    detectQueryPlanViolations(detail, catalog.indexNames),
  );
  const vdbeViolations = detectVdbeTableScans(db, query, catalog);
  const violations = [...eqpViolations, ...vdbeViolations];
  return {
    name: query.name,
    sql: query.sql,
    details,
    violations,
    passed: violations.length === 0,
  };
}

export function auditQueryPlans(db: Database, queries: readonly ExplainedQuery[]): QueryPlanAuditReport {
  const inspections = queries.map((query) => inspectQueryPlan(db, query));
  const violationCount = inspections.reduce((sum, item) => sum + item.violations.length, 0);
  return {
    passed: violationCount === 0,
    checkedCount: inspections.length,
    violationCount,
    inspections,
  };
}

export function assertZeroFullScans(db: Database, queries: readonly ExplainedQuery[]): QueryPlanAuditReport {
  const report = auditQueryPlans(db, queries);
  if (!report.passed) {
    const summary = report.inspections
      .filter((item) => !item.passed)
      .map((item) =>
        `${item.name}: ${item.violations.map((v) => `[${v.kind}] ${v.detail}`).join("; ")}`,
      )
      .join("\n");
    throw new Error(`EXPLAIN QUERY PLAN zero-full-scan assertion failed:\n${summary}`);
  }
  return report;
}

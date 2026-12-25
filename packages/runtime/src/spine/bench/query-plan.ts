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
  /**
   * This query has argued for reading a whole index in order
   * (`SCAN ... USING [COVERING] INDEX`). Honored only when the SQL has a `LIMIT`.
   */
  allowWalk?: boolean;
}

export interface QueryPlanViolation {
  kind: "full_table_scan" | "index_walk" | "temp_btree_sort" | "autoindex";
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

interface DatabaseListRow {
  seq: number;
  name: string;
  file: string;
}

interface ResolvedRootEntry {
  dbIndex: number;
  dbName: string;
  type: "table" | "index";
  name: string;
  tblName: string;
  rootpage: number;
}

interface SchemaCatalog {
  rootsByDbAndPage: Map<string, ResolvedRootEntry>;
  indexNames: Set<string>;
}

function quoteSqliteIdent(ident: string): string {
  return `"${ident.replaceAll('"', '""')}"`;
}

/**
 * Load `(dbIndex, rootpage)` metadata across EVERY attached database via
 * `PRAGMA database_list` + `<db>.sqlite_master`, including rootpage `1`
 * (`sqlite_master` itself) for each database.
 */
function loadSchemaCatalog(db: Database): SchemaCatalog {
  const dbs = db.query<DatabaseListRow>("PRAGMA database_list").all();
  const rootsByDbAndPage = new Map<string, ResolvedRootEntry>();
  const indexNames = new Set<string>();

  for (const entry of dbs) {
    const dbIndex = entry.seq;
    const dbName = entry.name;
    // Rootpage 1 of every SQLite database is its sqlite_master / sqlite_temp_master table.
    const masterTableName = dbName === "temp" ? "sqlite_temp_master" : "sqlite_master";
    rootsByDbAndPage.set(`${dbIndex}:1`, {
      dbIndex,
      dbName,
      type: "table",
      name: `${dbName}.${masterTableName}`,
      tblName: masterTableName,
      rootpage: 1,
    });

    const masterSql =
      dbName === "temp"
        ? "SELECT type, name, tbl_name, rootpage FROM sqlite_temp_master WHERE type IN ('table', 'index') AND rootpage > 0"
        : `SELECT type, name, tbl_name, rootpage FROM ${quoteSqliteIdent(dbName)}.sqlite_master WHERE type IN ('table', 'index') AND rootpage > 0`;

    let rows: SchemaRootRow[];
    try {
      rows = db.query<SchemaRootRow>(masterSql).all();
    } catch {
      continue;
    }

    for (const row of rows) {
      rootsByDbAndPage.set(`${dbIndex}:${row.rootpage}`, {
        dbIndex,
        dbName,
        type: row.type,
        name: dbName === "main" ? row.name : `${dbName}.${row.name}`,
        tblName: row.tbl_name,
        rootpage: row.rootpage,
      });
      if (row.type === "index") {
        indexNames.add(row.name.toLowerCase());
      }
    }
  }

  return { rootsByDbAndPage, indexNames };
}

const INDEXED_SEEK_OPCODES = new Set(["SeekGE", "SeekLE", "SeekGT", "SeekLT", "SeekRowid"]);

const JUMP_TARGET_P2_OPCODES = new Set([
  "Goto",
  "Gosub",
  "Once",
  "If",
  "IfNot",
  "IfPos",
  "IfNotZero",
  "DecrJumpZero",
  "Eq",
  "Ne",
  "Lt",
  "Le",
  "Gt",
  "Ge",
  "IsNull",
  "NotNull",
  "Rewind",
  "Last",
  "Next",
  "Prev",
  "SeekGE",
  "SeekLE",
  "SeekGT",
  "SeekLT",
  "SeekRowid",
  "IdxGE",
  "IdxLE",
  "IdxGT",
  "IdxLT",
  "Found",
  "NotFound",
  "NotExists",
]);

/**
 * Return true iff a `Last` opcode on `cursor` is provably an O(log N)
 * single-row lookup (no reachable `Prev`/`Next` traversal loop):
 * - No `Next` opcode on `cursor`
 * - Every `Prev` opcode on `cursor` is unreachable (zero jump instructions
 *   target `prev.addr`, and `prev.addr - 1` is an unconditional `Goto` past
 *   `prev.addr` or `DecrJumpZero` on a register initialized to constant `1`).
 */
function isSingleRowLastLookup(rows: readonly VdbeRow[], cursor: number): boolean {
  const rowByAddr = new Map<number, VdbeRow>();
  const jumpTargets = new Set<number>();
  const limitOneRegs = new Set<number>();
  const overwrittenRegs = new Set<number>();
  const prevAddrs: number[] = [];

  for (const row of rows) {
    rowByAddr.set(row.addr, row);
    if (JUMP_TARGET_P2_OPCODES.has(row.opcode)) {
      jumpTargets.add(row.p2);
    }
    if (row.opcode === "Integer") {
      if (row.p1 === 1 && !overwrittenRegs.has(row.p2)) {
        limitOneRegs.add(row.p2);
      } else {
        limitOneRegs.delete(row.p2);
        overwrittenRegs.add(row.p2);
      }
    } else if (
      row.opcode === "Variable"
      || row.opcode === "MustBeInt"
      || row.opcode === "Copy"
      || row.opcode === "SCopy"
      || row.opcode === "AddImm"
    ) {
      limitOneRegs.delete(row.p2);
      overwrittenRegs.add(row.p2);
    }
    if (row.p1 === cursor && row.opcode === "Next") {
      return false;
    }
    if (row.p1 === cursor && row.opcode === "Prev") {
      prevAddrs.push(row.addr);
    }
  }

  for (const prevAddr of prevAddrs) {
    // Any filter jump targeting Prev means rows can be skipped in a full reverse scan.
    if (jumpTargets.has(prevAddr)) {
      return false;
    }
    const before = rowByAddr.get(prevAddr - 1);
    if (!before) {
      return false;
    }
    const exitsViaGoto = before.opcode === "Goto" && before.p2 > prevAddr;
    const exitsViaLimitOne =
      before.opcode === "DecrJumpZero"
      && before.p2 > prevAddr
      && limitOneRegs.has(before.p1);
    if (!exitsViaGoto && !exitsViaLimitOne) {
      return false;
    }
  }

  return true;
}

/**
 * Inspect SQLite VDBE bytecode (`EXPLAIN <sql>`) to catch full table scans
 * across main, temp, attached databases, and `sqlite_master`, regardless of
 * quoted table aliases (e.g. `AS "constant row"` or `AS "m USING INDEX fake"`).
 *
 * Fails closed: any `OpenRead` whose `(p3=dbIndex, p2=rootpage)` cannot be
 * resolved to a declared `index` is treated as a table scan if driven by
 * `Rewind` or looping `Last` without an indexed seek opcode on that cursor.
 */
function inspectVdbeBytecode(
  db: Database,
  query: ExplainedQuery,
  catalog: SchemaCatalog,
): { violations: QueryPlanViolation[]; openReadCount: number } {
  const rows = db.query<VdbeRow>(`EXPLAIN ${query.sql}`).all(...query.params);
  const cursorInfo = new Map<
    number,
    { dbIndex: number; rootpage: number; entry: ResolvedRootEntry | null }
  >();
  const soughtCursors = new Set<number>();
  const scannedCursors = new Map<number, "Rewind" | "Last">();
  let openReadCount = 0;

  for (const row of rows) {
    if (row.opcode === "OpenRead") {
      openReadCount += 1;
      const entry = catalog.rootsByDbAndPage.get(`${row.p3}:${row.p2}`) ?? null;
      cursorInfo.set(row.p1, { dbIndex: row.p3, rootpage: row.p2, entry });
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
    const info = cursorInfo.get(cursor);
    if (!info || soughtCursors.has(cursor)) {
      continue;
    }
    // Index-ordered scans open an index rootpage (e.g. idx_conversation_recent).
    if (info.entry?.type === "index") {
      continue;
    }
    // O(log N) single-row B-tree Last lookup (e.g. ORDER BY seq DESC LIMIT 1 / MAX(seq)).
    if (opcode === "Last" && isSingleRowLastLookup(rows, cursor)) {
      continue;
    }
    const targetDesc = info.entry
      ? `table '${info.entry.name}' (db=${info.dbIndex}, rootpage=${info.rootpage})`
      : `unresolved rootpage (db=${info.dbIndex}, rootpage=${info.rootpage})`;
    violations.push({
      kind: "full_table_scan",
      detail: `VDBE ${opcode} on ${targetDesc} without indexed seek`,
    });
  }
  return { violations, openReadCount };
}

/**
 * Classify a single SQLite EXPLAIN QUERY PLAN `detail` string.
 *
 * Allowed indexed patterns:
 * - `SEARCH <table> USING INDEX <realIndex> ...`
 * - `SEARCH <table> USING COVERING INDEX <realIndex> ...`
 * - `SEARCH <table> USING PRIMARY KEY ...`
 * - `SEARCH <table> USING INTEGER PRIMARY KEY ...`
 *
 * Forbidden patterns:
 * - Bare `SCAN <table>` (with no real index or primary key)
 * - `SCAN <table> USING [COVERING] INDEX <realIndex>` / `USING PRIMARY KEY`: an
 *   `index_walk`, the whole index read in order. `inspectQueryPlan` lets it
 *   through only for a query that sets `allowWalk` and has a `LIMIT`.
 * - `SCAN CONSTANT ROW` when VDBE opens any B-tree cursor (`OpenRead > 0`, spoofed alias)
 * - `USE TEMP B-TREE FOR ORDER BY` / `USE TEMP B-TREE FOR GROUP BY`
 * - `AUTOMATIC COVERING INDEX` / `AUTOMATIC PARTIAL COVERING INDEX` (unindexed lookup)
 */
export function detectQueryPlanViolations(
  detail: string,
  knownIndexNames?: ReadonlySet<string>,
  openReadCount = 0,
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
    // True scalar `SCAN CONSTANT ROW` opens zero B-tree cursors; if any OpenRead exists,
    // it is a spoofed table alias such as `AS "constant row"`.
    const isGenuineConstantRow = openReadCount === 0 && /^SCAN\s+CONSTANT\s+ROW$/i.test(trimmed);
    if (!hasRealIndex && !usesPrimaryKey && !isGenuineConstantRow) {
      violations.push({
        kind: "full_table_scan",
        detail: trimmed,
      });
    } else if (!isGenuineConstantRow) {
      violations.push({
        kind: "index_walk",
        detail: trimmed,
      });
    }
  }

  return violations;
}

/** True when the SQL has a `LIMIT` outside string literals and comments. */
function sqlHasLimit(sql: string): boolean {
  return /\bLIMIT\b/i.test(
    sql
      .replace(/'(?:[^']|'')*'/g, "''")
      .replace(/--[^\n]*/g, " ")
      .replace(/\/\*[\s\S]*?\*\//g, " "),
  );
}

export function inspectQueryPlan(db: Database, query: ExplainedQuery): QueryPlanInspection {
  const catalog = loadSchemaCatalog(db);
  const { violations: vdbeViolations, openReadCount } = inspectVdbeBytecode(db, query, catalog);
  const stmt = db.query<ExplainRow>(`EXPLAIN QUERY PLAN ${query.sql}`);
  const rows = stmt.all(...query.params);
  const details = rows.map((row) => String(row.detail));
  // A walk is allowed only when the query asked for it and bounds it with a LIMIT.
  const walkAllowed = query.allowWalk === true && sqlHasLimit(query.sql);
  const eqpViolations = details
    .flatMap((detail) => detectQueryPlanViolations(detail, catalog.indexNames, openReadCount))
    .filter((violation) => violation.kind !== "index_walk" || !walkAllowed)
    .map((violation) =>
      violation.kind === "index_walk" && query.allowWalk === true
        ? { ...violation, detail: `${violation.detail} (an allowed walk still needs a LIMIT)` }
        : violation,
    );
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

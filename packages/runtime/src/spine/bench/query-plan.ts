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

/**
 * Classify a single SQLite EXPLAIN QUERY PLAN `detail` string.
 *
 * Allowed indexed patterns:
 * - `SEARCH <table> USING INDEX ...`
 * - `SEARCH <table> USING COVERING INDEX ...`
 * - `SEARCH <table> USING PRIMARY KEY ...`
 * - `SEARCH <table> USING INTEGER PRIMARY KEY ...`
 * - `SCAN <table> USING INDEX ...` / `USING COVERING INDEX ...` / `USING PRIMARY KEY`
 *   (used by SQLite for index-ordered `ORDER BY ... LIMIT N` without sorting)
 *
 * Forbidden patterns:
 * - Bare `SCAN <table>` (with no `USING ... INDEX` or `USING ... PRIMARY KEY`)
 * - `USE TEMP B-TREE FOR ORDER BY` / `USE TEMP B-TREE FOR GROUP BY`
 * - `AUTOMATIC COVERING INDEX` / `AUTOMATIC PARTIAL COVERING INDEX` (unindexed lookup)
 */
export function detectQueryPlanViolations(detail: string): QueryPlanViolation[] {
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

  // Detect table scans that do not traverse a declared index or primary key.
  // Only allow explicit declared index/PK scans or SQLite's exact scalar
  // `SCAN CONSTANT ROW` (never table aliases such as `AS constant` or `AS subquery`).
  if (/^SCAN\s+/i.test(trimmed)) {
    const usesDeclaredIndex =
      /\bUSING\s+(?:COVERING\s+)?INDEX\b/i.test(trimmed)
      || /\bUSING\s+(?:INTEGER\s+)?PRIMARY\s+KEY\b/i.test(trimmed);
    const isExactConstantRow = /^SCAN\s+CONSTANT\s+ROW$/i.test(trimmed);
    if (!usesDeclaredIndex && !isExactConstantRow) {
      violations.push({
        kind: "full_table_scan",
        detail: trimmed,
      });
    }
  }

  return violations;
}

export function inspectQueryPlan(db: Database, query: ExplainedQuery): QueryPlanInspection {
  const stmt = db.query<ExplainRow>(`EXPLAIN QUERY PLAN ${query.sql}`);
  const rows = stmt.all(...query.params);
  const details = rows.map((row) => String(row.detail));
  const violations = details.flatMap((detail) => detectQueryPlanViolations(detail));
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

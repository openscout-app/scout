/**
 * sql-gate: raw SQL in, plan verdicts and counted work out. Test-only.
 *
 * It gates the action, not the query: run the real function against an empty
 * database that plans like production, capture every statement it runs, and
 * refuse on plan and on count. There is no builder, no catalog and no codegen;
 * the SQL in the source file is the SQL that is checked.
 */
import { Database } from "bun:sqlite";

/**
 * - `scan`: a base table read with no index.
 * - `walk`: a whole index read in order (`SCAN t USING [COVERING] INDEX`).
 *   Allowed only when the caller names it and the statement has a `LIMIT`.
 * - `sort`: a temp B-tree for `ORDER BY`, `GROUP BY` or `DISTINCT`.
 * - `autoindex`: SQLite built an index for this one statement.
 * - `unbounded`: a read with no `LIMIT` and no equality key.
 */
export type Verdict = "scan" | "walk" | "sort" | "autoindex" | "unbounded";
export type Finding = { verdict: Verdict; detail: string };
export type Budget = { statements?: number; rows?: number; bytes?: number };
export type Tally = {
  statements: number;
  rows: number;
  bytes: number;
  /** Each distinct SQL text, with how often it ran and the bindings of its last run. */
  sql: Map<string, { runs: number; params: unknown[] }>;
};
export type Stat1Row = [tbl: string, idx: string | null, stat: string];

const ident = (raw: string): string => raw.replace(/[`"[\]]/g, "").toLowerCase();

/** SQL with string literals and comments blanked, so keyword checks read code only. */
function bare(sql: string): string {
  return sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
}

/** Names declared by `WITH [RECURSIVE] name [(cols)] AS [[NOT] MATERIALIZED] (`. */
export function cteNames(sql: string): Set<string> {
  const names = new Set<string>();
  const pattern = /(?:\bWITH\s+(?:RECURSIVE\s+)?|,\s*)([\w`"[\]]+)\s*(?:\([^()]*\)\s*)?\bAS\s+(?:(?:NOT\s+)?MATERIALIZED\s+)?\(/gi;
  for (const match of bare(sql).matchAll(pattern)) names.add(ident(match[1]));
  return names;
}

const hasLimit = (sql: string): boolean => /\bLIMIT\b/i.test(bare(sql));
const hasEqualityKey = (sql: string): boolean =>
  /(?<![<>!=])=\s*(?:\?|[:@$]\w+)/.test(bare(sql))
  || /\bIN\s*\(\s*(?:\?|SELECT\s+\w+\s+FROM\s+json_each\s*\()/i.test(bare(sql));

/** An empty database that plans like production: real DDL plus recorded `sqlite_stat1` rows. */
export function planDb(ddl: readonly string[], stat1: readonly Stat1Row[] = []): Database {
  const db = new Database(":memory:");
  for (const sql of ddl) db.exec(sql);
  loadStat1(db, stat1);
  return db;
}

/** Replace a database's planner statistics with recorded `sqlite_stat1` rows. */
export function loadStat1(db: Database, stat1: readonly Stat1Row[]): void {
  if (stat1.length === 0) return;
  db.exec("ANALYZE"); // creates sqlite_stat1
  db.exec("DELETE FROM sqlite_stat1");
  const put = db.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)");
  for (const row of stat1) put.run(...row);
  db.exec("ANALYZE sqlite_schema"); // reloads the stats into the planner
}

/** `EXPLAIN QUERY PLAN`, read as findings. */
export function plan(db: Database, sql: string, params: unknown[] = []): { lines: string[]; findings: Finding[] } {
  const tables = new Set(
    (db.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[])
      .map((table) => table.name.toLowerCase()),
  );
  const lines = (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as { detail: string }[])
    .map((row) => row.detail);
  const text = bare(sql);
  const ctes = cteNames(sql);

  // A plan line names a source by its alias, or by its own name when it has
  // none. Inside its scope an unqualified name is the CTE, never the base
  // table it shadows; only a schema-qualified name still reaches that table.
  const isBaseTable = (source: string): boolean => {
    const [name, schema] = ident(source).split(".").reverse();
    return tables.has(name) && (schema !== undefined || !ctes.has(name));
  };
  const isBase = (scanned: string): boolean => {
    if (scanned.includes(".") || ctes.has(ident(scanned)) || tables.has(ident(scanned))) return isBaseTable(scanned);
    const aliased = new RegExp(
      `(?:\\bFROM|\\bJOIN|,)\\s+([\\w.\`"[\\]]+)\\s+(?:AS\\s+)?[\`"[]?${scanned.replace(/[^\w]/g, "\\$&")}\\b`,
      "gi",
    );
    return [...text.matchAll(aliased)].some((match) => isBaseTable(match[1]));
  };

  const findings: Finding[] = [];
  for (const detail of lines) {
    if (/USE TEMP B-TREE/.test(detail)) findings.push({ verdict: "sort", detail });
    if (/AUTOMATIC .*INDEX/.test(detail)) findings.push({ verdict: "autoindex", detail });
    const scan = /^SCAN (\S+)(.*)$/.exec(detail);
    if (!scan || /VIRTUAL TABLE|CONSTANT ROW/.test(detail) || !isBase(scan[1])) continue;
    findings.push({ verdict: /USING (?:COVERING )?INDEX|USING (?:INTEGER )?PRIMARY KEY/.test(scan[2]) ? "walk" : "scan", detail });
  }
  if (/^\s*(?:SELECT|WITH)\b/i.test(text) && !hasLimit(sql) && !hasEqualityKey(sql)) {
    findings.push({ verdict: "unbounded", detail: "no LIMIT and no equality key: unbounded read" });
  }
  return { lines, findings };
}

/** The findings `allow` does not cover. An allowed `walk` is still refused when the SQL has no `LIMIT`. */
export function refusals(sql: string, findings: readonly Finding[], allow: readonly Verdict[] = []): Finding[] {
  return findings.flatMap((finding): Finding[] => {
    if (!allow.includes(finding.verdict)) return [finding];
    if (finding.verdict === "walk" && !hasLimit(sql)) {
      return [{ verdict: "walk", detail: `${finding.detail} (an allowed walk still needs a LIMIT)` }];
    }
    return [];
  });
}

/** Throws unless the plan is all `SEARCH`. `allow` names the verdicts this statement has argued for. */
export function assertPlan(db: Database, sql: string, opts: { params?: unknown[]; allow?: readonly Verdict[] } = {}): void {
  const { lines, findings } = plan(db, sql, opts.params);
  const bad = refusals(sql, findings, opts.allow);
  if (bad.length === 0) return;
  throw new Error(
    `plan refused: ${sql.replace(/\s+/g, " ").trim().slice(0, 200)}\n`
      + `${bad.map((finding) => `  [${finding.verdict}] ${finding.detail}`).join("\n")}\n`
      + `full plan:\n  ${lines.join("\n  ")}`,
  );
}

function byteSize(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return Buffer.byteLength(value);
  if (typeof value === "number" || typeof value === "bigint") return 8;
  if (typeof value === "boolean") return 1;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + byteSize(item), 0);
  return Object.values(value).reduce((sum: number, item) => sum + byteSize(item), 0);
}

const STATEMENT_METHODS = new Set(["all", "get", "run", "values", "iterate"]);

/**
 * Counts every statement run through `db` while `work` runs: statements, rows
 * returned and bytes returned. `work` must be synchronous. `db` is restored
 * when it returns or throws, and cached statements are never modified.
 */
export function counted<T>(db: Database, work: () => T): { result: T; tally: Tally } {
  const tally: Tally = { statements: 0, rows: 0, bytes: 0, sql: new Map() };
  const record = (sql: string, params: unknown[], rows: unknown[]): void => {
    tally.statements += 1;
    tally.rows += rows.length;
    tally.bytes += byteSize(rows);
    tally.sql.set(sql, { runs: (tally.sql.get(sql)?.runs ?? 0) + 1, params });
  };
  type SqlMethod = (sql: string, ...params: unknown[]) => unknown;
  const target = db as unknown as Record<string, SqlMethod>;
  const restore: Array<() => void> = [];
  const patch = (name: string, make: (real: SqlMethod) => SqlMethod): void => {
    const owned = Object.hasOwn(target, name);
    const previous = target[name];
    target[name] = make(previous.bind(db));
    restore.push(() => {
      if (owned) target[name] = previous;
      else delete target[name];
    });
  };

  const statement = (real: SqlMethod) => (sql: string, ...rest: unknown[]) =>
    new Proxy(real(sql, ...rest) as object, {
      get(stmt, key) {
        const member = Reflect.get(stmt, key, stmt);
        if (typeof member !== "function") return member;
        if (typeof key !== "string" || !STATEMENT_METHODS.has(key)) return member.bind(stmt);
        return (...params: unknown[]) => {
          const out = member.apply(stmt, params);
          if (key === "iterate") {
            return (function* () {
              const rows: unknown[] = [];
              try {
                for (const row of out as Iterable<unknown>) {
                  rows.push(row);
                  yield row;
                }
              } finally {
                record(sql, params, rows);
              }
            })();
          }
          record(sql, params, key === "run" || out == null ? [] : Array.isArray(out) ? out : [out]);
          return out;
        };
      },
    });
  const direct = (real: SqlMethod) => (sql: string, ...params: unknown[]) => {
    const out = real(sql, ...params);
    record(sql, params, []);
    return out;
  };

  patch("prepare", statement);
  patch("query", statement);
  patch("run", direct);
  patch("exec", direct);
  try {
    const result = work();
    if (result instanceof Promise) {
      throw new Error("counted() needs synchronous work: statements run after the first await would not be counted");
    }
    return { result, tally };
  } finally {
    for (const undo of restore) undo();
  }
}

/** One action, one budget. The failure names the statement that repeated most. */
export function assertBudget(tally: Tally, budget: Budget): void {
  const over = (Object.keys(budget) as (keyof Budget)[]).filter((key) => tally[key] > (budget[key] ?? Infinity));
  if (over.length === 0) return;
  const worst = [...tally.sql].sort((a, b) => b[1].runs - a[1].runs)[0];
  throw new Error(
    `over budget: ${over.map((key) => `${key} ${tally[key]} > ${budget[key]}`).join(", ")}`
      + (worst ? `\nmost repeated (${worst[1].runs}x): ${worst[0].replace(/\s+/g, " ").trim().slice(0, 160)}` : ""),
  );
}

/** The whole gate: run one real action, then check the plan of every read it ran and its budget. */
export function assertAction<T>(db: Database, work: () => T, budget: Budget, allow: readonly Verdict[] = []): T {
  const { result, tally } = counted(db, work);
  for (const [sql, seen] of tally.sql) {
    if (/^\s*(?:SELECT|WITH)\b/i.test(sql)) assertPlan(db, sql, { params: seen.params, allow });
  }
  assertBudget(tally, budget);
  return result;
}

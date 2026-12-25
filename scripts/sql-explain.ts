#!/usr/bin/env bun
/**
 * Print the query plan and the sql-gate verdicts for one statement.
 *
 *   bun run sql:explain "SELECT id FROM invocations WHERE flight_id = ? LIMIT 1"
 *   bun run sql:explain --db <path.sqlite> "<sql>"     # that database's schema and statistics
 *   bun run sql:explain --stat1 <stat1.json> "<sql>"   # recorded [tbl, idx, stat] rows
 *   bun run sql:explain --allow walk,sort "<sql>"      # verdicts this statement has argued for
 *   echo "<sql>" | bun run sql:explain -
 *
 * The plan runs on an empty in-memory database: the migrated control-plane
 * schema by default, or the DDL and sqlite_stat1 rows of --db, which is opened
 * read-only and whose data is never read. Exits 1 when a verdict is refused.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

import { migrateControlPlaneDatabaseSchema } from "../packages/runtime/src/control-plane-migrations.ts";
import { loadStat1, plan, planDb, refusals, type Stat1Row, type Verdict } from "../packages/runtime/src/sql-gate.ts";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};
const dbPath = flag("--db");
const stat1Path = flag("--stat1");
const allow = (flag("--allow") ?? "").split(",").filter(Boolean) as Verdict[];
const sql = (args[0] === "-" ? readFileSync(0, "utf8") : args.join(" ")).trim().replace(/;\s*$/, "");
if (!sql) {
  console.error('usage: bun run sql:explain [--db <path>] [--stat1 <json>] [--allow walk,sort] "<sql>"');
  process.exit(2);
}

let stat1: Stat1Row[] = stat1Path ? JSON.parse(readFileSync(stat1Path, "utf8")) : [];
const db = planDb([]);
if (dbPath) {
  const source = new Database(dbPath, { readonly: true });
  const schema = source
    .query(
      `SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
        ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`,
    )
    .all() as { sql: string }[];
  const hasStats = source.query("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get() !== null;
  if (!stat1Path && hasStats) {
    stat1 = source.query("SELECT tbl, idx, stat FROM sqlite_stat1").values() as Stat1Row[];
  }
  source.close();
  for (const row of schema) {
    try {
      db.exec(row.sql);
    } catch {
      // The shadow tables of a virtual table are created with it and cannot be declared again.
    }
  }
} else {
  migrateControlPlaneDatabaseSchema(db);
}
loadStat1(db, stat1);

const { lines, findings } = plan(db, sql);
const refused = refusals(sql, findings, allow);
console.log(
  `schema: ${dbPath ?? "migrated control-plane (core)"}; statistics: ${
    stat1.length > 0 ? `${stat1.length} sqlite_stat1 rows` : "none (default planner estimates)"
  }`,
);
console.log(`plan:\n${lines.map((line) => `  ${line}`).join("\n")}`);
if (findings.length === 0) console.log("verdict: ok");
for (const finding of findings) {
  const stillRefused = refused.find((item) => item.verdict === finding.verdict && item.detail.startsWith(finding.detail));
  console.log(`${stillRefused ? "refused" : "allowed"} [${finding.verdict}] ${(stillRefused ?? finding).detail}`);
}
process.exit(refused.length > 0 ? 1 : 0);

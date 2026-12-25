/**
 * Counted work: everything one action asks of SQLite, on every open handle.
 *
 * `sql-gate` counts one `Database`. A read that goes through a reader pool, a
 * mirror and the aux store uses several, so this counts at `bun:sqlite` itself.
 * It then replays each statement, with the bindings it ran with, on a copy of
 * its database to read SQLite's own step counter: rows returned do not show the
 * rows a statement walked past.
 */
import { Database } from "bun:sqlite";
import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { plan, refusals, type Verdict } from "../sql-gate.js";

type Run = { db: Database; sql: string; params: unknown[]; rows: number; steps?: number };
export type Work = {
  /** Reads run (`SELECT` and `WITH`); transaction control is not a read. */
  statements: number;
  rows: number;
  /** SQLite virtual machine steps, or null where no system SQLite can be loaded. */
  steps: number | null;
  runs: Run[];
};

const READ = /^\s*(?:SELECT|WITH)\b/i;
type Loose = Record<string, (...args: any[]) => any>;

let recorder: Run[] | undefined;
const wrapped = new WeakMap<object, object>();

/** One statement that reports its rows while an action is counted, and is otherwise the statement itself. */
function counting(db: Database, sql: string, statement: object): object {
  let proxy = wrapped.get(statement);
  if (proxy) return proxy;
  proxy = new Proxy(statement, {
    get(target, key) {
      const member = Reflect.get(target, key, target);
      if (typeof member !== "function") return member;
      if (key === "iterate") return (...params: unknown[]) => {
        if (recorder) throw new Error("countWork() cannot count iterate(): read a bounded page with all()");
        return member.apply(target, params);
      };
      if (key !== "all" && key !== "get" && key !== "values") return member.bind(target);
      return (...params: unknown[]) => {
        const out = member.apply(target, params);
        recorder?.push({ db, sql, params, rows: Array.isArray(out) ? out.length : out == null ? 0 : 1 });
        return out;
      };
    },
  });
  wrapped.set(statement, proxy);
  return proxy;
}

// Installed on import, not per count: a runtime handle keeps the `query` it first
// used, so a later patch would never see its reads. Idle, it only passes through.
const proto = Database.prototype as unknown as Loose;
let preparing = false;
for (const name of ["query", "prepare"]) {
  const real = proto[name]!;
  proto[name] = function (this: Database, sql: string, ...rest: unknown[]) {
    // `query` prepares through `prepare` and caches what it gets: hand it the real statement.
    if (preparing) return real.call(this, sql, ...rest);
    preparing = true;
    let statement: object;
    try { statement = real.call(this, sql, ...rest); } finally { preparing = false; }
    return READ.test(sql) ? counting(this, sql, statement) : statement;
  };
}

/** Run `action` (synchronous) and count the reads it makes on every handle opened after this import. */
export function countWork<T>(action: () => T): { result: T; work: Work } {
  if (recorder) throw new Error("countWork() does not nest");
  const runs: Run[] = recorder = [];
  let result: T;
  try { result = action(); } finally { recorder = undefined; }
  if (result instanceof Promise) throw new Error("countWork() needs synchronous work");
  // A gate that sees nothing passes everything.
  if (!runs.length) throw new Error("countWork() saw no reads: open the store after importing this helper");
  return { result, work: { statements: runs.length, rows: runs.reduce((sum, run) => sum + run.rows, 0), steps: vmSteps(runs), runs } };
}

/**
 * Plan verdicts the gate refuses, over every distinct statement of an action.
 * It plans on its own connection: after an EXPLAIN, `bun:sqlite` can leave a
 * handle on an old snapshot, and the runtime's reader would then serve old rows.
 */
export function planRefusals(work: Work, allow: (sql: string) => readonly Verdict[] = () => []): string[] {
  const seen = new Map<string, Run>();
  for (const run of work.runs) seen.set(run.db.filename + "\0" + run.sql, run);
  const planners = new Map<string, Database>();
  try {
    return [...seen.values()].flatMap(({ db: { filename }, sql, params }) => {
      const planner = planners.get(filename) ?? new Database(filename, { readonly: true });
      planners.set(filename, planner);
      return refusals(sql, plan(planner, sql, params).findings, allow(sql))
        .map(({ verdict, detail }) => `[${verdict}] ${detail} <- ${sql.replace(/\s+/g, " ").trim().slice(0, 160)}`);
    });
  } finally {
    for (const planner of planners.values()) planner.close();
  }
}

/** The statements that took the most steps, for a failure message. */
export function heaviest(work: Work, count = 5): string[] {
  const totals = new Map<string, { runs: number; rows: number; steps: number }>();
  for (const { sql, rows, steps = 0 } of work.runs) {
    const total = totals.get(sql) ?? { runs: 0, rows: 0, steps: 0 };
    totals.set(sql, { runs: total.runs + 1, rows: total.rows + rows, steps: total.steps + steps });
  }
  return [...totals].sort(([, a], [, b]) => b.steps - a.steps).slice(0, count).map(([sql, total]) =>
    `${total.steps} steps, ${total.rows} rows, ${total.runs}x: ${sql.replace(/\s+/g, " ").trim().slice(0, 200)}`);
}

const ROW = 100, DONE = 101, READONLY = 1, VM_STEP = 4;

/** Bun's own SQLite hides its step counter. macOS ships one that does not; elsewhere steps read as null. */
function openSqlite() {
  if (process.platform !== "darwin") return null;
  const { ptr: pointer, i32, i64, f64 } = FFIType;
  return dlopen("/usr/lib/libsqlite3.dylib", {
    sqlite3_open_v2: { args: [pointer, pointer, i32, pointer], returns: i32 },
    sqlite3_prepare_v2: { args: [pointer, pointer, i32, pointer, pointer], returns: i32 },
    sqlite3_bind_text: { args: [pointer, i32, pointer, i32, i64], returns: i32 },
    sqlite3_bind_int64: { args: [pointer, i32, i64], returns: i32 },
    sqlite3_bind_double: { args: [pointer, i32, f64], returns: i32 },
    sqlite3_step: { args: [pointer], returns: i32 },
    sqlite3_stmt_status: { args: [pointer, i32, i32], returns: i32 },
    sqlite3_finalize: { args: [pointer], returns: i32 },
    sqlite3_close_v2: { args: [pointer], returns: i32 },
  }).symbols;
}
let sqlite: ReturnType<typeof openSqlite> | undefined;

/** Steps SQLite takes for these reads, on a copy of each database so no live file is opened twice. */
function vmSteps(runs: readonly Run[]): number | null {
  sqlite ??= openSqlite();
  if (!sqlite) return null;
  const lib = sqlite;
  const text = (value: string) => Buffer.from(value + "\0");
  const dir = mkdtempSync(join(tmpdir(), "counted-work-"));
  const handles = new Map<string, Pointer>();
  const out = new BigUint64Array(1);
  const ok = (code: number, what: string) => { if (code !== 0) throw new Error(`counted work: SQLite ${what} failed (${code})`); };
  let steps = 0;
  try {
    for (const run of runs) {
      const { db, sql, params } = run;
      let handle = handles.get(db.filename);
      if (!handle) {
        const copy = join(dir, `${handles.size}.sqlite`);
        const source = new Database(db.filename, { readonly: true });
        try { source.query("VACUUM INTO ?").run(copy); } finally { source.close(); }
        ok(lib.sqlite3_open_v2(ptr(text(copy)), ptr(out), READONLY, null), "open");
        handle = Number(out[0]) as Pointer;
        handles.set(db.filename, handle);
      }
      ok(lib.sqlite3_prepare_v2(handle, ptr(text(sql)), -1, ptr(out), null), "prepare");
      const statement = Number(out[0]) as Pointer;
      params.flat().forEach((value, index) => {
        if (value == null) return;
        if (typeof value === "string") {
          const bytes = Buffer.from(value);
          // -1 is SQLITE_TRANSIENT: SQLite copies the text before the call returns.
          ok(lib.sqlite3_bind_text(statement, index + 1, ptr(bytes.length ? bytes : text("")), bytes.length, -1), "bind");
        } else if (Number.isSafeInteger(value)) ok(lib.sqlite3_bind_int64(statement, index + 1, value as number), "bind");
        else if (typeof value === "number") ok(lib.sqlite3_bind_double(statement, index + 1, value), "bind");
        else throw new Error(`counted work: cannot replay a ${typeof value} binding`);
      });
      let code: number;
      do code = lib.sqlite3_step(statement); while (code === ROW);
      if (code !== DONE) throw new Error(`counted work: replay failed (${code}): ${sql.slice(0, 120)}`);
      steps += run.steps = lib.sqlite3_stmt_status(statement, VM_STEP, 0);
      lib.sqlite3_finalize(statement);
    }
    return steps;
  } finally {
    for (const handle of handles.values()) lib.sqlite3_close_v2(handle);
    rmSync(dir, { recursive: true, force: true });
  }
}

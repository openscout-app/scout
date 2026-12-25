import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runBudgetedStorageSlices, StorageChunkPace, StorageRetentionTelemetry } from "./broker-storage-maintenance.js";
import { measureSqliteTableSizes } from "./sqlite-table-sizes.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("budgeted retention slices", () => {
  test("stop at the total, yield between steps and halve a step that ran over budget", async () => {
    const limits: number[] = [];
    let yields = 0;
    let clock = 0;
    const run = await runBudgetedStorageSlices({
      total: 1_000,
      chunk: 250,
      minChunk: 50,
      budgetMs: 15,
      now: () => clock,
      // Each step takes 20 ms until the chunk drops to 125 or below.
      step: (limit) => { limits.push(limit); clock += limit > 125 ? 20 : 5; return { examined: limit, deleted: limit - 25 }; },
      slice: async () => { yields += 1; },
    });
    expect(limits).toEqual([250, 125, 125, 125, 125, 125, 125]);
    expect(run).toEqual({ examined: 1_000, deleted: 825, steps: 7, slowestStepMs: 20, finalChunk: 125 });
    expect(yields).toBe(6);
  });

  test("end when a step finds fewer rows than it asked for", async () => {
    let yields = 0;
    const run = await runBudgetedStorageSlices({
      total: 5_000, chunk: 250, budgetMs: 15,
      step: (limit) => ({ examined: Math.min(limit, 40), deleted: 3 }),
      slice: async () => { yields += 1; },
    });
    expect(run).toMatchObject({ examined: 40, deleted: 3, steps: 1 });
    expect(yields).toBe(0);
  });

  test("a paced run opens small on cold pages, grows while steps are cheap, and remembers a slow opening", async () => {
    const pace = new StorageChunkPace({ opening: 10, smallest: 2 });
    let clock = 0;
    const runTurn = async (coldMsPerRow: number) => {
      const limits: number[] = [];
      const run = await runBudgetedStorageSlices({
        total: 1_000, chunk: 250, budgetMs: 15, pace, now: () => clock,
        // The first step of a turn reads cold pages; later ones cost 0.02 ms a row.
        step: (limit) => {
          clock += limit * (limits.length === 0 ? coldMsPerRow : 0.02);
          limits.push(limit);
          return { examined: limit, deleted: limit };
        },
        slice: async () => {},
      });
      return { limits, run };
    };

    // 3.7 ms a row, the worst measured: a fixed 250-row opening held the thread 925 ms.
    const first = await runTurn(3.7);
    expect(first.limits).toEqual([10, 5, 10, 20, 40, 80, 160, 250, 250, 175]);
    expect(first.run.slowestStepMs).toBeCloseTo(37);
    const second = await runTurn(3.7);
    expect(second.limits[0]).toBe(5);
    expect((await runTurn(3.7)).limits[0]).toBe(2);
    expect(pace.openingChunk).toBe(4);
    // Cheap openings restore the pace, never past where it started.
    for (let turn = 0; turn < 4; turn += 1) await runTurn(0.02);
    expect(pace.openingChunk).toBe(10);
  });

  test("a run ends once its steps have held the thread for maxRunMs", async () => {
    let clock = 0;
    const run = await runBudgetedStorageSlices({
      total: 5_000, chunk: 25, budgetMs: 15, maxRunMs: 50, now: () => clock,
      step: (limit) => { clock += 10; return { examined: limit, deleted: limit }; },
      slice: async () => {},
    });
    expect(run).toMatchObject({ examined: 125, steps: 5 });
  });

  test("telemetry adds up runs per target and reports database bytes", () => {
    let clock = 100;
    const telemetry = new StorageRetentionTelemetry(() => clock);
    telemetry.record("deliveries", { examined: 500, deleted: 300, slowestStepMs: 4.26 });
    clock = 200;
    telemetry.record("deliveries", { examined: 250, deleted: 10, slowestStepMs: 2 });
    telemetry.recordDatabase("spine.sqlite", { pageSize: 4096, pageCount: 10, freelistCount: 2 });
    expect(telemetry.status()).toEqual({
      targets: { deliveries: { deleted: 310, examined: 750, lastDeleted: 10, lastExamined: 250, lastRunAt: 200, slowestStepMs: 4.3 } },
      databases: { "spine.sqlite": { bytes: 40_960, freelistBytes: 8_192, measuredAt: 200 } },
    });
  });
});

describe("measureSqliteTableSizes", () => {
  test("reports the largest tables with their indexes, largest first", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-table-sizes-"));
    dirs.push(dir);
    const path = join(dir, "sizes.sqlite");
    const db = new Database(path);
    db.exec("CREATE TABLE big (id INTEGER PRIMARY KEY, body TEXT); CREATE INDEX idx_big_body ON big (body);");
    db.exec("CREATE TABLE small (id TEXT PRIMARY KEY, n INTEGER)");
    const insertBig = db.query("INSERT INTO big (body) VALUES (?1)");
    db.transaction(() => { for (let n = 0; n < 400; n += 1) insertBig.run(`${n}`.padEnd(400, "x")); })();
    db.query("INSERT INTO small (id, n) VALUES ('a', 1)").run();
    const pageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
    const bigPages = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM dbstat WHERE name = 'big'").get()!.n;
    const indexPages = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM dbstat WHERE name = 'idx_big_body'").get()!.n;
    db.close();

    const report = measureSqliteTableSizes(path, { limit: 3 });
    expect(report.exists).toBe(true);
    expect(report.error).toBeUndefined();
    expect(report.totalBytes).toBe(report.pageCount * pageSize);
    const objects = report.objects.map((object) => [object.name, object.kind, object.table, object.bytes]);
    expect(objects.slice(0, 2)).toEqual([
      ["big", "table", "big", bigPages * pageSize],
      ["idx_big_body", "index", "big", indexPages * pageSize],
    ].sort((a, b) => Number(b[3]) - Number(a[3])));
    expect(report.objects).toHaveLength(3);
    expect(report.tables[0]).toEqual({ table: "big", bytes: (bigPages + indexPages) * pageSize, indexBytes: indexPages * pageSize });
    expect(report.tables.map((table) => table.table)).toContain("small");
    expect(report).toMatchObject({ autoVacuum: "none", walBytes: 0, withinTarget: true });
    expect(measureSqliteTableSizes(path, { targetBytes: report.totalBytes }).withinTarget).toBe(true);
    expect(measureSqliteTableSizes(path, { targetBytes: report.totalBytes - 1 }).withinTarget).toBe(false);
    expect(measureSqliteTableSizes(join(dir, "missing.sqlite"))).toMatchObject({ exists: false, tables: [] });
  });
});

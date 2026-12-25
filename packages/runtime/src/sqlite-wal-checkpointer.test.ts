import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  nextWalCheckpointDelayMs,
  SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES,
  SQLITE_WAL_BACKSTOP_PAGES,
  SqliteWalCheckpointer,
} from "./sqlite-wal-checkpointer.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function openWriter() {
  const dir = mkdtempSync(join(tmpdir(), "scout-wal-checkpointer-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "store.sqlite");
  const db = new Database(path);
  cleanups.push(() => db.close());
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE claims (id INTEGER PRIMARY KEY, body TEXT)");
  const inlineThreshold = () => db.query<{ wal_autocheckpoint: number }, []>("PRAGMA wal_autocheckpoint").get()!.wal_autocheckpoint;
  const setAutoCheckpoint = (pages: number) => { db.exec(`PRAGMA wal_autocheckpoint = ${pages}`); };
  /** Rows in the main file alone, which only a checkpoint can put there. */
  const checkpointedRows = () => {
    const copy = join(dir, "main-file-only.sqlite");
    copyFileSync(path, copy);
    const main = new Database(copy);
    try {
      return main.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM claims").get()!.n;
    } catch {
      return 0;
    } finally {
      main.close();
    }
  };
  return { dir, path, db, inlineThreshold, setAutoCheckpoint, checkpointedRows };
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition timeout");
    await Bun.sleep(10);
  }
}

describe("SqliteWalCheckpointer", () => {
  test("checkpoints from the worker while commits stay below the inline threshold", async () => {
    const writer = openWriter();
    const checkpointer = new SqliteWalCheckpointer({
      paths: [writer.path], setAutoCheckpoint: writer.setAutoCheckpoint, maxIntervalMs: 20,
    });
    cleanups.push(() => checkpointer.stop());

    expect(await checkpointer.start()).toBe(true);
    expect(writer.inlineThreshold()).toBe(SQLITE_WAL_BACKSTOP_PAGES);
    // Far below either threshold, so no commit here checkpoints inline.
    const insert = writer.db.query("INSERT INTO claims (body) VALUES (?1)");
    for (let index = 0; index < 50; index += 1) insert.run("x".repeat(100));
    await until(() => writer.checkpointedRows() === 50);

    await checkpointer.stop();
    expect(checkpointer.running).toBe(false);
    expect(writer.inlineThreshold()).toBe(SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
    insert.run("after stop");
    expect(writer.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM claims").get()!.n).toBe(51);
  });

  test("leaves checkpoints inline when the worker cannot start", async () => {
    const writer = openWriter();
    const broken = join(writer.dir, "broken-worker.ts");
    writeFileSync(broken, `throw new Error("no worker here");\n`);
    const logs: string[] = [];
    const checkpointer = new SqliteWalCheckpointer({
      paths: [writer.path], setAutoCheckpoint: writer.setAutoCheckpoint,
      workerUrl: pathToFileURL(broken), log: (message) => logs.push(message),
    });

    expect(await checkpointer.start()).toBe(false);
    expect(checkpointer.running).toBe(false);
    expect(writer.inlineThreshold()).toBe(SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
    expect(logs).toHaveLength(1);
  });

  test("paces passes by how fast the WAL grows", () => {
    expect(nextWalCheckpointDelayMs(0, 2_000, 2_000)).toBe(2_000);
    expect(nextWalCheckpointDelayMs(200, 2_000, 2_000)).toBe(2_000);
    expect(nextWalCheckpointDelayMs(4_000, 2_000, 2_000)).toBe(500);
    expect(nextWalCheckpointDelayMs(1_000_000, 2_000, 2_000)).toBe(100);
  });
});

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Database } from "bun:sqlite";

import { MemoryStore, memoryEntryFilePath, parseMemoryEntryMarkdown, type MemoryEntry } from "./store.ts";

let home: string;
let env: Record<string, string>;
let memoryDir: string;
const open: MemoryStore[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "scout-memory-durability-"));
  env = { HOME: home, OPENSCOUT_HOME: join(home, ".openscout") };
  memoryDir = join(env.OPENSCOUT_HOME!, "memory");
  mkdirSync(memoryDir, { recursive: true });
});

afterEach(() => {
  for (const store of open.splice(0)) store.close();
  rmSync(home, { recursive: true, force: true });
});

function openStore(): MemoryStore {
  const store = new MemoryStore({ env });
  open.push(store);
  return store;
}

function closeStore(store: MemoryStore): void {
  open.splice(open.indexOf(store), 1);
  store.close();
}

function fileOf(entry: MemoryEntry): string {
  return memoryEntryFilePath(memoryDir, entry.scope, entry.id);
}

function edit(entry: MemoryEntry, from: string, to: string): void {
  const file = fileOf(entry);
  const before = statSync(file).mtimeMs;
  writeFileSync(file, readFileSync(file, "utf8").replace(from, to));
  utimesSync(file, new Date(), new Date(before + 5));
}

/** The ledger an older Scout writes: SQLite in WAL mode, no Markdown files. */
function legacyLedger(): Database {
  const db = new Database(join(memoryDir, "memory.sqlite"), { create: true });
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS memory_entries (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL DEFAULT 'default', owner_id TEXT NOT NULL DEFAULT 'operator',
      idempotency_key TEXT, scope TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', facets TEXT NOT NULL DEFAULT '[]',
      pinned INTEGER NOT NULL DEFAULT 0, trust TEXT NOT NULL, source_ref TEXT, verified_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, ttl_at INTEGER, superseded_by TEXT, forgotten_at INTEGER)`);
  return db;
}

function legacyPut(db: Database, id: string, at: number, ttl: number | null = null): void {
  db.query(`INSERT INTO memory_entries (id, scope, title, body, trust, verified_at, created_at, updated_at, ttl_at)
    VALUES (?, 'operator', ?, 'old body', 'explicit', ?, ?, ?, ?)`).run(id, `Title ${id}`, at, at, at, ttl);
}

const DAY = 86_400_000;

describe("legacy ledger", () => {
  test("a WAL ledger without its -wal and -shm files is still imported, and is not changed", () => {
    const db = legacyLedger();
    legacyPut(db, "mem_a", Date.now() - DAY);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const restored = join(home, "restored.sqlite");
    copyFileSync(join(memoryDir, "memory.sqlite"), restored);
    db.close();
    for (const name of readdirSync(memoryDir)) rmSync(join(memoryDir, name));
    copyFileSync(restored, join(memoryDir, "memory.sqlite"));
    const bytes = readFileSync(restored);

    expect(openStore().list().map((e) => e.id)).toEqual(["mem_a"]);
    expect(readFileSync(join(memoryDir, "memory.sqlite")).equals(bytes)).toBe(true);
  });

  test("what an older Scout writes after the import arrives on the next open", () => {
    const db = legacyLedger();
    for (const id of ["mem_a", "mem_b", "mem_c"]) legacyPut(db, id, Date.now() - DAY);
    const first = openStore();
    const deleted = first.get("mem_b")!;
    edit(first.get("mem_c")!, "old body", "edited by hand");
    closeStore(first);
    rmSync(fileOf(deleted));

    const now = Date.now();
    legacyPut(db, "mem_late", now);
    db.query("UPDATE memory_entries SET forgotten_at = ?, updated_at = ? WHERE id = 'mem_c'").run(now, now);
    db.close();

    const store = openStore();
    expect(store.list().map((e) => e.id).sort()).toEqual(["mem_a", "mem_late"]);
    expect(existsSync(fileOf(deleted))).toBe(false);
    const forgotten = store.get("mem_c")!;
    expect(forgotten.forgottenAt).toBe(now);
    expect(forgotten.body).toBe("edited by hand");
  });

  test("an expiry too large for a date does not stop the import", () => {
    const db = legacyLedger();
    legacyPut(db, "mem_a", Date.now() - DAY, 9e15);
    legacyPut(db, "mem_b", Date.now() - DAY);
    db.close();
    expect(openStore().list().map((e) => e.id).sort()).toEqual(["mem_a", "mem_b"]);
  });
});

describe("hand edits while a store is open", () => {
  test("forget and supersede keep the edited text", () => {
    const store = openStore();
    const a = store.put({ scope: "operator", title: "A", body: "first text" });
    const b = store.put({ scope: "operator", title: "B", body: "first text" });
    edit(a, "first text", "my longer edited text");
    edit(b, "first text", "other text");
    store.forget(a.id);
    store.supersede(b.id, { title: "B2", body: "new" });
    expect(parseMemoryEntryMarkdown(readFileSync(fileOf(a), "utf8")).entry.body).toBe("my longer edited text");
    expect(parseMemoryEntryMarkdown(readFileSync(fileOf(b), "utf8")).entry.body).toBe("other text");
  });

  test("an open store shows an edit within about a second", async () => {
    const store = openStore();
    const a = store.put({ scope: "operator", title: "A", body: "first text" });
    edit(a, "first text", "other text");
    await Bun.sleep(1_050);
    expect(store.get(a.id)?.body).toBe("other text");
    expect(store.search("other").map((h) => h.id)).toEqual([a.id]);
  });

  test("a same-size edit is seen even when a later write is newer", async () => {
    const first = openStore();
    const a = first.put({ scope: "operator", title: "A", body: "text one" });
    edit(a, "text one", "text two");
    await Bun.sleep(20);
    first.put({ scope: "operator", title: "B", body: "later" });
    closeStore(first);
    expect(openStore().get(a.id)?.body).toBe("text two");
  });

  test("a file that does not parse is reported and kept", () => {
    const first = openStore();
    const a = first.put({ scope: "operator", title: "A", body: "text" });
    closeStore(first);
    edit(a, "trust: explicit", "trust: high");
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(openStore().list()).toEqual([]);
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain(`${a.id}.md`);
    } finally {
      stderr.mockRestore();
    }
    expect(readFileSync(fileOf(a), "utf8")).toContain("trust: high");
  });

  test("a workspace that looks like a number keeps its text", () => {
    const first = openStore();
    const a = first.put({ scope: "operator", workspaceId: "1.10", title: "A", body: "text" });
    first.rebuildIndexFromFiles();
    expect(first.get(a.id)?.workspaceId).toBe("1.10");
  });
});

test("processes that write together lose nothing and share idempotency keys", async () => {
  const script = join(home, "writer.ts");
  writeFileSync(script, `
    import { MemoryStore } from ${JSON.stringify(join(import.meta.dir, "store.ts"))};
    const store = new MemoryStore();
    for (let i = 0; i < 25; i++) {
      store.put({ scope: "operator", title: "own " + i, body: process.argv[2] });
      store.put({ scope: "operator", title: "shared " + i, body: "x", idempotencyKey: "key-" + i });
    }
    store.close();
  `);
  const writers = ["w1", "w2", "w3", "w4"].map((name) =>
    Bun.spawn([process.execPath, script, name], { env: { ...process.env, ...env }, stdout: "ignore", stderr: "pipe" }));
  const errors = await Promise.all(writers.map(async (w) => { await w.exited; return new Response(w.stderr).text(); }));
  expect(errors).toEqual(["", "", "", ""]);

  const files = readdirSync(join(memoryDir, "entries", "operator")).filter((name) => name.endsWith(".md"));
  expect(files).toHaveLength(125);
  const store = openStore();
  expect(store.listAllActive()).toHaveLength(125);
  expect(store.rebuildIndexFromFiles()).toMatchObject({ indexed: 125, skipped: [] });
}, 30_000);

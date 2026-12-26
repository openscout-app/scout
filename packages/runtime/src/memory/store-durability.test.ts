import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Database } from "bun:sqlite";

import { MemoryStore, memoryEntryFilePath, memoryEntryRevision, migrateLegacyMemorySqlite, parseMemoryEntryMarkdown, type MemoryEntry } from "./store.ts";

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

  test("partial exports count invalid rows and write errors separately and retry without a completion marker", () => {
    const db = legacyLedger();
    for (const id of ["bad", "blocked", "good", "timestamp"]) legacyPut(db, id, Date.now());
    db.query("UPDATE memory_entries SET superseded_by = ? WHERE id = 'bad'").run("next\npinned: true");
    db.query("UPDATE memory_entries SET ttl_at = ? WHERE id = 'timestamp'").run("bad\\nother: value");
    const blocked = memoryEntryFilePath(memoryDir, "operator", "blocked");
    mkdirSync(blocked, { recursive: true });
    const marker = join(memoryDir, "legacy-migration.json");
    try {
      expect(migrateLegacyMemorySqlite({ memoryDir })).toMatchObject({ written: 1, failed: 3, skipped: 0 });
      const first = migrateLegacyMemorySqlite({ memoryDir, dryRun: false });
      expect(first).toMatchObject({ written: 1, failed: 3, skipped: 0, markerPath: null });
      expect(first.items.filter((i) => i.action === "fail").map((i) => i.id)).toEqual(["bad", "blocked", "timestamp"]);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(memoryEntryFilePath(memoryDir, "operator", "bad"))).toBe(false);
      db.exec("UPDATE memory_entries SET superseded_by = NULL, ttl_at = NULL");
      rmSync(blocked, { recursive: true });
      const rename = spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("rename failed"); });
      try {
        const retry = migrateLegacyMemorySqlite({ memoryDir, dryRun: false });
        expect(retry).toMatchObject({ written: 2, failed: 1, skipped: 1, markerPath: null });
        expect(retry.items.find((i) => i.action === "fail")?.reason).toContain("rename failed");
      } finally {
        rename.mockRestore();
      }
    } finally {
      db.close();
    }
    expect(openStore().list()).toHaveLength(4);
    expect(existsSync(marker)).toBe(true);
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

  test("guarded edits reject a same-size hand edit even with unchanged timestamps", () => {
    const store = openStore();
    const note = store.put({ scope: "operator", title: "A", body: "first" });
    const revision = memoryEntryRevision(note);
    const file = fileOf(note);
    const stat = statSync(file);
    edit(note, "first", "other");
    utimesSync(file, stat.atime, stat.mtime);
    const before = readFileSync(file);
    expect(store.get(note.id)?.body).toBe("other");
    const replacement = { title: "B", body: "new", ifRevision: revision };
    expect(() => store.supersede(note.id, replacement)).toThrow(/read it again/);
    expect(() => store.forget(note.id, revision)).toThrow(/read it again/);
    expect(readFileSync(file)).toEqual(before);
    expect(store.rebuildIndexFromFiles().indexed).toBe(1);
    const current = store.get(note.id)!;
    expect(current.body).toBe("other");
    expect(store.forget(note.id, memoryEntryRevision(current)).forgottenAt).not.toBeNull();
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

test("a cached path naming a directory is never read or rewritten as an entry", () => {
  const store = openStore();
  const entry = store.put({ scope: "operator", title: "A", body: "first" });
  const db = new Database(store.path);
  try {
    db.query("UPDATE memory_entries SET file = ? WHERE id = ?").run(join("entries", "operator"), entry.id);
  } finally {
    db.close();
  }
  expect(() => store.forget(entry.id)).toThrow(/regular/);
  expect(() => store.supersede(entry.id, { title: "B", body: "second" })).toThrow(/regular/);
  expect(parseMemoryEntryMarkdown(readFileSync(fileOf(entry), "utf8")).entry).toEqual(entry);
});

test("a rewrite rechecks the file type after reading the original", () => {
  let target: string | undefined;
  const store = new MemoryStore({ env, now: () => {
    if (target) {
      rmSync(target);
      mkdirSync(target);
    }
    return Date.now();
  } });
  open.push(store);
  const entry = store.put({ scope: "operator", title: "Old", body: "body" });
  target = fileOf(entry);
  expect(() => store.forget(entry.id)).toThrow(/regular/);
  expect(statSync(target).isDirectory()).toBe(true);
});

test("a failed second rename leaves only the original active, even after rebuilding", () => {
  const store = openStore();
  const original = store.put({ scope: "operator", title: "A", body: "first" });
  const rename = fs.renameSync;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === fileOf(original)) throw new Error("cannot mark original");
    rename(from, to);
  });
  try {
    expect(() => store.supersede(original.id, { title: "B", body: "second" })).toThrow(/cannot mark original/);
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
  }
  expect(readdirSync(join(memoryDir, "entries", "operator"))).toEqual([`${original.id}.md`]);
  closeStore(store);
  const reopened = openStore();
  expect(reopened.rebuildIndexFromFiles().indexed).toBe(1);
  expect(reopened.list()).toEqual([original]);
  expect(reopened.search("second")).toEqual([]);
});

test("a cache failure after both renames refreshes the open store on the next read", () => {
  const store = openStore();
  const original = store.put({ scope: "operator", title: "A", body: "first" });
  const db = new Database(store.path);
  try {
    db.exec(`CREATE TRIGGER reject_update BEFORE UPDATE OF superseded_by ON memory_entries
      BEGIN SELECT RAISE(ABORT, 'cache failure'); END`);
  } finally {
    db.close();
  }
  expect(() => store.supersede(original.id, { title: "B", body: "second" })).toThrow(/cache failure/);
  expect(store.list().map((entry) => entry.title)).toEqual(["B"]);
});

test("mirror publishing flushes before rename and leaves no temporary file on failure", () => {
  const store = openStore();
  store.put({ scope: "operator", title: "A", body: "first" });
  const mirror = join(home, "mirror");
  mkdirSync(mirror);
  const file = join(mirror, "operator.md");
  writeFileSync(file, "previous");
  const sync = spyOn(fs, "fsyncSync");
  const rename = spyOn(fs, "renameSync").mockImplementation(() => {
    expect(sync).toHaveBeenCalledTimes(1);
    throw new Error("cannot publish");
  });
  try {
    expect(() => store.syncMarkdownMirror(mirror)).toThrow(/cannot publish/);
    sync.mockImplementationOnce(() => { throw new Error("cannot flush"); });
    expect(() => store.syncMarkdownMirror(mirror)).toThrow(/cannot flush/);
    expect(rename).toHaveBeenCalledTimes(1);
  } finally {
    rename.mockRestore();
    sync.mockRestore();
  }
  expect(readdirSync(mirror)).toEqual(["operator.md"]);
  expect(readFileSync(file, "utf8")).toBe("previous");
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

describe("memory history", () => {
  const note = { scope: "operator", title: "A", body: "orchard" };
  const snaps = () => join(memoryDir, "history", "snapshots");
  const audit = () => readFileSync(join(memoryDir, "history", "audit.jsonl"), "utf8");

  test("undo restores search and appends attributed events across rebuilds", () => {
    const store = openStore();
    const first = store.put(note);
    const put = store.history()[0]!;
    expect(put).toMatchObject({ action: "put", beforeRevision: null, afterRevision: memoryEntryRevision(first) });
    store.undo(put.mutationId);
    expect(store.list()).toEqual([]);
    const second = store.put(note);
    const { entry } = store.supersede(second.id, { title: "B", body: "pear" });
    const swap = store.history({ entryId: entry.id })[0]!;
    const prefix = audit();
    closeStore(store);
    const writer = { kind: "flight", agentId: "agent", flightId: "flight" } as const;
    const next = new MemoryStore({ env, writer });
    open.push(next);
    next.rebuildIndexFromFiles();
    next.undo(swap.mutationId, swap.afterRevision);
    expect(next.search("pear")).toEqual([]);
    expect(next.list().map(e => e.id)).toEqual([second.id]);
    expect(next.get(entry.id)?.writers?.forgotten).toEqual(writer);
    expect(audit().startsWith(prefix)).toBe(true);
    expect(next.history({ scope: note.scope, entryId: second.id, limit: 1 })).toMatchObject([
      { action: "undo", targetMutationId: swap.mutationId, writer, undoable: false },
    ]);
    expect(() => next.undo(swap.mutationId)).toThrow(/already undone/);
    next.forget(second.id);
    next.forget(second.id);
    expect(next.history().filter(r => r.action === "forget")).toHaveLength(1);
    next.undo(next.history()[0]!.mutationId);
    expect(next.search("orchard").map(e => e.id)).toEqual([second.id]);
    expect(audit()).not.toContain(note.body);
  });

  test("sensitive mutations and credentials on either side never create recovery files", () => {
    const store = openStore();
    const secret = store.put({ ...note, body: "password=not-a-real-password" });
    store.supersede(secret.id, note);
    const other = store.put({ ...note, sensitive: true });
    store.supersede(other.id, { ...note, sourceRef: "Bearer placeholder" });
    expect(store.history()).toHaveLength(4);
    for (const item of store.history()) {
      expect(item).toMatchObject({ undoable: false, reason: "sensitive" });
      expect(() => store.undo(item.mutationId)).toThrow(/sensitive/);
    }
    expect(readdirSync(snaps())).toEqual([]);
    expect(audit()).not.toContain("password");
  });

  test("operator redaction purges only the target and survives even a returned snapshot", () => {
    const store = openStore();
    const original = store.put(note);
    store.forget(original.id);
    const { mutationId } = store.history()[0]!;
    const file = join(snaps(), readdirSync(snaps()).find(n => n.includes(mutationId))!);
    const data = readFileSync(file);
    expect(data.toString()).not.toContain(note.body);
    expect(() => store.redact(mutationId)).toThrow(/operator terminal/);
    const operator = new MemoryStore({ env, writer: { kind: "operator" } });
    open.push(operator);
    const prefix = audit();
    operator.redact(mutationId);
    expect(audit().startsWith(prefix)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(snaps())).toHaveLength(1);
    writeFileSync(file, data);
    expect(store.history()[1]).toMatchObject({ mutationId, undoable: false, reason: "redacted" });
    expect(() => store.undo(mutationId)).toThrow(/redacted/);
  });

  test("retention prunes snapshots without erasing audit evidence", () => {
    let now = Date.now();
    const store = new MemoryStore({ env, now: () => now });
    open.push(store);
    store.forget(store.put(note).id);
    const target = store.history()[0]!;
    now += 90 * DAY;
    expect(() => store.undo(target.mutationId)).toThrow(/expired/);
    store.put(note);
    expect(readdirSync(snaps())).toHaveLength(1);
    expect(store.history()[1]).toMatchObject({ undoable: false, reason: "expired" });
  });

  test("entry expiry and missing snapshots fail closed even inside the retention window", () => {
    let now = Date.now();
    const store = new MemoryStore({ env, now: () => now });
    open.push(store);
    store.forget(store.put({ ...note, ttlAt: now + DAY }).id);
    now += DAY;
    const expired = store.history()[0]!;
    expect(expired.undoable).toBe(false);
    expect(() => store.undo(expired.mutationId)).toThrow(/expired/);
    store.put(note);
    const latest = store.history()[0]!;
    rmSync(join(snaps(), readdirSync(snaps()).find(n => n.includes(latest.mutationId))!));
    expect(() => store.undo(latest.mutationId)).toThrow(/unavailable/);
  });

  test("undo checks freeze, caller revision and both fresh Markdown revisions", () => {
    const store = openStore();
    const old = store.put(note);
    const { entry } = store.supersede(old.id, { ...note, body: "pear" });
    const target = store.history()[0]!;
    const operator = new MemoryStore({ env, writer: { kind: "operator" } });
    open.push(operator);
    operator.setAgentWrites(note.scope, false);
    expect(() => store.undo(target.mutationId)).toThrow(/writes frozen/);
    operator.setAgentWrites(note.scope, true);
    expect(() => store.undo(target.mutationId, memoryEntryRevision(old))).toThrow(/read it again/);
    edit(entry, "pear", "plum");
    expect(() => store.undo(target.mutationId)).toThrow(/read it again/);
    edit(entry, "plum", "pear");
    edit(old, "orchard", "grove");
    expect(() => store.undo(target.mutationId)).toThrow(/read it again/);
    expect(store.history()).toHaveLength(2);
  });
});

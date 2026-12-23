import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMeshPeerLinks } from "../mesh-peer-link.js";
import { SPINE_SCHEMA_VERSION as BENCH_SCHEMA_VERSION } from "./bench/spine-schema.js";
import { openSpineKernel } from "./index.js";
import { createPeerChangeFilter, PEER_REPLICATED_SET_HASH, peerSnapshotEntries } from "./peer-changes.js";
import { SpinePeerMirror } from "./peer-mirror.js";
import { SPINE_SCHEMA_VERSION, SpineError, type SpineChangeEntry } from "./types.js";

describe("Spine downgrade fence (G1)", () => {
  test("bench schema re-exports the single SPINE_SCHEMA_VERSION constant", () => {
    expect(BENCH_SCHEMA_VERSION).toBe(SPINE_SCHEMA_VERSION);
  });

  test("upgrades v1 in place without replacing store identity or peer cursor", () => {
    const dir = mkdtempSync(join(tmpdir(), "spine-migrate-"));
    try {
      const dbPath = join(dir, "spine.sqlite");
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE store_meta(singleton INTEGER PRIMARY KEY, node_id TEXT, store_id TEXT,
        store_epoch INTEGER, schema_version INTEGER, min_retained_seq INTEGER);
        INSERT INTO store_meta VALUES(1,'n','old',4,1,0);
        CREATE TABLE peer_cursor(peer_node_id TEXT PRIMARY KEY,store_id TEXT,store_epoch INTEGER,
          seq INTEGER,sync_gen INTEGER,synced INTEGER,resyncs INTEGER,updated_at INTEGER,opaque_cursor TEXT);
        INSERT INTO peer_cursor VALUES('p','s',1,73,2,1,0,0,'unscoped');`);
      db.close();
      const k = openSpineKernel({ dbPath });
      try {
        expect(k.reader.head()).toMatchObject({ storeId: "old", storeEpoch: 4, schemaVersion: 2 });
        expect(new SpinePeerMirror(k.writer).readCursor("p")).toMatchObject({ seq: 73, replicatedSetHash: null });
        expect(k.reader.list("work").items).toEqual([]);
        expect(k.writer.db.query("SELECT 1 FROM pragma_table_info('peer_cursor') WHERE name='opaque_cursor'").all()).toEqual([]);
      } finally { k.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("preflight rejects newer schema_version before WAL pragma or DDL mutates disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "spine-fence-"));
    try {
      const dbPath = join(dir, "spine.sqlite");
      openSpineKernel({ dbPath, nodeId: "node-a" }).close();

      const raw = new Database(dbPath);
      raw.exec(`
        UPDATE store_meta SET schema_version = 99;
        DROP INDEX idx_show_created;
        ALTER TABLE show RENAME COLUMN created_at TO born;
        PRAGMA journal_mode = DELETE;
      `);
      expect((raw.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("delete");
      expect((raw.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'idx_show_created'").get() as { n: number }).n).toBe(0);
      raw.close();

      let caught: unknown = null;
      try {
        openSpineKernel({ dbPath, nodeId: "node-a" });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(SpineError);
      expect((caught as SpineError).status).toBe(503);
      expect((caught as SpineError).code).toBe("schema_version_unsupported");

      // Confirm zero on-disk mutation: journal mode stayed DELETE and dropped index stayed absent.
      const verify = new Database(dbPath, { readonly: true });
      expect((verify.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("delete");
      expect((verify.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'idx_show_created'").get() as { n: number }).n).toBe(0);
      verify.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preflight rejects newer uncheckpointed WAL store with zero disk mutation", () => {
    const dir = mkdtempSync(join(tmpdir(), "spine-fence-wal-"));
    try {
      const sourcePath = join(dir, "source.sqlite");
      const dbPath = join(dir, "spine.sqlite");
      openSpineKernel({ dbPath: sourcePath, nodeId: "node-a" }).close();

      const raw = new Database(sourcePath);
      raw.exec("PRAGMA journal_mode = WAL; UPDATE store_meta SET schema_version = 99;");
      copyFileSync(sourcePath, dbPath);
      copyFileSync(`${sourcePath}-wal`, `${dbPath}-wal`);
      raw.close();

      const beforeHash = Bun.hash(readFileSync(dbPath));
      const beforeWalSize = statSync(`${dbPath}-wal`).size;
      expect(beforeWalSize).toBeGreaterThan(0);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);

      let caught: unknown = null;
      try {
        openSpineKernel({ dbPath, nodeId: "node-a" });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(SpineError);
      expect((caught as SpineError).code).toBe("schema_version_unsupported");
      expect(Bun.hash(readFileSync(dbPath))).toBe(beforeHash);
      expect(statSync(`${dbPath}-wal`).size).toBe(beforeWalSize);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("valid checkpointed WAL store copied without sidecars opens cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "spine-restored-wal-"));
    try {
      const sourcePath = join(dir, "source.sqlite");
      const restoredPath = join(dir, "restored %?#.sqlite");
      const source = openSpineKernel({ dbPath: sourcePath, nodeId: "node-a" });
      source.writer.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      source.close();

      copyFileSync(sourcePath, restoredPath);
      expect(existsSync(`${restoredPath}-wal`)).toBe(false);
      expect(existsSync(`${restoredPath}-shm`)).toBe(false);

      const restored = openSpineKernel({ dbPath: restoredPath, nodeId: "node-a" });
      try {
        expect(restored.reader.head().seq).toBe(0);
      } finally {
        restored.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Peer mirror authority, revocation fencing, and set negotiation (G5)", () => {
  const entry = (
    seq: number,
    id = "m1",
    coll: SpineChangeEntry["coll"] = "message",
    record: Record<string, unknown> = { id },
  ): SpineChangeEntry => ({
    seq,
    ts: 1000 + seq,
    coll,
    id,
    rev: seq,
    op: "put",
    record,
  });

  test("excludes non-authority shared conversations in both live filter and initial snapshot", () => {
    const k = openSpineKernel({ dbPath: ":memory:", nodeId: "A" });
    try {
      k.writer.commit({
        op: "conversation.put",
        idem: "conv-foreign",
        record: {
          id: "conv-b",
          kind: "channel",
          title: "Foreign Shared",
          visibility: "workspace",
          shareMode: "shared",
          authorityNodeId: "B",
        },
      });
      k.writer.commit({
        op: "message.post",
        idem: "msg-foreign",
        record: {
          id: "msg-b1",
          conversationId: "conv-b",
          actorId: "art",
          originNodeId: "A",
          class: "agent",
          body: "hello",
          visibility: "workspace",
          policy: "durable",
          createdAt: 1000,
        },
      });

      const filter = createPeerChangeFilter({ reader: k.reader, localNodeId: "A" });
      const changes = k.reader.changes({ after: 0 }).changes;
      const liveIds = changes.map((c) => filter(c)).filter(Boolean).map((c) => c!.id);
      const snapIds = [...peerSnapshotEntries(k.reader, "A", k.reader.head().seq)].map((c) => c.id);

      expect(liveIds).not.toContain("conv-b");
      expect(liveIds).not.toContain("msg-b1");
      expect(snapIds).not.toContain("conv-b");
      expect(snapIds).not.toContain("msg-b1");
    } finally {
      k.close();
    }
  });

  test("revocation purges mirror and fences late in-flight responses and stale generations", async () => {
    const k = openSpineKernel({ dbPath: ":memory:", nodeId: "A" });
    try {
      const mirror = new SpinePeerMirror(k.writer);
      const storeOld = { storeId: "old-store", storeEpoch: 1 };
      const storeNew = { storeId: "new-store", storeEpoch: 1 };

      // 1. Late-resolving fetch after revoke + forgetPeer cannot recreate rows or cursor.
      let peers = [{ nodeId: "P", keyId: "k1", label: "Peer P", brokerUrl: "http://peer.invalid" }];
      let resolveFetch!: (response: Response) => void;
      let capturedSignal!: AbortSignal;

      const links = createMeshPeerLinks({
        mirror,
        listPeers: () => peers,
        peerFetch: (_url, _path, opts) => {
          capturedSignal = opts.signal!;
          return new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          });
        },
      });

      peers = [];
      links.reconcile();
      expect(capturedSignal.aborted).toBe(true);
      expect(mirror.readCursor("P")).toBeNull();

      resolveFetch(
        new Response(
          `event: snapshot\ndata: ${JSON.stringify(entry(1))}\n\nevent: snapshot-end\ndata: {"seq":1}\n\n`,
          { headers: { "scout-store": "old-store:1" } },
        ),
      );
      await Bun.sleep(20);
      expect(mirror.readCursor("P")).toBeNull();
      expect(mirror.list()).toHaveLength(0);
      links.stop();

      // 2. Monotonic syncGen across forgetPeer/re-enrollment blocks stale store/gen writes & finishes.
      const gOld = mirror.beginSnapshot("P", storeOld, { enrollmentToken: mirror.enrollmentToken("P"), previous: mirror.readCursor("P") })!;
      mirror.forgetPeer("P");
      expect(mirror.beginSnapshot("P", storeOld, { enrollmentToken: 0, previous: null })).toBeNull();
      expect(mirror.readCursor("P")).toBeNull();
      const gFresh = mirror.beginSnapshot("P", storeNew, { enrollmentToken: mirror.enrollmentToken("P"), previous: mirror.readCursor("P") })!;
      expect(gFresh).toBeGreaterThan(gOld);
      mirror.finishSnapshot("P", storeNew, 8, { enrollmentToken: mirror.enrollmentToken("P"), syncGen: gFresh });
      mirror.applyEntries("P", storeNew, [entry(9, "m-new")], { enrollmentToken: mirror.enrollmentToken("P"), cursorSeq: 9, syncGen: gFresh });

      const fresh = { enrollmentToken: mirror.enrollmentToken("P"), syncGen: gFresh };
      mirror.advanceCursor("P", storeNew, 999, { ...fresh, enrollmentToken: 0 });
      mirror.finishSnapshot("P", storeNew, 1, fresh);
      expect(mirror.readCursor("P")?.seq).toBe(9);

      // Stale snapshot write and finish from gOld must be rejected without touching rows or cursor.
      const staleApply = mirror.applyEntries("P", storeOld, [entry(1, "m-old")], { enrollmentToken: 0, snapshot: true, syncGen: gOld });
      expect(staleApply.applied).toBe(0);
      mirror.finishSnapshot("P", storeOld, 1, { enrollmentToken: mirror.enrollmentToken("P"), syncGen: gOld });
      expect(mirror.readCursor("P")?.storeId).toBe("new-store");
      expect(mirror.readCursor("P")?.seq).toBe(9);
      expect(mirror.list().map((r) => r.id)).toEqual(["m-new"]);
    } finally {
      k.close();
    }
  });

  test("persists replicatedSetHash and forces fresh snapshot when cursor set hash is absent or stale", async () => {
    const k = openSpineKernel({ dbPath: ":memory:", nodeId: "A" });
    try {
      const mirror = new SpinePeerMirror(k.writer);
      const store = { storeId: "S", storeEpoch: 1 };
      const g = mirror.beginSnapshot("P", store, { enrollmentToken: mirror.enrollmentToken("P"), previous: mirror.readCursor("P") })!;
      mirror.finishSnapshot("P", store, 42, { enrollmentToken: mirror.enrollmentToken("P"), syncGen: g });
      expect(mirror.readCursor("P")?.replicatedSetHash).toBe(PEER_REPLICATED_SET_HASH);

      // Simulate legacy v1 cursor with NULL replicated_set_hash.
      k.writer.db.query("UPDATE peer_cursor SET replicated_set_hash = NULL WHERE peer_node_id = 'P'").run();
      let requestedPath = "";
      const links = createMeshPeerLinks({
        mirror,
        listPeers: () => [{ nodeId: "P", keyId: "k1", label: "Peer P", brokerUrl: "http://peer.invalid" }],
        peerFetch: async (_url, path) => {
          requestedPath = decodeURIComponent(path);
          return new Response(null, { status: 409 });
        },
      });
      await Bun.sleep(20);
      links.stop();

      // Must NOT send ?after=... when replicated_set_hash is missing/mismatched.
      expect(requestedPath).not.toContain("after=");
      expect(requestedPath).toContain(`set=${PEER_REPLICATED_SET_HASH}`);

      // Unrecognized collection must NOT advance cursorSeq and must invalidate synced state.
      const res = mirror.applyEntries(
        "P",
        store,
        [{ seq: 43, ts: 2000, coll: "grant", id: "dec-1", rev: 1, op: "put", record: { id: "dec-1" } }],
        { enrollmentToken: mirror.enrollmentToken("P"), cursorSeq: 43, syncGen: g },
      );
      expect(res.ignored).toBe(1);
      expect(res.incompatible).toBe(true);
      expect(mirror.readCursor("P")?.seq).toBe(42);
      expect(mirror.readCursor("P")?.synced).toBe(false);
      expect(mirror.readCursor("P")?.replicatedSetHash).toBeNull();
    } finally {
      k.close();
    }
  });

  test("incompatible collection in peer stream halts consumption before snapshot-end or cursor frames advance", async () => {
    const k = openSpineKernel({ dbPath: ":memory:", nodeId: "A" });
    try {
      const mirror = new SpinePeerMirror(k.writer);
      let cancelled = false;
      const frames: Array<[string, unknown]> = [
        ["snapshot", { seq: 42, coll: "grant", id: "d", rev: 1, op: "put", ts: 1, record: { id: "d" } }],
        ["snapshot-end", { seq: 42 }],
        ["change", { seq: 43, coll: "grant", id: "d", rev: 1, op: "put", ts: 2, record: { id: "d" } }],
        ["cursor", { seq: 44 }],
      ];
      const payload = frames
        .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        .join("");
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(payload));
        },
        cancel() {
          cancelled = true;
        },
      });
      const links = createMeshPeerLinks({
        mirror,
        listPeers: () => [{ nodeId: "P", keyId: "k1", brokerUrl: "http://peer.invalid" }],
        peerFetch: async () => new Response(body, { headers: { "scout-store": "S:1", "scout-replicated-set": PEER_REPLICATED_SET_HASH } }),
      });

      await Bun.sleep(40);
      const cursor = mirror.readCursor("P");
      expect(cancelled).toBe(true);
      expect(cursor?.seq ?? 0).toBe(0);
      expect(cursor?.synced ?? false).toBe(false);
      expect(mirror.list()).toHaveLength(0);
      links.stop();
    } finally {
      k.close();
    }
  });
});

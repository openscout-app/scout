import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
      const gOld = mirror.beginSnapshot("P", storeOld);
      mirror.forgetPeer("P");
      const gFresh = mirror.beginSnapshot("P", storeNew);
      expect(gFresh).toBeGreaterThan(gOld);
      mirror.finishSnapshot("P", storeNew, 8, gFresh);
      mirror.applyEntries("P", storeNew, [entry(9, "m-new")], { cursorSeq: 9, syncGen: gFresh });

      // Stale snapshot write and finish from gOld must be rejected without touching rows or cursor.
      const staleApply = mirror.applyEntries("P", storeOld, [entry(1, "m-old")], { snapshot: true, syncGen: gOld });
      expect(staleApply.applied).toBe(0);
      mirror.finishSnapshot("P", storeOld, 1, gOld);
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
      const g = mirror.beginSnapshot("P", store);
      mirror.finishSnapshot("P", store, 42, g);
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

      // Unrecognized collection must NOT advance cursorSeq.
      const res = mirror.applyEntries(
        "P",
        store,
        [{ seq: 43, ts: 2000, coll: "decision", id: "dec-1", rev: 1, op: "put", record: { id: "dec-1" } }],
        { cursorSeq: 43, syncGen: g },
      );
      expect(res.ignored).toBe(1);
      expect(mirror.readCursor("P")?.seq).toBe(42);
    } finally {
      k.close();
    }
  });
});

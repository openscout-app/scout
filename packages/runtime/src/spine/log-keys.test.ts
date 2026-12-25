import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { assertAction, assertPlan } from "../sql-gate.js";
import {
  openSpineKernel,
  SPINE_LOG_FULL_KEY_SQL,
  SPINE_LOG_KEY_EXPIRE_SQL,
  SPINE_LOG_KEY_MAX_BATCH,
  SPINE_LOG_KEY_PAGE_SQL,
  SPINE_LOG_KEY_UPDATE_SQL,
  spineLogKey,
  type SpineCommand,
  type SpineKernel,
} from "./index.js";

const DAY = 24 * 60 * 60 * 1000;
const dirs: string[] = [];
const kernels: SpineKernel[] = [];

afterEach(() => {
  while (kernels.length) {
    try { kernels.pop()!.close(); } catch {}
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function createKernel(): SpineKernel {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-log-keys-"));
  dirs.push(dir);
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_1", synchronous: "NORMAL", readerPoolSize: 1 });
  kernels.push(kernel);
  return kernel;
}

const put = (id: string, name = id): SpineCommand => ({
  op: "node.put", idem: `idem_${id}`, record: { id, meshId: "m1", name, advertiseScope: "local" },
}) as SpineCommand;
const fullKey = (id: string) => JSON.stringify([null, "node.put", `idem_${id}`]);

type Key = Uint8Array | string | null;
const keys = (kernel: SpineKernel): Key[] =>
  kernel.writer.db.query<{ idem: Key }>("SELECT idem FROM log ORDER BY seq").all().map((row) => row.idem);

/** Rewrites the log rows of these nodes as an older build stored them. */
function storeFullKeys(kernel: SpineKernel, ids: readonly string[]): void {
  for (const id of ids) kernel.writer.db.query("UPDATE log SET idem = ?1 WHERE coll = 'node' AND id = ?2").run(fullKey(id), id);
}

const dropReceipts = (kernel: SpineKernel) => kernel.writer.db.exec("DELETE FROM request_receipt");
const expired = expect.objectContaining({ code: "idempotency_expired", status: 409 });

describe("Spine log keys", () => {
  test("a commit stores a 16-byte digest of its key, and a late retry is still refused", () => {
    const kernel = createKernel();
    kernel.writer.commit(put("a"));
    const [stored] = keys(kernel);
    expect(stored).toBeInstanceOf(Uint8Array);
    expect((stored as Uint8Array).byteLength).toBe(16);
    expect(kernel.writer.commit(put("a")).replayed).toBe(true);
    dropReceipts(kernel);
    const head = kernel.reader.head();
    expect(() => kernel.writer.commit(put("a", "again"))).toThrow(expired);
    expect(kernel.reader.head()).toEqual(head);
  });

  test("a full key from an older build refuses a late retry before and after it is shortened", () => {
    const kernel = createKernel();
    kernel.writer.commit(put("a"));
    kernel.writer.commit(put("b"));
    const digests = keys(kernel);
    // Guards the fixture: the older form must be the text the digest was made from.
    expect(digests.map((key) => Buffer.from(key as Uint8Array).toString("hex")))
      .toEqual(["a", "b"].map((id) => Buffer.from(spineLogKey(fullKey(id))).toString("hex")));
    storeFullKeys(kernel, ["a", "b"]);
    dropReceipts(kernel);
    const head = kernel.reader.head();
    expect(() => kernel.writer.commit(put("a", "again"))).toThrow(expired);

    expect(kernel.writer.compactLogKeys()).toEqual({ examined: 2, deleted: 2, cycleComplete: true });
    expect(keys(kernel)).toEqual(digests);
    expect(() => kernel.writer.commit(put("a", "again"))).toThrow(expired);
    expect(kernel.reader.head()).toEqual(head);
    expect(kernel.writer.compactLogKeys()).toEqual({ examined: 0, deleted: 0, cycleComplete: true });
  });

  test("a full key whose digest another row holds is dropped, not fatal", () => {
    const kernel = createKernel();
    kernel.writer.commit(put("a"));
    kernel.writer.commit(put("b"));
    kernel.writer.db.query("UPDATE log SET idem = ?1 WHERE id = 'b'").run(fullKey("a"));
    expect(kernel.writer.compactLogKeys().deleted).toBe(1);
    expect(keys(kernel)).toEqual([spineLogKey(fullKey("a")), null]);
  });

  test("a row log retention has passed gives up its key; a younger row keeps it", () => {
    const kernel = createKernel();
    const now = Date.now();
    // A member put is a row retention keeps.
    kernel.writer.commit({ op: "conversation.put", idem: "conv", ts: now - 30 * DAY, record: { id: "conv_1", kind: "direct", title: "DM", visibility: "private", shareMode: "local", authorityNodeId: "node_1" } } as SpineCommand);
    kernel.writer.commit({ op: "member.put", idem: "member", ts: now - 30 * DAY, record: { conversationId: "conv_1", actorId: "actor_1", readSeq: 0, lastReadAt: 1 } } as SpineCommand);
    kernel.writer.commit({ ...put("young"), ts: now } as SpineCommand);
    expect(kernel.writer.compactLogRetention({ cutoff: now - 7 * DAY })).toMatchObject({ examined: 2, deleted: 1 });
    const [member, young] = keys(kernel);
    expect(member).toBeNull();
    expect(young).toBeInstanceOf(Uint8Array);

    // An older build passed the same row but left its full key.
    kernel.writer.db.exec("UPDATE log SET idem = '[\"old\"]' WHERE coll = 'member'");
    expect(kernel.writer.compactLogKeys()).toEqual({ examined: 1, deleted: 1, cycleComplete: true });
    expect(keys(kernel)).toEqual([null, young!]);
  });

  test("shortens keys in bounded steps without a cursor, and logs nothing", () => {
    const kernel = createKernel();
    const ids = Array.from({ length: 11 }, (_, n) => `node_${n}`);
    for (const id of ids) kernel.writer.commit(put(id));
    const digests = keys(kernel);
    storeFullKeys(kernel, ids);
    const head = kernel.reader.head();
    const examined: number[] = [];
    for (;;) {
      const step = kernel.writer.compactLogKeys({ limit: 4 });
      examined.push(step.examined);
      if (step.cycleComplete) break;
    }
    expect(examined).toEqual([4, 4, 3]);
    expect(keys(kernel)).toEqual(digests);
    expect(kernel.reader.head()).toEqual(head);
  });

  test("searches an index in every statement, and a step's statement count does not grow with its rows", () => {
    const kernel = createKernel();
    const ids = Array.from({ length: SPINE_LOG_KEY_MAX_BATCH + 5 }, (_, n) => `node_${n}`);
    for (const id of ids) kernel.writer.commit(put(id));
    storeFullKeys(kernel, ids);
    const db = new Database(kernel.writer.dbPath, { readonly: true });
    assertPlan(db, SPINE_LOG_FULL_KEY_SQL, { params: ["k"] });
    assertPlan(db, SPINE_LOG_KEY_PAGE_SQL, { params: [250] });
    assertPlan(db, SPINE_LOG_KEY_EXPIRE_SQL, { params: [0, 250] });
    assertPlan(db, SPINE_LOG_KEY_UPDATE_SQL, { params: ['[[1,"00"]]'] });
    db.close();
    const steps = (limit: number) => {
      const step = kernel.writer.compactLogKeys({ limit });
      expect(step.deleted).toBe(Math.min(limit, SPINE_LOG_KEY_MAX_BATCH));
    };
    // BEGIN, the retained minimum, page, update and COMMIT.
    assertAction(kernel.writer.db as unknown as Database, () => steps(5), { statements: 5 });
    storeFullKeys(kernel, ids);
    assertAction(kernel.writer.db as unknown as Database, () => steps(10_000), { statements: 5 });
  });
});

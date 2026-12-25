import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { assertAction, assertPlan } from "../sql-gate.js";
import {
  openSpineKernel,
  SPINE_BODY_COMPACTION_CYCLE_MS,
  SPINE_BODY_COMPACTION_MAX_BATCH,
  SPINE_BODY_COMPACTION_PAGE_SQL,
  SPINE_BODY_COMPACTION_UPDATE_SQL,
  spineInlineBodySql,
  type SpineCommand,
  type SpineKernel,
} from "./index.js";

const NOW = 1_800_000_000_000;
const dirs: string[] = [];
const kernels: SpineKernel[] = [];

afterEach(() => {
  while (kernels.length) {
    try { kernels.pop()!.close(); } catch {}
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function createKernel(): SpineKernel {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-bodies-"));
  dirs.push(dir);
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_1", synchronous: "NORMAL", readerPoolSize: 1 });
  kernels.push(kernel);
  return kernel;
}

function post(kernel: SpineKernel, id: string, body: string, conversationId = "conv_1"): void {
  kernel.writer.commit({
    op: "message.post", idem: `post_${id}`,
    record: { id, conversationId, actorId: "operator", originNodeId: "node_1", class: "agent", body, visibility: "workspace", policy: "durable", createdAt: 1_000 },
  } as SpineCommand);
}

/** Puts back the second copy, as an older build stored it. */
function restoreSecondCopies(kernel: SpineKernel): void {
  kernel.writer.db.exec("UPDATE message SET body = json_extract(data_json, '$.body') WHERE body_ref_only = 0");
}

const rows = (kernel: SpineKernel) => kernel.writer.db.query<{ id: string; body: string | null; rev: number; data_json: string }>(
  "SELECT id, body, rev, data_json FROM message ORDER BY conversation_id, seq").all();

describe("Spine message body compaction", () => {
  test("a new message keeps its text in the record only, and reads back whole", () => {
    const kernel = createKernel();
    const large = "x".repeat(200_000);
    post(kernel, "msg_inline", "hello \"there\"\né");
    post(kernel, "msg_empty", "");
    post(kernel, "msg_blob", large);
    expect(rows(kernel).map(({ id, body }) => [id, body])).toEqual([["msg_inline", ""], ["msg_empty", ""], ["msg_blob", null]]);
    expect(kernel.reader.get("message", "msg_inline").record!.body).toBe("hello \"there\"\né");
    expect(kernel.reader.get("message", "msg_empty").record!.body).toBe("");
    expect(kernel.reader.get("message", "msg_blob", { hydrateBlob: true }).record!.body === large).toBe(true);
    expect(kernel.writer.db.query<{ body: string | null }>(`SELECT ${spineInlineBodySql("m")} AS body FROM message m ORDER BY seq`).all())
      .toEqual([{ body: "hello \"there\"\né" }, { body: "" }, { body: null }]);
  });

  test("empties a second copy that equals the record, and leaves every other byte alone", () => {
    const kernel = createKernel();
    post(kernel, "msg_same", "same text");
    post(kernel, "msg_differs", "record text");
    post(kernel, "msg_blob", "x".repeat(200_000));
    restoreSecondCopies(kernel);
    kernel.writer.db.exec("UPDATE message SET body = 'other text' WHERE id = 'msg_differs'");
    const before = rows(kernel);
    const read = (id: string) => kernel.reader.get("message", id);
    const reads = before.map(({ id }) => read(id));
    const head = kernel.reader.head();

    expect(kernel.writer.compactMessageBodies({ now: NOW })).toEqual({ examined: 3, deleted: 1, cycleComplete: true });
    expect(rows(kernel)).toEqual(before.map((row) => row.id === "msg_same" ? { ...row, body: "" } : row));
    expect(before.map(({ id }) => read(id))).toEqual(reads);
    expect(kernel.reader.head()).toEqual(head);
  });

  test("resumes across bounded steps and conversations, then rests until the next cycle", () => {
    const kernel = createKernel();
    for (let n = 0; n < 11; n += 1) post(kernel, `msg_${n}`, `text ${n}`, `conv_${n % 3}`);
    restoreSecondCopies(kernel);
    const examined: number[] = [];
    let deleted = 0;
    for (;;) {
      const step = kernel.writer.compactMessageBodies({ now: NOW, limit: 3 });
      examined.push(step.examined);
      deleted += step.deleted;
      if (step.cycleComplete) break;
    }
    expect(examined).toEqual([3, 3, 3, 2]);
    expect(deleted).toBe(11);
    expect(kernel.writer.compactMessageBodies({ now: NOW + 1 })).toEqual({ examined: 0, deleted: 0, cycleComplete: true });
    expect(kernel.writer.compactMessageBodies({ now: NOW + SPINE_BODY_COMPACTION_CYCLE_MS }))
      .toEqual({ examined: 11, deleted: 0, cycleComplete: true });
  });

  test("a failed step changes nothing and is retried from the same place", () => {
    const kernel = createKernel();
    post(kernel, "msg_1", "one");
    post(kernel, "msg_2", "two");
    restoreSecondCopies(kernel);
    kernel.writer.db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON message BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    expect(() => kernel.writer.compactMessageBodies({ now: NOW })).toThrow("disk full");
    kernel.writer.db.exec("DROP TRIGGER refuse");
    expect(kernel.writer.compactMessageBodies({ now: NOW }).deleted).toBe(2);
  });

  test("searches an index in every statement, and a step's statement count does not grow with its rows", () => {
    const kernel = createKernel();
    for (let n = 0; n < SPINE_BODY_COMPACTION_MAX_BATCH + 5; n += 1) post(kernel, `msg_${n}`, `text ${n}`);
    restoreSecondCopies(kernel);
    const db = new Database(kernel.writer.dbPath, { readonly: true });
    assertPlan(db, SPINE_BODY_COMPACTION_PAGE_SQL, { params: ["", 0, 25] });
    assertPlan(db, SPINE_BODY_COMPACTION_UPDATE_SQL, { params: ["", 0, "conv_1", 25] });
    db.close();
    // BEGIN, page, update, its change count and COMMIT.
    const step = assertAction(kernel.writer.db as unknown as Database,
      () => kernel.writer.compactMessageBodies({ now: NOW, limit: 10_000 }), { statements: 5 });
    expect(step).toEqual({ examined: SPINE_BODY_COMPACTION_MAX_BATCH, deleted: SPINE_BODY_COMPACTION_MAX_BATCH, cycleComplete: false });
  });
});

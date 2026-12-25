import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { assertAction, assertPlan } from "../sql-gate.js";
import {
  openSpineKernel,
  SPINE_ACCEPTANCE_HOLDERS_SQL,
  SPINE_RECEIPT_COMPACTION_CYCLE_MS,
  SPINE_RECEIPT_COMPACTION_LOG_SQL,
  SPINE_RECEIPT_COMPACTION_MAX_BATCH,
  SPINE_RECEIPT_COMPACTION_MESSAGES_SQL,
  SPINE_RECEIPT_COMPACTION_PAGE_SQL,
  SPINE_RECEIPT_COMPACTION_UPDATE_SQL,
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
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-receipts-"));
  dirs.push(dir);
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_1", synchronous: "NORMAL", readerPoolSize: 1 });
  kernels.push(kernel);
  return kernel;
}

let idem = 0;
function commit(kernel: SpineKernel, cmd: Record<string, unknown>): void {
  idem += 1;
  kernel.writer.commit({ idem: `idem_${idem}`, ...cmd } as SpineCommand);
}

function message(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, conversationId: "conv_1", actorId: "operator", originNodeId: "node_1", class: "agent", body: `body of ${id}`,
    visibility: "workspace", policy: "durable", createdAt: 1_000,
    metadata: { scoutAcceptance: { version: 1, requestId: id } }, ...extra,
  };
}

function invocation(kernel: SpineKernel, id: string, createdAt: number, messageId: string | undefined, receipt?: unknown): void {
  commit(kernel, {
    op: "invocation.create",
    record: {
      id, requesterId: "operator", requesterNodeId: "node_1", targetActorId: "agent_1", action: "consult", task: "t", createdAt,
      ...(messageId ? { messageId } : {}),
      metadata: { keep: id, ...(receipt === undefined ? {} : { acceptedDeliveryReceipt: receipt }) },
    },
  });
}

/** `count` asks, each with its message and a full copy of it. */
function seedAsks(kernel: SpineKernel, count: number): void {
  for (let n = 0; n < count; n += 1) {
    const suffix = String(n).padStart(3, "0");
    commit(kernel, { op: "message.post", record: message(`msg_${suffix}`) });
    // Pairs share a timestamp, so the walk has to page inside a tie.
    invocation(kernel, `inv_${suffix}`, 1_000 + Math.floor(n / 2), `msg_${suffix}`, message(`msg_${suffix}`));
  }
}

const receiptOf = (kernel: SpineKernel, id: string) =>
  (kernel.reader.get("invocation", id).record?.metadata as Record<string, unknown>).acceptedDeliveryReceipt;

describe("Spine invocation receipt compaction", () => {
  test("replaces only a copy that equals the stored message, and leaves every other byte alone", () => {
    const kernel = createKernel();
    const large = "x".repeat(200_000);
    commit(kernel, { op: "message.post", record: message("msg_same") });
    commit(kernel, { op: "message.post", record: message("msg_edited", { metadata: { scoutAcceptance: { version: 1, requestId: "msg_edited" }, later: true } }) });
    commit(kernel, { op: "message.post", record: message("msg_blob", { body: large }) });
    invocation(kernel, "inv_same", 1, "msg_same", message("msg_same"));
    invocation(kernel, "inv_edited", 2, "msg_edited", message("msg_edited"));
    invocation(kernel, "inv_blob", 3, "msg_blob", message("msg_blob", { body: large }));
    invocation(kernel, "inv_missing", 4, "msg_missing", message("msg_missing"));
    invocation(kernel, "inv_other", 5, "msg_same", message("msg_edited"));
    invocation(kernel, "inv_none", 6, "msg_same");
    const before = kernel.reader.get("invocation", "inv_same");
    const heads: number[] = [];
    kernel.writer.subscribeHead((head) => { heads.push(head); });

    expect(kernel.writer.compactInvocationReceipts({ now: NOW })).toEqual({ examined: 6, deleted: 1, cycleComplete: true });
    expect(receiptOf(kernel, "inv_same")).toEqual({ $ref: "message", id: "msg_same" });
    expect(receiptOf(kernel, "inv_edited")).toEqual(message("msg_edited"));
    expect(receiptOf(kernel, "inv_blob")).toEqual(message("msg_blob", { body: large }));
    expect(receiptOf(kernel, "inv_missing")).toEqual(message("msg_missing"));
    expect(receiptOf(kernel, "inv_other")).toEqual(message("msg_edited"));
    expect(receiptOf(kernel, "inv_none")).toBeUndefined();

    const after = kernel.reader.get("invocation", "inv_same");
    expect({ ...after.record, metadata: null }).toEqual({ ...before.record, metadata: null });
    expect((after.record!.metadata as Record<string, unknown>).keep).toBe("inv_same");
    // Change readers see one `put` at the row's new rev.
    const row = kernel.writer.db.query<{ rev: number }>("SELECT rev FROM invocation WHERE id = 'inv_same'").get()!;
    const last = kernel.writer.db.query<{ seq: number; coll: string; id: string; rev: number; op: string }>(
      "SELECT seq, coll, id, rev, op FROM log ORDER BY seq DESC LIMIT 1").get()!;
    expect(last).toEqual({ seq: last.seq, coll: "invocation", id: "inv_same", rev: row.rev, op: "put" });
    expect(row.rev).toBe(2);
    expect(heads).toEqual([last.seq]);
  });

  test("resumes across bounded steps, then rests until the next cycle", () => {
    const kernel = createKernel();
    seedAsks(kernel, 11);
    const examined: number[] = [];
    let deleted = 0;
    for (;;) {
      const step = kernel.writer.compactInvocationReceipts({ now: NOW, limit: 3 });
      examined.push(step.examined);
      deleted += step.deleted;
      if (step.cycleComplete) break;
    }
    expect(examined).toEqual([3, 3, 3, 2]);
    expect(deleted).toBe(11);
    expect(kernel.writer.compactInvocationReceipts({ now: NOW + 1 })).toEqual({ examined: 0, deleted: 0, cycleComplete: true });
    // The next cycle reads the rows again and has nothing left to change.
    expect(kernel.writer.compactInvocationReceipts({ now: NOW + SPINE_RECEIPT_COMPACTION_CYCLE_MS }))
      .toEqual({ examined: 11, deleted: 0, cycleComplete: true });
  });

  test("a failed step changes nothing and is retried from the same place", () => {
    const kernel = createKernel();
    seedAsks(kernel, 2);
    kernel.writer.db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON invocation BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    expect(() => kernel.writer.compactInvocationReceipts({ now: NOW })).toThrow("disk full");
    expect(receiptOf(kernel, "inv_000")).toEqual(message("msg_000"));
    kernel.writer.db.exec("DROP TRIGGER refuse");
    expect(kernel.writer.compactInvocationReceipts({ now: NOW }).deleted).toBe(2);
  });

  test("searches an index in every statement, and a step's statement count does not grow with its rows", () => {
    const kernel = createKernel();
    seedAsks(kernel, SPINE_RECEIPT_COMPACTION_MAX_BATCH + 5);
    const db = new Database(kernel.writer.dbPath, { readonly: true });
    assertPlan(db, SPINE_RECEIPT_COMPACTION_PAGE_SQL, { params: [0, "", 25] });
    assertPlan(db, SPINE_RECEIPT_COMPACTION_MESSAGES_SQL, { params: ['["msg_000"]'] });
    assertPlan(db, SPINE_RECEIPT_COMPACTION_UPDATE_SQL, { params: ['["inv_000"]'] });
    assertPlan(db, SPINE_RECEIPT_COMPACTION_LOG_SQL, { params: ['["inv_000"]', NOW] });
    assertPlan(db, SPINE_ACCEPTANCE_HOLDERS_SQL, { params: ['["msg_000"]'] });
    db.close();
    // BEGIN, page, messages, update, log, the new head and COMMIT.
    const step = assertAction(kernel.writer.db as unknown as Database,
      () => kernel.writer.compactInvocationReceipts({ now: NOW, limit: 10_000 }), { statements: 7 });
    expect(step).toEqual({ examined: SPINE_RECEIPT_COMPACTION_MAX_BATCH, deleted: SPINE_RECEIPT_COMPACTION_MAX_BATCH, cycleComplete: false });
  });

  test("names the messages that still hold an acceptance envelope", () => {
    const kernel = createKernel();
    commit(kernel, { op: "message.post", record: message("msg_with") });
    commit(kernel, { op: "message.post", record: message("msg_without", { metadata: {} }) });
    expect([...kernel.reader.acceptanceHolders(["msg_with", "msg_without", "msg_absent"])]).toEqual(["msg_with"]);
    expect(kernel.reader.acceptanceHolders([]).size).toBe(0);
  });
});

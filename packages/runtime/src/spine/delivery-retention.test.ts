import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertAction, assertPlan } from "../sql-gate.js";
import {
  openSpineKernel,
  SPINE_DELIVERY_RETENTION_CYCLE_MS,
  SPINE_DELIVERY_RETENTION_DELETE_SQL,
  SPINE_DELIVERY_RETENTION_MAX_BATCH,
  SPINE_DELIVERY_RETENTION_PAGE_SQL,
  SPINE_DELIVERY_RETENTION_START,
  SPINE_DELIVERY_RETENTION_TOMBSTONE_SQL,
  type SpineCommand,
  type SpineKernel,
} from "./index.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const OLD = NOW - 30 * DAY;
const CUTOFF = NOW - 14 * DAY;

const dirs: string[] = [];
const kernels: SpineKernel[] = [];

afterEach(() => {
  while (kernels.length) {
    try { kernels.pop()!.close(); } catch {}
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function createKernel(): { kernel: SpineKernel; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-delivery-retention-"));
  dirs.push(dir);
  const path = join(dir, "spine.sqlite");
  const kernel = openSpineKernel({ dbPath: path, nodeId: "node_delivery_test", synchronous: "NORMAL", readerPoolSize: 1 });
  kernels.push(kernel);
  return { kernel, path };
}

let idem = 0;
function commit(kernel: SpineKernel, cmd: Record<string, unknown>): void {
  idem += 1;
  kernel.writer.commit({ idem: `idem_${idem}`, ...cmd } as SpineCommand);
}

function deliveryPut(kernel: SpineKernel, id: string, status: string, updatedAt: number, extra: Record<string, unknown> = {}): void {
  commit(kernel, {
    op: "delivery.put",
    record: { id, targetId: "agent_1", targetKind: "agent", transport: "local_socket", status, updatedAt, ...extra },
  });
}

function invocation(kernel: SpineKernel, id: string, extra: Record<string, unknown> = {}): void {
  commit(kernel, {
    op: "invocation.create",
    record: { id, requesterId: "actor_1", requesterNodeId: "node_1", targetActorId: "agent_1", action: "execute", task: "t", createdAt: OLD, ...extra },
  });
}

function flight(kernel: SpineKernel, id: string, invocationId: string, state: string): void {
  commit(kernel, {
    op: "flight.put",
    record: { id, invocationId, requesterId: "actor_1", targetActorId: "agent_1", state, updatedAt: OLD },
  });
}

function work(kernel: SpineKernel, id: string, status: string): void {
  kernel.writer.db.query(
    `INSERT INTO work (id, authority_node_id, share_mode, status, conversation_id, updated_at, rev, data_json)
     VALUES (?1, 'node_delivery_test', 'local', ?2, NULL, ?3, 1,
       json_object('id', ?1, 'authorityNodeId', 'node_delivery_test', 'shareMode', 'local'))`,
  ).run(id, status, OLD);
}

function deliveryIds(kernel: SpineKernel): string[] {
  return kernel.writer.db.query<{ id: string }, []>("SELECT id FROM delivery ORDER BY id").all().map((row) => row.id);
}

function drain(kernel: SpineKernel, limit: number): { examined: number[]; deleted: number } {
  const examined: number[] = [];
  let deleted = 0;
  for (;;) {
    const step = kernel.writer.pruneTerminalDeliveries({ cutoff: CUTOFF, now: NOW, limit });
    if (step.examined > 0) examined.push(step.examined);
    deleted += step.deleted;
    if (step.cycleComplete) break;
  }
  return { examined, deleted };
}

describe("Spine delivery retention", () => {
  test("deletes aged terminal deliveries and keeps open, young and held ones", () => {
    const { kernel } = createKernel();
    for (const status of ["completed", "failed", "cancelled", "acknowledged", "delivered", "dead_letter"]) deliveryPut(kernel, `old_${status}`, status, OLD);
    for (const status of ["pending", "leased", "running", "deferred", "accepted", "peer_acked", "queued"]) {
      deliveryPut(kernel, `open_${status}`, status, OLD);
    }
    deliveryPut(kernel, "young_completed", "completed", NOW - DAY);
    deliveryPut(kernel, "edge_completed", "completed", CUTOFF);

    // An open flight on the invocation holds its finished deliveries.
    invocation(kernel, "inv_open");
    flight(kernel, "flt_open", "inv_open", "waiting");
    deliveryPut(kernel, "held_by_flight", "completed", OLD, { invocationId: "inv_open" });
    // A finished flight does not.
    invocation(kernel, "inv_done");
    flight(kernel, "flt_done", "inv_done", "completed");
    deliveryPut(kernel, "flight_finished", "completed", OLD, { invocationId: "inv_done" });
    // A work item holds its asks' deliveries while open or unknown here.
    invocation(kernel, "inv_work_open", { collaborationRecordId: "work_open" });
    work(kernel, "work_open", "working");
    deliveryPut(kernel, "held_by_work", "failed", OLD, { invocationId: "inv_work_open" });
    invocation(kernel, "inv_work_unknown", { collaborationRecordId: "work_elsewhere" });
    deliveryPut(kernel, "held_by_unknown_work", "failed", OLD, { invocationId: "inv_work_unknown" });
    invocation(kernel, "inv_work_done", { collaborationRecordId: "work_done" });
    work(kernel, "work_done", "done");
    deliveryPut(kernel, "work_finished", "cancelled", OLD, { invocationId: "inv_work_done" });

    const result = drain(kernel, 500);
    expect(result.deleted).toBe(8);
    expect(deliveryIds(kernel)).toEqual([
      "edge_completed",
      "held_by_flight",
      "held_by_unknown_work",
      "held_by_work",
      "open_accepted",
      "open_deferred",
      "open_leased",
      "open_peer_acked",
      "open_pending",
      "open_queued",
      "open_running",
      "young_completed",
    ]);
  });

  test("each deleted delivery gets a del row, so change readers drop it and its rev continues", () => {
    const { kernel } = createKernel();
    deliveryPut(kernel, "del_a", "running", OLD);
    deliveryPut(kernel, "del_a", "completed", OLD + 1);
    deliveryPut(kernel, "del_keep", "pending", OLD);
    const head = kernel.reader.changes({ after: 0, limit: 100 }).changes.at(-1)!.seq;
    const heads: number[] = [];
    kernel.writer.subscribeHead((seq) => heads.push(seq));

    expect(kernel.writer.pruneTerminalDeliveries({ cutoff: CUTOFF, now: NOW })).toEqual({ examined: 2, deleted: 1, cycleComplete: true });
    const after = kernel.reader.changes({ after: head, limit: 100 }).changes;
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ coll: "delivery", id: "del_a", op: "del", rev: 3 });
    expect(heads).toEqual([after[0]!.seq]);
    expect(kernel.reader.get("delivery", "del_a").record).toBeNull();

    // A later write to the same id continues from the tombstone's rev.
    deliveryPut(kernel, "del_a", "pending", NOW);
    expect(kernel.writer.db.query<{ rev: number }, []>("SELECT rev FROM delivery WHERE id = 'del_a'").get()).toEqual({ rev: 4 });
  });

  test("walks only aged deliveries, oldest first, in bounded pages from a resume cursor, then waits a cycle", () => {
    const { kernel, path } = createKernel();
    for (let n = 0; n < 60; n += 1) deliveryPut(kernel, `d_${String(n).padStart(2, "0")}`, n % 3 === 0 ? "pending" : "failed", OLD + n);
    const planner = new Database(path, { readonly: true });
    assertPlan(planner, SPINE_DELIVERY_RETENTION_PAGE_SQL, { params: [CUTOFF, SPINE_DELIVERY_RETENTION_START.updatedAt, "", 25] });
    assertPlan(planner, SPINE_DELIVERY_RETENTION_TOMBSTONE_SQL, { params: [OLD, "", OLD + 24, "d_24", NOW] });
    assertPlan(planner, SPINE_DELIVERY_RETENTION_DELETE_SQL, { params: [OLD, "", OLD + 24, "d_24"] });
    planner.close();

    // One step is one page read, one tombstone insert and one delete.
    const first = assertAction(
      kernel.writer.db as unknown as Database,
      () => kernel.writer.pruneTerminalDeliveries({ cutoff: CUTOFF, now: NOW, limit: 25 }),
      { statements: 7 },
    );
    expect(first).toEqual({ examined: 25, deleted: 16, cycleComplete: false });
    const rest = drain(kernel, 25);
    expect(rest.examined).toEqual([25, 10]);
    expect(rest.deleted).toBe(24);
    expect(deliveryIds(kernel)).toHaveLength(20);

    // The finished walk does not start again until the cycle wait has passed.
    deliveryPut(kernel, "late_failed", "failed", OLD);
    expect(kernel.writer.pruneTerminalDeliveries({ cutoff: CUTOFF, now: NOW + 1 })).toEqual({ examined: 0, deleted: 0, cycleComplete: true });
    const next = kernel.writer.pruneTerminalDeliveries({ cutoff: CUTOFF, now: NOW + SPINE_DELIVERY_RETENTION_CYCLE_MS });
    expect(next).toEqual({ examined: 21, deleted: 1, cycleComplete: true });
  });

  test("rejects a bad cutoff and clamps the batch size", () => {
    const { kernel } = createKernel();
    expect(() => kernel.writer.pruneTerminalDeliveries({ cutoff: 0 })).toThrow(expect.objectContaining({ code: "invalid_command" }));
    expect(() => kernel.writer.pruneTerminalDeliveries({ cutoff: Number.NaN })).toThrow(expect.objectContaining({ code: "invalid_command" }));
    for (let n = 0; n < 3; n += 1) deliveryPut(kernel, `c_${n}`, "completed", OLD);
    expect(kernel.writer.pruneTerminalDeliveries({ cutoff: CUTOFF, now: NOW, limit: 0 })).toEqual({ examined: 1, deleted: 1, cycleComplete: false });
    expect(kernel.writer.pruneTerminalDeliveries({ cutoff: CUTOFF, now: NOW, limit: SPINE_DELIVERY_RETENTION_MAX_BATCH * 10 }))
      .toEqual({ examined: 2, deleted: 2, cycleComplete: true });
  });
});

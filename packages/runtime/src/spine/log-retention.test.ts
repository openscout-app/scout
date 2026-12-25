import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertPlan } from "../sql-gate.js";
import {
  openSpineKernel,
  SPINE_LOG_RETENTION_DELETE_SQL,
  SPINE_LOG_RETENTION_MAX_BATCH,
  SPINE_LOG_RETENTION_PAGE_SQL,
  SpineError,
  type SpineCommand,
  type SpineKernel,
} from "./index.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const OLD = NOW - 30 * DAY;
const CUTOFF = NOW - 7 * DAY;

const dirs: string[] = [];
const kernels: SpineKernel[] = [];

afterEach(() => {
  while (kernels.length) {
    try { kernels.pop()!.close(); } catch {}
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function createKernel(): { kernel: SpineKernel; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-log-retention-"));
  dirs.push(dir);
  const path = join(dir, "spine.sqlite");
  const kernel = openSpineKernel({ dbPath: path, nodeId: "node_log_test", synchronous: "NORMAL", readerPoolSize: 1 });
  kernels.push(kernel);
  return { kernel, path };
}

let idem = 0;
function commit(kernel: SpineKernel, cmd: Record<string, unknown>, ts: number): void {
  idem += 1;
  kernel.writer.commit({ idem: `idem_${idem}`, ts, ...cmd } as SpineCommand);
}

function nodePut(kernel: SpineKernel, id: string, name: string, ts: number): void {
  commit(kernel, { op: "node.put", record: { id, meshId: "m1", name, advertiseScope: "local" } }, ts);
}

function logRows(kernel: SpineKernel): Array<{ coll: string; id: string; rev: number; op: string }> {
  return kernel.writer.db
    .query<{ coll: string; id: string; rev: number; op: string }, []>("SELECT coll, id, rev, op FROM log ORDER BY seq")
    .all();
}

describe("Spine log retention", () => {
  test("drops aged rows no reader needs, and keeps tombstones, member puts and young rows", () => {
    const { kernel } = createKernel();
    nodePut(kernel, "node_a", "A1", OLD);
    nodePut(kernel, "node_a", "A2", OLD + 1);
    nodePut(kernel, "node_b", "B1", OLD + 2);
    commit(kernel, { op: "node.del", id: "node_b" }, OLD + 3);
    commit(kernel, { op: "conversation.put", record: { id: "conv_1", kind: "direct", title: "DM", visibility: "private", shareMode: "local", authorityNodeId: "node_a" } }, OLD + 4);
    commit(kernel, { op: "member.put", record: { conversationId: "conv_1", actorId: "actor_1", readSeq: 0, lastReadAt: OLD } }, OLD + 5);
    nodePut(kernel, "node_c", "C1", NOW - DAY);
    nodePut(kernel, "node_a", "A3", NOW - DAY + 1);

    const before = logRows(kernel);
    expect(before).toHaveLength(8);
    const result = kernel.writer.compactLogRetention({ cutoff: CUTOFF, limit: 500 });
    // Six rows are old. Of those, both old node_a puts are superseded, node_b's
    // put is superseded by its tombstone and conv_1's put is its live record's rev.
    expect(result).toMatchObject({ examined: 6, deleted: 4, hasMore: false });
    expect(logRows(kernel)).toEqual([
      { coll: "node", id: "node_b", rev: 2, op: "del" },
      { coll: "member", id: expect.stringContaining("conv_1"), rev: 1, op: "put" },
      { coll: "node", id: "node_c", rev: 1, op: "put" },
      { coll: "node", id: "node_a", rev: 3, op: "put" },
    ]);
    expect(kernel.reader.head().minSeq).toBe(result.minRetainedSeq);

    // The kept tombstone still carries node_b's rev forward.
    nodePut(kernel, "node_b", "B2", NOW);
    expect(logRows(kernel).at(-1)).toEqual({ coll: "node", id: "node_b", rev: 3, op: "put" });

    // A cursor behind the new minimum must re-page, and one at it reads on.
    expect(() => kernel.reader.changes({ after: 0, limit: 10 })).toThrow(SpineError);
    try {
      kernel.reader.changes({ after: 0, limit: 10 });
    } catch (error) {
      expect((error as SpineError).code).toBe("cursor_compacted");
    }
    expect(kernel.reader.changes({ after: result.minRetainedSeq, limit: 10 }).changes.length).toBeGreaterThan(0);
  });

  test("each slice reads one bounded page from min_retained_seq and never passes the head", () => {
    const { kernel, path } = createKernel();
    for (let n = 0; n < 60; n += 1) nodePut(kernel, `node_${n % 5}`, `N${n}`, OLD + n);
    const planner = new Database(path, { readonly: true });
    assertPlan(planner, SPINE_LOG_RETENTION_PAGE_SQL, { params: [0, 25] });
    assertPlan(planner, SPINE_LOG_RETENTION_DELETE_SQL, { params: [0, 25] });
    planner.close();

    const examined: number[] = [];
    let deleted = 0;
    for (;;) {
      const step = kernel.writer.compactLogRetention({ cutoff: CUTOFF, limit: 25 });
      if (step.examined === 0) break;
      examined.push(step.examined);
      deleted += step.deleted;
    }
    // The head row (seq 60) is never passed, so 59 rows are examined.
    expect(examined).toEqual([25, 25, 9]);
    // Every row below the head is superseded or is its live record's rev.
    expect(deleted).toBe(59);
    expect(logRows(kernel)).toHaveLength(1);
    expect(kernel.reader.head().minSeq).toBe(59);

    expect(() => kernel.writer.compactLogRetention({ cutoff: 0 })).toThrow(SpineError);
    // Over-large limits are clamped.
    expect(kernel.writer.compactLogRetention({ cutoff: CUTOFF, limit: SPINE_LOG_RETENTION_MAX_BATCH * 10 }).examined).toBe(0);
  });

  test("storageStats reads page counts without touching a table", () => {
    const { kernel } = createKernel();
    const stats = kernel.writer.storageStats();
    expect(stats.pageSize).toBe(4096);
    expect(stats.pageCount).toBeGreaterThan(0);
    expect(stats.freelistCount).toBeGreaterThanOrEqual(0);
  });
});

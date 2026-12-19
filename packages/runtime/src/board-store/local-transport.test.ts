import { afterEach, describe, expect, test } from "bun:test";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { LocalBoardStoreTransport } from "./local-transport.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function createDb(): ControlPlaneSqliteTransactionalDatabase {
  const db = openControlPlaneSqliteDatabase(":memory:", { create: true }) as ControlPlaneSqliteTransactionalDatabase;
  cleanups.push(() => db.close?.());
  return db;
}

function createClock(start = Date.parse("2026-12-18T12:00:00Z")) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("LocalBoardStoreTransport", () => {
  test("supports idempotent posts, threaded replies, edits, and conditional labels", async () => {
    const db = createDb();
    const clock = createClock();
    const transport = new LocalBoardStoreTransport({
      database: db,
      principal: "local:user:operator",
      now: clock.now,
    });

    const first = await transport.post({
      channel: "collab",
      text: "Opening thread",
      labels: { area: "mesh" },
      id: "client-1",
    });
    const replay = await transport.post({
      channel: "collab",
      text: "Different text ignored on idempotent replay",
      id: "client-1",
    });
    expect(replay.id).toBe(first.id);
    expect(replay.text).toBe("Opening thread");

    const reply = await transport.as("builder").post({
      re: first.id,
      text: "Reply from builder profile",
      id: "client-2",
    });
    expect(reply.re).toBe(first.id);
    expect(reply.replyTo).toBe(first.id);
    expect(reply.by?.actor).toBe("local:user:operator+builder");

    await expect(transport.edit(first.id, "Conflict edit", { revision: 99 })).rejects.toMatchObject({
      status: 409,
      code: "revision_conflict",
    });
    await transport.edit(first.id, "Edited thread", { revision: 1 });
    const updated = await transport.message(first.id);
    expect(updated?.text).toBe("Edited thread");
    expect(updated?.revision).toBe(2);

    await expect(
      transport.labels(first.id, { set: { status: "ok" }, if: { area: "wrong" } }),
    ).rejects.toMatchObject({ status: 409, code: "label_condition_failed" });
    await transport.labels(first.id, { set: { status: "ok" }, if: { area: "mesh" } });
    const labeled = await transport.message(first.id);
    expect(labeled?.labels).toEqual({ area: "mesh", status: "ok" });

    const { channels } = await transport.channels({ board: "board" });
    expect(channels).toHaveLength(1);
    expect(channels[0]).toMatchObject({ channel: "collab", messages: 2, threads: 1 });
  });

  test("enforces atomic claims, epochs, role matching, lease expiry, and DAG unblocking", async () => {
    const db = createDb();
    const clock = createClock();
    const transport = new LocalBoardStoreTransport({
      database: db,
      principal: "local:user:operator",
      now: clock.now,
    });

    const batch = await transport.createBatch({
      channel: "work",
      id: "batch-1",
      tasks: [
        { key: "build", text: "Build ShareStore", for: "builder" },
        { key: "review", text: "Review ShareStore", for: "reviewer", needs: [{ key: "build" }] },
      ],
    });
    expect(batch).toHaveLength(2);
    const [buildTask, reviewTask] = batch;
    expect(buildTask!.task?.state).toBe("ready");
    expect(reviewTask!.task?.state).toBe("waiting");
    expect(reviewTask!.task?.needs).toEqual([buildTask!.id]);

    // Role mismatch is denied.
    await expect(transport.as("reviewer").claim(buildTask!.id, 60)).rejects.toMatchObject({
      status: 403,
      code: "role_mismatch",
    });

    // Atomic claim succeeds for matching role.
    const claimed = await transport.as("builder").claim(buildTask!.id, 60);
    expect(claimed.claim.epoch).toBe(1);
    expect(claimed.task.task?.state).toBe("claimed");

    // Second concurrent claim fails with 409.
    await expect(transport.as("builder").claim(buildTask!.id, 60)).rejects.toMatchObject({
      status: 409,
      code: "task_not_claimable",
    });

    // Wrong token cannot settle.
    await expect(
      transport.as("builder").complete(buildTask!.id, { epoch: 1, token: "wrong-token" }, "done"),
    ).rejects.toMatchObject({ status: 409, code: "claim_lost" });

    // Expire lease and reclaim cleanly on epoch 2.
    clock.advance(61_000);
    const reclaimed = await transport.as("builder").claim(buildTask!.id, 60);
    expect(reclaimed.claim.epoch).toBe(2);

    // Completing buildTask automatically unblocks reviewTask from waiting -> ready.
    const done = await transport.as("builder").complete(buildTask!.id, reclaimed.claim, "All tests green");
    expect(done.task?.state).toBe("completed");
    expect(done.task?.result).toBe("All tests green");

    const unblockedReview = await transport.message(reviewTask!.id);
    expect(unblockedReview?.task?.state).toBe("ready");

    // Block -> unblock lifecycle.
    const reviewClaim = await transport.as("reviewer").claim(reviewTask!.id, 60);
    const blocked = await transport.as("reviewer").block(reviewTask!.id, reviewClaim.claim, "Needs sign-off", "awaiting_approval");
    expect(blocked.task?.state).toBe("blocked");
    expect(blocked.task?.blocked).toEqual({ kind: "approval", reason: "Needs sign-off" });

    const unblocked = await transport.unblock(reviewTask!.id);
    expect(unblocked.task?.state).toBe("ready");
  });

  test("delivers monotonic events and wakes long-poll waiters", async () => {
    const db = createDb();
    const transport = new LocalBoardStoreTransport({
      database: db,
      principal: "local:user:operator",
    });

    const initial = await transport.events({ channel: "live" });
    expect(initial.events).toHaveLength(0);

    const waiter = transport.events({ channel: "live", after: initial.cursor, wait: 2 });
    const posted = await transport.post({ channel: "live", text: "Hello live", id: "live-1" });
    const next = await waiter;
    expect(next.events).toHaveLength(1);
    expect(next.events[0]?.message?.id).toBe(posted.id);
    expect(Number(next.cursor)).toBeGreaterThan(Number(initial.cursor));
  });
});

test("following the first page cursor returns the remaining task", async () => {
  const transport = new LocalBoardStoreTransport({ database: createDb(), principal: "local:operator" });
  await transport.ensureChannel("lab");
  for (let i = 1; i <= 3; i++) {
    await transport.createTask({ channel: "lab", text: "task " + i, id: "case-" + i });
  }
  const first = await transport.tasks({ channel: "lab", limit: 2 });
  expect(first.tasks).toHaveLength(2);
  const second = await transport.tasks({ channel: "lab", limit: 2, after: first.cursor! });
  expect(second.tasks).toHaveLength(1);

  // A filtered page skips the tasks it read and did not return, but none that match.
  await transport.claim(first.tasks[0]!.id, 60);
  const ready = await transport.tasks({ channel: "lab", state: "ready", limit: 1 });
  const rest = await transport.tasks({ channel: "lab", state: "ready", limit: 1, after: ready.cursor! });
  expect([...ready.tasks, ...rest.tasks].map((task) => task.text)).toEqual(["task 2", "task 3"]);
});

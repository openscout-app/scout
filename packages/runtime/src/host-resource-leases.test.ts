import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import {
  canonicalizeHostResourceSlots,
  HostResourceLeaseError,
  HostResourceLeaseManager,
  type HostProcessInspector,
} from "./host-resource-leases.js";

function createFixture(options: { initialNow?: number; bootId?: string; processInspector?: HostProcessInspector } = {}) {
  let clock = options.initialNow ?? 1_700_000_000_000;
  const db = new Database(":memory:");
  migrateControlPlaneDatabaseSchema(db);
  const manager = new HostResourceLeaseManager(db, {
    bootId: options.bootId ?? "boot-a",
    now: () => clock,
    processInspector: options.processInspector,
  });
  return {
    db,
    manager,
    now: () => clock,
    advance(ms: number) { clock += ms; },
  };
}

test("canonicalizes multi-resource acquisition into deadlock-free fixed order and rolls back atomically when busy", () => {
  const ordered = canonicalizeHostResourceSlots([
    { resource: "harness:opus", slot: "slot-1" },
    { resource: "repo:/app:integrate", slot: "default" },
    { resource: "capture:screen", slot: "default" },
    { resource: "port:devserver", slot: "43122" },
    { resource: "capture:screen", slot: "default" }, // duplicate collapsed
  ]);
  expect(ordered).toEqual([
    { resource: "port:devserver", slot: "43122" },
    { resource: "capture:screen", slot: "default" },
    { resource: "repo:/app:integrate", slot: "default" },
    { resource: "harness:opus", slot: "slot-1" },
  ]);

  const { manager } = createFixture();
  // Holder 1 takes capture:screen
  const heldScreen = manager.acquire(
    { resource: "capture:screen", slot: "default" },
    { ownerRunId: "run-1", ownerStepId: "step-1", ttlMs: 30_000 },
  );

  // Holder 2 tries to acquire [port:devserver/43122, capture:screen/default] atomically:
  // must fail with resource_busy AND leave port:devserver/43122 unacquired!
  expect(() => manager.acquireMany(
    [
      { resource: "capture:screen", slot: "default" },
      { resource: "port:devserver", slot: "43122" },
    ],
    { ownerRunId: "run-1", ownerStepId: "step-2", ttlMs: 30_000 },
  )).toThrow(HostResourceLeaseError);

  expect(manager.observe({ resource: "port:devserver", slot: "43122" })).toBeNull();
  expect(manager.release(heldScreen)).toBe(true);

  const grants = manager.acquireMany(
    [
      { resource: "capture:screen", slot: "default" },
      { resource: "port:devserver", slot: "43122" },
    ],
    { ownerRunId: "run-1", ownerStepId: "step-2", ttlMs: 30_000 },
  );
  expect(grants.map((g) => `${g.resource}/${g.slot}`)).toEqual([
    "port:devserver/43122",
    "capture:screen/default",
  ]);
  expect(manager.releaseMany(grants)).toBe(2);
});

test("fences release and renew by generation + token so a stale waking worker never releases the next holder's lock", () => {
  const deadInspector: HostProcessInspector = {
    isProcessGroupAlive: () => false,
    terminateProcessGroup: () => true,
  };
  const { manager, advance } = createFixture({ processInspector: deadInspector });

  const grantA = manager.acquire(
    { resource: "capture:screen", slot: "default" },
    { ownerRunId: "run-1", ownerStepId: "step-a", ttlMs: 10_000 },
  );
  expect(grantA.generation).toBe(1);

  // Advance slowly (< sleep threshold) past TTL so grantA expires legitimately
  advance(5_000);
  manager.extendActiveLeasesIfSlept();
  advance(6_000);

  // Worker B acquires generation 2
  const grantB = manager.acquire(
    { resource: "capture:screen", slot: "default" },
    { ownerRunId: "run-1", ownerStepId: "step-b", ttlMs: 30_000 },
  );
  expect(grantB.generation).toBe(2);

  // Stale Worker A wakes up and runs `finally { release(grantA) }` or `renew(grantA)` -> refused!
  expect(manager.release(grantA)).toBe(false);
  expect(() => manager.authorize(grantA)).toThrow(HostResourceLeaseError);
  expect(() => manager.renew(grantA, 10_000)).toThrow(HostResourceLeaseError);

  // Worker B still holds its active lock undisturbed
  expect(() => manager.authorize(grantB)).not.toThrow();
  expect(manager.observe({ resource: "capture:screen", slot: "default" })?.ownerStepId).toBe("step-b");
});

test("extends active leases across laptop sleep gaps instead of falsely reclaiming them on wake", () => {
  const { manager, advance } = createFixture();
  const grant = manager.acquire(
    { resource: "port:devserver", slot: "43122" },
    { ownerRunId: "run-1", ownerStepId: "step-dev", ttlMs: 60_000 },
  );

  // Laptop sleeps for 15 minutes (wall clock jumps 900s > 30s sleep gap threshold)
  advance(900_000);

  const sweep = manager.reclaimExpired();
  expect(sweep.extendedForSleepMs).toBe(900_000);
  expect(sweep.reclaimed).toEqual([]);
  expect(() => manager.authorize(grant)).not.toThrow();

  // Another worker still cannot steal the active port right after wake
  expect(() => manager.acquire(
    { resource: "port:devserver", slot: "43122" },
    { ownerRunId: "run-1", ownerStepId: "step-other", ttlMs: 30_000 },
  )).toThrow(/held by step-dev/);
});

test("verifies detached process group + start token before reclaiming expired slots and never kills a recycled PID", () => {
  // Simulate a live dev server at PGID 4242 with start token "2026-12-09T20:00:00Z"
  const liveProcesses = new Map<number, string>([[4242, "start-token-orig"]]);
  const terminatedCalls: Array<{ pgid: number; token: string | null }> = [];
  let refuseKill = true;

  const inspector: HostProcessInspector = {
    isProcessGroupAlive(pgid, token) {
      const actual = liveProcesses.get(pgid);
      if (!actual) return false;
      // If start token mismatches, the original process exited and the OS recycled the PID!
      return token === null ? true : actual === token;
    },
    terminateProcessGroup(pgid, token) {
      terminatedCalls.push({ pgid, token });
      if (refuseKill) return false;
      if (token === null || liveProcesses.get(pgid) === token) {
        liveProcesses.delete(pgid);
      }
      return true;
    },
  };

  const { manager, advance } = createFixture({ processInspector: inspector });
  const grant1 = manager.acquire(
    { resource: "port:devserver", slot: "43122" },
    { ownerRunId: "run-1", ownerStepId: "step-1", ttlMs: 10_000 },
  );
  manager.attachProcess(grant1, { ownerPgid: 4242, pidStartToken: "start-token-orig" });

  // Expire without triggering sleep-gap extension
  advance(6_000);
  manager.extendActiveLeasesIfSlept();
  advance(6_000);

  // While the matching process group refuses to die, reclaim & re-acquire MUST fail closed
  const blockedSweep = manager.reclaimExpired();
  expect(blockedSweep.reclaimed).toEqual([]);
  expect(blockedSweep.blockedByLiveProcess).toEqual([
    { resource: "port:devserver", slot: "43122", ownerPgid: 4242 },
  ]);
  expect(() => manager.acquire(
    { resource: "port:devserver", slot: "43122" },
    { ownerRunId: "run-1", ownerStepId: "step-2", ttlMs: 10_000 },
  )).toThrow(/live process group 4242/);

  // Case 1: OS recycled PGID 4242 to an unrelated process ("start-token-recycled"):
  // inspector reports original process NOT alive -> reclaim succeeds WITHOUT killing the recycled PID!
  terminatedCalls.length = 0;
  liveProcesses.set(4242, "start-token-recycled");
  const recycledSweep = manager.reclaimExpired();
  expect(recycledSweep.reclaimed).toEqual([{ resource: "port:devserver", slot: "43122" }]);
  expect(terminatedCalls).toEqual([]);

  // Case 2: Re-acquire, attach a matching live process that CAN be terminated -> cleanly terminated & reclaimed
  refuseKill = false;
  liveProcesses.set(5353, "start-token-2");
  const grant2 = manager.acquire(
    { resource: "port:devserver", slot: "43122" },
    { ownerRunId: "run-1", ownerStepId: "step-2", ttlMs: 10_000, ownerPgid: 5353, pidStartToken: "start-token-2" },
  );
  expect(grant2.generation).toBe(2);
  advance(6_000);
  manager.extendActiveLeasesIfSlept();
  advance(6_000);

  const grant3 = manager.acquire(
    { resource: "port:devserver", slot: "43122" },
    { ownerRunId: "run-1", ownerStepId: "step-3", ttlMs: 10_000 },
  );
  expect(grant3.generation).toBe(3);
  expect(terminatedCalls).toEqual([{ pgid: 5353, token: "start-token-2" }]);
  expect(liveProcesses.has(5353)).toBe(false);
});

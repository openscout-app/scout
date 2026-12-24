import { afterEach, expect, test } from "bun:test";
import { BrokerStorageMaintenance, runStorageSlices } from "./broker-storage-maintenance.js";

const services: BrokerStorageMaintenance[] = [];
afterEach(() => { for (const service of services.splice(0)) service.stop(); });
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error("condition timeout"); await new Promise(resolve => setTimeout(resolve, 2)); }
}

test("maintenance drains multiple bounded turns promptly and coalesces repeated wakeups", async () => {
  let active = 0, peak = 0, pages = 0, compactions = 0;
  const service = new BrokerStorageMaintenance({ maxPagesPerTurn: 2, pageYieldMs: 1, catchUpDelayMs: 1, idleIntervalMs: 10000,
    page: async () => { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 2)); active--; return ++pages < 7 ? 1 : 0; },
    compact: async () => { compactions++; },
  }); services.push(service); service.start();
  for (let i = 0; i < 100; i++) service.request();
  await until(() => pages >= 7 && !service.status().running);
  expect(peak).toBe(1); expect(compactions).toBeGreaterThanOrEqual(4);
  expect(service.status().relocated).toBe(6); expect(service.status().lastError).toBeNull();
});

test("maintenance error retries without overlap and exposes failure until progress resumes", async () => {
  let attempts = 0, errors = 0, gate!: () => void;
  const wait = new Promise<void>(resolve => { gate = resolve; });
  const service = new BrokerStorageMaintenance({ retryDelayMs: 10, idleIntervalMs: 10000,
    page: async () => { attempts++; if (attempts === 1) throw new Error("archive unavailable"); await wait; return 0; },
    compact: async () => {}, onError: () => { errors++; },
  }); services.push(service); service.start();
  await until(() => errors === 1);
  expect(service.status().lastError).toBe("archive unavailable");
  await until(() => attempts === 2); gate();
  await until(() => service.status().phase === "idle");
  expect(service.status().lastError).toBeNull(); expect(attempts).toBe(2);
});

test("shutdown aborts the active page and never schedules another page or compaction", async () => {
  let pages = 0, compacted = false, aborted = false;
  const service = new BrokerStorageMaintenance({
    page: async signal => { pages++; await new Promise<void>(resolve => signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true })); return 100; },
    compact: async () => { compacted = true; },
  }); services.push(service); service.start();
  await until(() => pages === 1); service.stop();
  await until(() => !service.status().running);
  expect(aborted).toBe(true); expect(compacted).toBe(false); expect(pages).toBe(1); expect(service.status().phase).toBe("stopped");
});

function spin(ms: number) { const end = performance.now() + ms; while (performance.now() < end) { /* hold the thread like a SQLite chunk */ } }

test("sliced compaction lets timers run between chunks with low latency", async () => {
  let steps = 0, done = false, compactedMs = 0;
  const service = new BrokerStorageMaintenance({ idleIntervalMs: 10000,
    page: async () => 0,
    // 60 synchronous 5 ms chunks: unsliced, one 300 ms hold of the thread.
    compact: async (_signal, slice) => {
      const startedAt = performance.now();
      await runStorageSlices({ total: 60, chunk: 1, slice, step: () => { spin(5); steps++; return 1; } });
      compactedMs = performance.now() - startedAt; done = true;
    },
  }); services.push(service);

  // A timer probe, as an HTTP or MCP callback would see the loop: its latency,
  // and how many chunks ran between two of its turns.
  const latencies: number[] = []; let stepsAtLastTick = 0, worstStepsBetweenTicks = 0;
  const probe = () => { const scheduledAt = performance.now(); setTimeout(() => {
    latencies.push(performance.now() - scheduledAt);
    worstStepsBetweenTicks = Math.max(worstStepsBetweenTicks, steps - stepsAtLastTick); stepsAtLastTick = steps;
    if (!done) probe();
  }, 0); };
  service.start(); probe();
  await until(() => done && !service.status().running);

  expect(compactedMs).toBeGreaterThanOrEqual(300);
  expect(steps).toBe(60);
  expect(service.status().slices).toBeGreaterThanOrEqual(60);
  // Structural: the probe gets a turn every chunk or two, never once per pass.
  expect(worstStepsBetweenTicks).toBeLessThanOrEqual(3);
  expect(latencies.length).toBeGreaterThan(20);
  // Latency: wall-clock, so judged at p90; a loaded host can preempt one tick.
  latencies.sort((a, b) => a - b);
  expect(latencies[Math.floor(latencies.length * 0.9)]!).toBeLessThan(25);
  expect(service.status().lastError).toBeNull();
});

test("compaction slices defer to live commands, bounded per slice", async () => {
  let busy = true, steps = 0;
  const service = new BrokerStorageMaintenance({ idleIntervalMs: 10000, busyPollMs: 2, maxBusyDeferMs: 40,
    busy: () => busy,
    page: async () => 0,
    compact: async (_signal, slice) => { await runStorageSlices({ total: 3, chunk: 1, slice, step: () => { steps++; return 1; } }); },
  }); services.push(service); service.start();
  // While commands wait, the first slice holds compaction back.
  await new Promise(resolve => setTimeout(resolve, 15));
  expect(steps).toBe(0);
  busy = false;
  await until(() => steps === 3 && !service.status().running);
  expect(service.status().deferredMs).toBeGreaterThanOrEqual(10);

  // A command queue that never drains still lets compaction finish.
  busy = true; steps = 0; service.request();
  await until(() => steps === 3 && !service.status().running);
  expect(service.status().lastError).toBeNull();
});

test("runStorageSlices caps the total, slices between full chunks, and stops on a short step", async () => {
  let slices = 0; const limits: number[] = [];
  const full = await runStorageSlices({ total: 10, chunk: 4, slice: async () => { slices++; }, step: limit => { limits.push(limit); return limit; } });
  expect(full).toBe(10); expect(limits).toEqual([4, 4, 2]); expect(slices).toBe(2);

  slices = 0; limits.length = 0;
  const short = await runStorageSlices({ total: 10, chunk: 4, slice: async () => { slices++; }, step: limit => { limits.push(limit); return limits.length === 1 ? limit : 1; } });
  expect(short).toBe(5); expect(limits).toEqual([4, 4]); expect(slices).toBe(1);
});

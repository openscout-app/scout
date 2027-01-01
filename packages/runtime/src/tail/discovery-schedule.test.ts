import { expect, test } from "bun:test";
import { scheduleDiscoveryPasses } from "./discovery-schedule.js";
import type { TailDiscoveryScope } from "./types.js";

function fixture(
  work?: (level: TailDiscoveryScope) => Promise<TailDiscoveryScope>,
  periods = { hot: 60_000, shallow: 600_000, deep: 3_600_000 },
) {
  let now = 0;
  const passes: TailDiscoveryScope[] = [];
  const alarms = new Map<() => Promise<void>, number>();
  const stop = scheduleDiscoveryPasses(periods, async level => {
    passes.push(level);
    return work ? work(level) : level;
  }, {
    now: () => now,
    after(ms, wake) {
      alarms.set(wake, now + ms);
      return () => { alarms.delete(wake); };
    },
  });
  return {
    stop, passes, alarms, set(ms: number) { now = ms; },
    async next() {
      expect(alarms.size).toBe(1);
      const [fn, at] = [...alarms][0]!;
      alarms.delete(fn);
      now = Math.max(at, now);
      await fn();
    },
  };
}

test("one hour of aligned deadlines includes the ten-minute and hourly passes", async () => {
  const f = fixture();
  for (let minute = 1; minute <= 60; minute++) {
    await f.next();
    expect(f.passes.at(-1)).toBe(minute === 60 ? "deep" : minute % 10 === 0 ? "shallow" : "hot");
  }
  expect(f.passes).toHaveLength(60);
  expect([...f.alarms.values()]).toEqual([3_660_000]);
  f.stop();
  expect(f.alarms.size).toBe(0);
});

test("an overlapping foreground scan or a long pass cannot swallow stronger work", async () => {
  const wait = Promise.withResolvers<TailDiscoveryScope>();
  let joined = false;
  const f = fixture(async level => {
    if (joined) return level;
    joined = true;
    return wait.promise;
  });
  f.set(600_000);
  const task = f.next();
  expect(f.alarms.size).toBe(0);
  f.set(3_600_500);
  wait.resolve("hot");
  await task;
  expect([...f.alarms.values()]).toEqual([3_600_500]);
  await f.next();
  expect(f.passes).toEqual(["shallow", "deep"]);
  expect([...f.alarms.values()]).toEqual([3_660_000]);
  f.stop();
});

test("custom periods, missed deadlines and failed attempts do not cause catch-up storms", async () => {
  const f = fixture(async () => { throw Error("offline"); }, { hot: 8, shallow: 13, deep: 37 });
  f.set(100);
  await f.next();
  expect(f.passes).toEqual(["deep"]);
  expect([...f.alarms.values()]).toEqual([104]);
  await f.next();
  expect(f.passes).toEqual(["deep", "shallow"]);
  f.stop();
});

test("stopping during discovery leaves no alarm behind", async () => {
  const wait = Promise.withResolvers<TailDiscoveryScope>();
  const f = fixture(() => wait.promise);
  const task = f.next();
  f.stop();
  wait.resolve("hot");
  await task;
  expect(f.alarms.size).toBe(0);
});

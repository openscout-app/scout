import { expect, test } from "bun:test";
import { join } from "node:path";
import { profiles, run } from "./run.js";
import { histogram, regressions, slope } from "./score.js";

test("exact nearest ranks, restart-adjusted slope and portable regression gates", () => {
  const h = histogram(Array.from({ length: 100 }, (_, i) => 100 - i));
  expect(h).toEqual({ n: 100, p50: 50, p95: 95, p99: 99 });
  const sample = { heapUsed: 1, fds: 3, wal: 0, db: 0, maxBytes: 0 };
  expect(
    slope(
      [0, 1].flatMap((round) =>
        [0, 1].map((i) => ({ ...sample, round, ms: round * 100000 + i * 60000, rss: (10 - round * 5 + i) * 1e6 })),
      ),
    ),
  ).toBeCloseTo(1);
  const base = {
    latency: { point: h },
    peakRss: 100e6,
    rssMBMin: 2,
    maxBytes: 256 * 1024,
    lost: 0,
    divergent: 0,
    streams: { silent: 0 },
  };
  expect(regressions(base, base)).toEqual([]);
  expect(
    regressions(
      {
        ...base,
        latency: { point: { ...h, p99: 200 } },
        peakRss: 130e6,
        maxBytes: base.maxBytes + 1,
        lost: 1,
        streams: { silent: 1 },
      },
      base,
    ),
  ).toEqual([
    "payload > 256 KiB",
    "acknowledged state did not converge",
    "healthy subscriber stalled",
    "RSS drift",
    "point p99",
  ]);
});

test("live kernel sheds a paused socket, resets expired and foreign cursors, resumes and recovers", async () => {
  const score = await run(
    {
      ...profiles.smoke,
      module: join(import.meta.dir, "test-fixtures/kernel.ts"),
      duration: 2,
      kills: 1,
      subscribers: 2,
    },
    () => 0,
  );
  expect(score.streams.shed).toBeGreaterThan(0);
  expect(score.streams.resets).toBe(4);
  expect(score.streams.resumes).toBeGreaterThan(0);
  expect(score.restarts).toBe(1);
  expect(score.verified).toBeGreaterThan(score.acknowledged);
  expect(score.convergence).toBe(1);
  expect(regressions(score)).toEqual([]);
}, 30000);

test("isolated broker sustains all operations and preserves acknowledged writes across SIGKILL", async () => {
  const score = await run({ ...profiles.smoke, duration: 1.6, kills: 1 }, () => 0);
  for (const op of [
    "list",
    "thread",
    "changes",
    "point",
    "messages",
    "retry",
    "deliveries",
    "flights",
    "decisions",
  ])
    expect(score.latency[op].n).toBeGreaterThan(0);
  expect(score.samples.every((s) => s.rss > 0 && s.heapUsed > 0 && s.fds > 0)).toBe(true);
  expect(score.samples.some((s) => s.db + s.wal > 0)).toBe(true);
  expect(score.streams.events).toBeGreaterThan(0);
  expect(score.restarts).toBe(1);
  expect(score.verified).toBeGreaterThan(score.acknowledged);
  expect(score.convergence).toBe(1);
  expect(regressions(score)).toEqual([]);
}, 45000);

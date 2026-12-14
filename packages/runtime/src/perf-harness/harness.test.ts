import { expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scoutAppSocketPath } from "../in-place/scout-app-socket.js";
import { resolveOpenScoutSocketDirectory } from "../instance.js";
import { childEnvironment } from "./process.js";
import { profiles, run } from "./run.js";
import { histogram, regressions, slope } from "./score.js";

test("child socket resolution and service ports stay off the installed instance", () => {
  const root = join(tmpdir(), "perf-isolation");
  const env = childEnvironment(root);
  expect(env.OPENSCOUT_SOCKET_DIR).toBe(join(root, "run"));
  expect(env.OPENSCOUT_APP_SOCKET).toBe(join(root, "missing-app.sock"));
  expect(resolveOpenScoutSocketDirectory({ env })).toBe(env.OPENSCOUT_SOCKET_DIR);
  expect(scoutAppSocketPath(env)).toBe(env.OPENSCOUT_APP_SOCKET);
  for (const value of [
    env.OPENSCOUT_BROKER_PORT,
    env.OPENSCOUT_LISTENING_PORT,
    env.OPENSCOUT_WEB_PORT,
    env.OPENSCOUT_WEB_TERMINAL_RELAY_PORT,
    env.OPENSCOUT_PAIRING_PORT,
    env.OPENSCOUT_JETSTREAM_PORT,
    env.OPENSCOUT_JETSTREAM_MONITOR_PORT,
  ]) {
    const port = Number(value);
    expect(Number.isInteger(port) && port > 0 && port <= 65533 && (port + 2 < 43100 || port >= 43200)).toBe(true);
  }
});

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

test("real Wave 1 spine target sustains all operations, SSE resumes, and preserves writes across SIGKILL", async () => {
  const score = await run(
    {
      ...profiles.smoke,
      module: join(import.meta.dir, "spine-target.ts"),
      targetName: "spine",
      duration: 2,
      kills: 1,
      subscribers: 3,
    },
    () => 0,
  );
  expect(score.target).toBe("spine");
  for (const op of [
    "head",
    "list",
    "thread",
    "changes",
    "point",
    "messages",
    "retry",
    "deliveries",
    "flights",
    "decisions",
  ]) {
    expect(score.latency[op].n).toBeGreaterThan(0);
  }
  expect(score.samples.every((s) => s.rss > 0 && s.heapUsed > 0 && s.fds > 0)).toBe(true);
  expect(score.samples.some((s) => s.db + s.wal > 0)).toBe(true);
  expect(score.streams.events).toBeGreaterThan(0);
  expect(score.streams.resumes).toBeGreaterThan(0);
  expect(score.restarts).toBe(1);
  expect(score.verified).toBeGreaterThan(score.acknowledged);
  expect(score.convergence).toBe(1);
  expect(regressions(score)).toEqual([]);
}, 30000);

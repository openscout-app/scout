import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AVAILABILITY_LOG_ENV,
  AVAILABILITY_LOG_FILENAME,
  AvailabilityTracker,
  recordAvailabilityTransition,
  resolveAvailabilityLogPath,
  type AvailabilityTransitionRecord,
} from "./availability-log.js";
import { BrokerWebControlService } from "./broker-web-control-service.js";
import type { RuntimeChildProcessLike } from "./portable-types.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function readTransitions(logPath: string): AvailabilityTransitionRecord[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AvailabilityTransitionRecord);
}

class FakeWebChild extends EventEmitter implements RuntimeChildProcessLike {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;

  constructor(public readonly pid: number) {
    super();
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
    this.emit("exit", null, this.signalCode);
    return true;
  }

  unref(): this {
    return this;
  }

  crash(code = 1): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("availability transition log", () => {
  test("writes shared JSONL schema matching Rust scoutd format", () => {
    const dir = createTempDir("scout-avail-schema-");
    const logPath = join(dir, "logs", AVAILABILITY_LOG_FILENAME);

    const record = recordAvailabilityTransition({
      ts: 1_797_275_804_590,
      source: "broker",
      component: "broker",
      from: null,
      to: "starting",
      reason: "startup",
      pid: 54202,
      detail: "broker starting\non loopback",
      logPath,
    });

    expect(record).toEqual({
      ts: 1_797_275_804_590,
      iso: "2026-12-14T19:16:44.590Z",
      source: "broker",
      component: "broker",
      from: null,
      to: "starting",
      reason: "startup",
      pid: 54202,
      detail: "broker starting on loopback",
    });

    const rawLines = readFileSync(logPath, "utf8").split("\n");
    expect(rawLines).toHaveLength(2);
    expect(rawLines[1]).toBe("");
    const parsed = JSON.parse(rawLines[0]!) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([
      "ts",
      "iso",
      "source",
      "component",
      "from",
      "to",
      "reason",
      "pid",
      "detail",
    ]);
    expect(parsed).toEqual(record);
  });

  test("resolves OPENSCOUT_AVAILABILITY_LOG_PATH override and isolates unconfigured test runs", () => {
    const dir = createTempDir("scout-avail-path-");
    const overridePath = join(dir, "custom.jsonl");

    expect(resolveAvailabilityLogPath({ [AVAILABILITY_LOG_ENV]: overridePath })).toBe(overridePath);
    expect(resolveAvailabilityLogPath({ OPENSCOUT_SUPPORT_DIRECTORY: dir })).toBe(
      join(dir, "logs", AVAILABILITY_LOG_FILENAME),
    );
    expect(resolveAvailabilityLogPath({ OPENSCOUT_INSTANCE: "prod" })).toBeNull();
  });

  test("AvailabilityTracker deduplicates steady-state polls and honors force for discrete events", () => {
    const dir = createTempDir("scout-avail-dedup-");
    const logPath = join(dir, AVAILABILITY_LOG_FILENAME);
    let clock = 1_797_275_800_000;
    const tracker = new AvailabilityTracker({
      source: "broker",
      logPath,
      now: () => {
        clock += 1_000;
        return clock;
      },
    });

    expect(tracker.transition("broker", "starting", "startup", { pid: 100 })).not.toBeNull();
    expect(tracker.transition("broker", "available", "ready", { pid: 100 })).not.toBeNull();
    // Steady-state polls must not emit duplicate lines.
    expect(tracker.transition("broker", "available", "ready", { pid: 100 })).toBeNull();
    expect(tracker.transition("broker", "available", "ready", { pid: 100 })).toBeNull();

    // Discrete forced event still writes even when from === to.
    expect(
      tracker.transition("legacy_migration", "degraded", "legacy_migration_failed", {
        pid: 100,
        force: true,
        detail: "first failure",
      }),
    ).not.toBeNull();
    expect(
      tracker.transition("legacy_migration", "degraded", "legacy_migration_failed", {
        pid: 100,
        force: true,
        detail: "second failure",
      }),
    ).not.toBeNull();

    const rows = readTransitions(logPath);
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => [row.component, row.from, row.to, row.reason])).toEqual([
      ["broker", null, "starting", "startup"],
      ["broker", "starting", "available", "ready"],
      ["legacy_migration", null, "degraded", "legacy_migration_failed"],
      ["legacy_migration", "degraded", "degraded", "legacy_migration_failed"],
    ]);
  });

  test("rotates active log to .1 when exceeding maxBytes", () => {
    const dir = createTempDir("scout-avail-rotate-");
    const logPath = join(dir, AVAILABILITY_LOG_FILENAME);

    recordAvailabilityTransition({
      ts: 1_797_275_804_000,
      source: "broker",
      component: "broker",
      from: null,
      to: "starting",
      reason: "startup",
      pid: 201,
      detail: "first event exceeding small test threshold",
      logPath,
      maxBytes: 64,
    });
    recordAvailabilityTransition({
      ts: 1_797_275_805_000,
      source: "broker",
      component: "broker",
      from: "starting",
      to: "available",
      reason: "ready",
      pid: 201,
      detail: "second event written after rotation",
      logPath,
      maxBytes: 64,
    });

    const rotatedPath = `${logPath}.1`;
    expect(existsSync(rotatedPath)).toBe(true);
    const archived = readTransitions(rotatedPath);
    const active = readTransitions(logPath);
    expect(archived).toHaveLength(1);
    expect(active).toHaveLength(1);
    expect(archived[0]?.detail).toContain("first event");
    expect(active[0]?.detail).toContain("second event");
  });

  test("ignores unwritable paths without throwing", () => {
    const dir = createTempDir("scout-avail-unwritable-");
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "occupied", "utf8");
    const badPath = join(blocker, AVAILABILITY_LOG_FILENAME);

    const result = recordAvailabilityTransition({
      source: "broker",
      component: "broker",
      from: null,
      to: "starting",
      reason: "startup",
      pid: 1,
      detail: "should never throw",
      logPath: badPath,
    });

    expect(result).toBeNull();
    expect(existsSync(badPath)).toBe(false);
  });

  test("BrokerWebControlService logs web lifecycle transitions without steady-state spam", async () => {
    const dir = createTempDir("scout-avail-web-");
    const logPath = join(dir, AVAILABILITY_LOG_FILENAME);
    const webLogPath = join(dir, "supervised-web.log");
    let now = 1_797_275_800_000;
    let healthy = false;
    let nextPid = 4100;
    const spawned: FakeWebChild[] = [];

    const tracker = new AvailabilityTracker({
      source: "broker",
      logPath,
      now: () => now,
    });

    const service = new BrokerWebControlService({
      brokerControlUrl: "http://127.0.0.1:24400",
      env: { OPENSCOUT_WEB_AUTH_TOKEN: "test-token" },
      availabilityTracker: tracker,
      resolveEntry: () => "/fake/web/entry.ts",
      resolveBun: () => ({ path: "/fake/bun" }),
      resolveLogPath: () => webLogPath,
      resolveWebPort: () => 24410,
      sleep: async () => undefined,
      healthMonitorIntervalMs: 0,
      healthStartupGraceMs: 0,
      healthFailureDurationMs: 20_000,
      now: () => now,
      healthCheck: async () => healthy,
      spawnProcess: () => {
        const child = new FakeWebChild(nextPid++);
        spawned.push(child);
        healthy = true;
        return child;
      },
    });

    const started = await service.startIfNeeded();
    expect(started.running).toBe(true);

    // Steady-state healthy polls must not append duplicate entries.
    now += 10_000;
    await service.checkManagedHealth();
    now += 10_000;
    await service.checkManagedHealth();

    // Three consecutive failures across >= 20s trigger degraded -> restarting -> spawned -> healthy.
    healthy = false;
    now += 10_000;
    await service.checkManagedHealth();
    now += 10_000;
    await service.checkManagedHealth();
    now += 10_000;
    await service.checkManagedHealth();

    // Unexpected crash logs web_exited.
    spawned[spawned.length - 1]!.crash(137);
    await service.stop();

    const rows = readTransitions(logPath);
    expect(rows.map((row) => [row.component, row.from, row.to, row.reason])).toEqual([
      ["web", null, "starting", "web_spawned"],
      ["web", "starting", "available", "web_healthy"],
      ["web", "available", "degraded", "web_unhealthy"],
      ["web", "degraded", "restarting", "web_restarted"],
      ["web", "restarting", "starting", "web_spawned"],
      ["web", "starting", "available", "web_healthy"],
      ["web", "available", "unavailable", "web_exited"],
    ]);
  });
});

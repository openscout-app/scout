import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";

import { openControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import {
  DEFAULT_STATE_STORAGE_BUDGET_MB,
  REGISTERED_RUNTIME_SQLITE_STORES,
  StateStorageBudgetController,
  compactControlPlaneSqlite,
  describeStateStorageBudgetHealth,
  measureStateStorageBudget,
  pruneStateStorageBudget,
  resolveStateStorageBudgetConfig,
  type StateStorageBudgetConfig,
} from "./state-storage-budget.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base = process.platform === "darwin" ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSizedFile(path: string, bytes: number, mtimeMs?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, 0x61));
  if (mtimeMs !== undefined) {
    const seconds = mtimeMs / 1000;
    utimesSync(path, seconds, seconds);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("StateStorageBudget measurement and pullback", () => {
  test("default bucket caps sum cleanly to the total 1.5 GiB ceiling", () => {
    const config = resolveStateStorageBudgetConfig({});
    const sum = Object.values(config.bucketCaps).reduce((acc, value) => acc + value, 0);
    expect(sum).toBe(config.maxTotalBytes);
    expect(config.maxTotalBytes).toBe(DEFAULT_STATE_STORAGE_BUDGET_MB.total * 1024 * 1024);
    expect(config.enforce).toBe(true);
  });

  test("enforces caps on cold/ephemeral state buckets while preserving protected files, active sessions, hot truth, and user files", async () => {
    const root = makeTempDir("scout-state-budget-");
    const home = join(root, "openscout-home");
    const supportDirectory = join(home, "state");
    const controlHome = join(supportDirectory, "control-plane");
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const oldMtime = now - 48 * 60 * 60 * 1_000;
    const recentMtime = now - 10 * 60 * 1_000;

    // User files outside state/ must never be counted or deleted.
    const userGrab = join(home, ".desk", "grabs", "demo-recording.mp4");
    writeSizedFile(userGrab, 50_000, oldMtime);

    // Hot control-plane truth must never be deleted even when over its soft cap.
    const hotDb = join(controlHome, "control-plane.sqlite");
    writeSizedFile(hotDb, 40_000, oldMtime);

    // Codex background home: protected files + old/recent scratch files.
    const codexRoot = join(supportDirectory, "runtime", "codex-background-home");
    const codexConfig = join(codexRoot, "config.toml");
    const codexOldSession = join(codexRoot, "sessions", "2026", "old.jsonl");
    const codexRecentSession = join(codexRoot, "sessions", "2026", "recent.jsonl");
    writeSizedFile(codexConfig, 4_000, oldMtime);
    writeSizedFile(codexOldSession, 20_000, oldMtime);
    writeSizedFile(codexRecentSession, 5_000, recentMtime);

    // Runtime agents: persistent named dir + active session dir + old inactive session dir.
    const agentsRoot = join(supportDirectory, "runtime", "agents");
    const scoutbotFile = join(agentsRoot, "scoutbot", "state.json");
    const activeSessionFile = join(agentsRoot, "session-active-1", "out.log");
    const oldSessionFile = join(agentsRoot, "session-stale-1", "out.log");
    writeSizedFile(scoutbotFile, 12_000, oldMtime);
    writeSizedFile(activeSessionFile, 12_000, oldMtime);
    writeSizedFile(oldSessionFile, 25_000, oldMtime);

    // Dev instances: active instance + dead stale dev instance + live PID dev instance.
    const instancesRoot = join(supportDirectory, "instances");
    const activeInstanceFile = join(instancesRoot, "dev-current", "data.bin");
    const livePidInstanceFile = join(instancesRoot, "dev-live-pid", "data.bin");
    const deadStaleInstanceFile = join(instancesRoot, "dev-abandoned", "data.bin");
    writeSizedFile(activeInstanceFile, 15_000, oldMtime);
    writeSizedFile(livePidInstanceFile, 15_000, oldMtime);
    writeFileSync(join(instancesRoot, "dev-live-pid", "broker.pid"), String(process.pid));
    writeSizedFile(deadStaleInstanceFile, 25_000, oldMtime);
    writeFileSync(join(instancesRoot, "dev-abandoned", "broker.pid"), "99999999");
    utimesSync(join(instancesRoot, "dev-abandoned", "broker.pid"), oldMtime / 1000, oldMtime / 1000);

    // Logs: active open log + rotated gz log.
    const logsRoot = join(supportDirectory, "logs");
    const activeLog = join(logsRoot, "web", "supervised-web.log");
    const rotatedLog = join(logsRoot, "web", "supervised-web.log.1.gz");
    writeSizedFile(activeLog, 10_000, oldMtime);
    writeSizedFile(rotatedLog, 20_000, oldMtime);

    const config: StateStorageBudgetConfig = {
      enforce: true,
      maxTotalBytes: 80_000,
      warnPercent: 80,
      runawayBytesPerHour: 100 * 1024 * 1024,
      activeGraceMs: 2 * 60 * 60 * 1_000,
      instanceGraceMs: 24 * 60 * 60 * 1_000,
      staleAgentRegistrationsWarning: 1000,
      bucketCaps: {
        controlPlaneLive: 10_000,
        historyPartitions: 10_000,
        runtimeCodexHome: 12_000,
        stateArtifacts: 10_000,
        runtimeAgents: 25_000,
        devInstances: 32_000,
        logs: 15_000,
      },
    };

    const report = await pruneStateStorageBudget(
      { supportDirectory, controlHome },
      {
        config,
        now,
        dryRun: false,
        activeAgentIds: new Set(["session-active-1"]),
        activeInstanceName: "dev-current",
      },
    );

    // Resume depends on the original rollout, even past the grace period.
    expect(readFileSync(codexOldSession).length).toBe(20_000);
    expect(existsSync(codexOldSession)).toBe(true);
    expect(existsSync(`${codexOldSession}.gz`)).toBe(false);

    // Non-compressible cold/ephemeral buckets were LRU-evicted.
    expect(report.reclaimedByEvictionBytes).toBe(25_000 + 25_008 + 20_000);
    // Protected files & user files remain untouched.
    expect(existsSync(userGrab)).toBe(true);
    expect(existsSync(hotDb)).toBe(true);
    expect(existsSync(codexConfig)).toBe(true);
    expect(existsSync(codexRecentSession)).toBe(true);
    expect(existsSync(scoutbotFile)).toBe(true);
    expect(existsSync(activeSessionFile)).toBe(true);
    expect(existsSync(activeInstanceFile)).toBe(true);
    expect(existsSync(livePidInstanceFile)).toBe(true);
    expect(existsSync(activeLog)).toBe(true);

    // Over-budget cold/ephemeral items were pulled back.
    expect(existsSync(oldSessionFile)).toBe(false);
    expect(existsSync(deadStaleInstanceFile)).toBe(false);
    expect(existsSync(rotatedLog)).toBe(false);
  });

  test("warns at the 80% watermark and evicts oldest zipped archives if still over cap", async () => {
    const root = makeTempDir("scout-warn-and-rotate-");
    const supportDirectory = join(root, "state");
    const controlHome = join(supportDirectory, "control-plane");
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const oldestMtime = now - 72 * 60 * 60 * 1_000;
    const olderMtime = now - 48 * 60 * 60 * 1_000;

    // 85% of a 10_000-byte logs cap -> triggers warning watermark before eviction.
    writeSizedFile(join(supportDirectory, "logs", "web", "app.log.1"), 8_500, oldestMtime);
    const config: StateStorageBudgetConfig = {
      enforce: true,
      maxTotalBytes: 100_000,
      warnPercent: 80,
      runawayBytesPerHour: 100 * 1024 * 1024,
      activeGraceMs: 60_000,
      instanceGraceMs: 60_000,
      staleAgentRegistrationsWarning: 1000,
      bucketCaps: {
        controlPlaneLive: 50_000,
        historyPartitions: 10_000,
        runtimeCodexHome: 10_000,
        stateArtifacts: 10_000,
        runtimeAgents: 10_000,
        devInstances: 10_000,
        logs: 10_000,
      },
    };

    const status = await measureStateStorageBudget({ supportDirectory, controlHome }, { config, now });
    expect(status.state).toBe("warning");
    expect(status.buckets.logs.nearBudget).toBe(true);
    expect(status.warnings.some((w) => w.includes("nearing cap"))).toBe(true);
    expect(describeStateStorageBudgetHealth(status)).toContain("nearing cap");

    // Zipping alone brings logs from 8.5 KiB down to < 200 B without deleting the archive.
    const zipReport = await pruneStateStorageBudget({ supportDirectory, controlHome }, { config, now, dryRun: false });
    expect(zipReport.compressedItems.length).toBe(1);
    expect(zipReport.removedItems.length).toBe(0);
    expect(existsSync(join(supportDirectory, "logs", "web", "app.log.1.gz"))).toBe(true);

    // If non-compressible binary blobs push codex home above cap even after zipping, oldest is LRU-evicted.
    const codexOldBin = join(supportDirectory, "runtime", "codex-background-home", "generated_images", "old.png");
    const codexNewerBin = join(supportDirectory, "runtime", "codex-background-home", "generated_images", "newer.png");
    writeSizedFile(codexOldBin, 8_000, oldestMtime);
    writeSizedFile(codexNewerBin, 8_000, olderMtime);
    const evictReport = await pruneStateStorageBudget({ supportDirectory, controlHome }, { config, now, dryRun: false });
    expect(existsSync(codexOldBin)).toBe(false);
    expect(existsSync(codexNewerBin)).toBe(true);
    expect(evictReport.removedItems.some((item) => item.path === codexOldBin)).toBe(true);
  });

  test("detects runaway bucket growth rate and surfaces health summary", async () => {
    const root = makeTempDir("scout-runaway-");
    const supportDirectory = join(root, "state");
    const controlHome = join(supportDirectory, "control-plane");
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);

    // Simulate a 30 MiB jump in 10 minutes (180 MiB/hr > 100 MiB/hr runaway threshold).
    writeSizedFile(join(supportDirectory, "logs", "spike.log.1.gz"), 30 * 1024 * 1024, now);
    const status = await measureStateStorageBudget(
      { supportDirectory, controlHome },
      {
        now,
        previous: {
          checkedAt: now - 10 * 60 * 1_000,
          buckets: {
            controlPlaneLive: 0,
            historyPartitions: 0,
            runtimeCodexHome: 0,
            stateArtifacts: 0,
            runtimeAgents: 0,
            devInstances: 0,
            logs: 0,
          },
        },
        staleAgentCount: 1500,
      },
    );

    expect(status.state).toBe("runaway");
    expect(status.runawayBuckets).toEqual(["logs"]);
    expect(status.staleAgentRegistrations.aboveWarning).toBe(true);
    const healthMessage = describeStateStorageBudgetHealth(status);
    expect(healthMessage).toContain("runaway growth");
    expect(healthMessage).toContain("1500 stale agent registrations");
  });

  test("StateStorageBudgetController enforces pullback and records lastPrune telemetry", async () => {
    const root = makeTempDir("scout-budget-controller-");
    const supportDirectory = join(root, "state");
    const controlHome = join(supportDirectory, "control-plane");
    const oldMtime = Date.now() - 48 * 60 * 60 * 1_000;
    writeSizedFile(join(supportDirectory, "logs", "web", "app.log.1.gz"), 20_000, oldMtime);

    const controller = new StateStorageBudgetController(
      { supportDirectory, controlHome },
      {
        config: {
          enforce: true,
          maxTotalBytes: 100_000,
          warnPercent: 80,
          runawayBytesPerHour: 100 * 1024 * 1024,
          activeGraceMs: 60_000,
          instanceGraceMs: 60_000,
          staleAgentRegistrationsWarning: 1000,
          bucketCaps: {
            controlPlaneLive: 50_000,
            historyPartitions: 10_000,
            runtimeCodexHome: 10_000,
            stateArtifacts: 10_000,
            runtimeAgents: 10_000,
            devInstances: 10_000,
            logs: 1_000,
          },
        },
      },
    );

    const report = await controller.enforce();
    expect(report).not.toBeNull();
    expect(report?.reclaimedBytes).toBe(20_000);
    expect(controller.status().lastPrune?.reclaimedBytes).toBe(20_000);
    expect(controller.status().state).toBe("ready");
  });

  test("enforces two-stage zip+LRU on operational stateArtifacts while preserving user shows, pairing, and recent artifacts", async () => {
    const root = makeTempDir("scout-state-artifacts-");
    const supportDirectory = join(root, "state");
    const controlHome = join(supportDirectory, "control-plane");
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const oldestMtime = now - 72 * 60 * 60 * 1_000;
    const olderMtime = now - 48 * 60 * 60 * 1_000;
    const recentMtime = now - 10 * 60 * 1_000;

    // Protected user-owned media & pairing state must never be measured or pruned as stateArtifacts.
    const userShow = join(supportDirectory, "shows", "show-1", "frame.png");
    const pairingFile = join(supportDirectory, "pairing", "keys.json");
    writeSizedFile(userShow, 30_000, oldestMtime);
    writeSizedFile(pairingFile, 30_000, oldestMtime);

    // Operational artifacts across supportDirectory and controlHome.
    const oldBackup = join(controlHome, "broker-journal.jsonl.bak-enospace");
    const oldReleaseArtifact = join(controlHome, "release-train", "run-1.bin");
    const oldDeploymentLog = join(supportDirectory, "deployments", "dep-1.json");
    const recentWorkArchive = join(supportDirectory, "work-archives", "active.json");
    writeSizedFile(oldBackup, 20_000, oldestMtime);
    writeSizedFile(oldReleaseArtifact, 15_000, olderMtime);
    writeSizedFile(oldDeploymentLog, 12_000, olderMtime);
    writeSizedFile(recentWorkArchive, 5_000, recentMtime);

    const config: StateStorageBudgetConfig = {
      enforce: true,
      maxTotalBytes: 200_000,
      warnPercent: 80,
      runawayBytesPerHour: 100 * 1024 * 1024,
      activeGraceMs: 2 * 60 * 60 * 1_000,
      instanceGraceMs: 24 * 60 * 60 * 1_000,
      staleAgentRegistrationsWarning: 1000,
      bucketCaps: {
        controlPlaneLive: 50_000,
        historyPartitions: 20_000,
        runtimeCodexHome: 20_000,
        stateArtifacts: 18_000,
        runtimeAgents: 20_000,
        devInstances: 20_000,
        logs: 20_000,
      },
    };

    const statusBefore = await measureStateStorageBudget({ supportDirectory, controlHome }, { config, now });
    expect(statusBefore.buckets.stateArtifacts.bytes).toBe(20_000 + 15_000 + 12_000 + 5_000);
    expect(statusBefore.buckets.stateArtifacts.overBudget).toBe(true);

    const report = await pruneStateStorageBudget({ supportDirectory, controlHome }, { config, now, dryRun: false });
    expect(report.buckets.stateArtifacts.compressedCount).toBe(2);
    expect(report.buckets.stateArtifacts.removedCount).toBeGreaterThanOrEqual(1);
    expect(report.buckets.stateArtifacts.afterBytes).toBeLessThanOrEqual(18_000);

    // Recent file + user shows + pairing stayed untouched.
    expect(existsSync(recentWorkArchive)).toBe(true);
    expect(existsSync(userShow)).toBe(true);
    expect(existsSync(pairingFile)).toBe(true);
    // Aged non-compressible release binary was LRU-evicted after zipping alone couldn't fit under cap.
    expect(existsSync(oldReleaseArtifact)).toBe(false);
  });

  test("dedicated caps skip active, claimed, open and symlinked queues and age out heap snapshots", async () => {
    const supportDirectory = makeTempDir("scout-ephemeral-");
    const paths = { supportDirectory, controlHome: join(supportDirectory, "control") };
    const now = Date.now();
    const hour = 3_600_000;
    const spool = join(supportDirectory, "session-hub", "spool");
    const memory = join(supportDirectory, "logs", "broker", "memory");
    for (const name of ["active", "open", ".draining-abc"]) writeSizedFile(join(spool, name + ".ndjson"), 8192, now - 48 * hour);
    writeSizedFile(join(spool, "recent.ndjson"), 17 * 1024 * 1024, now);
    writeSizedFile(join(spool, "idle.ndjson"), 8192, now - 3 * hour);
    symlinkSync(join(spool, "active.ndjson"), join(spool, "link.ndjson"));
    for (const age of [1, 2, 25]) writeSizedFile(join(memory, age + ".heapsnapshot"), 100, now - age * hour);
    const options = { now, activeAgentIds: new Set(["active"]), idleProbe: async (files: string[]) => !files.includes(join(spool, "open.ndjson")) };
    const dry = await pruneStateStorageBudget(paths, { ...options, dryRun: true });
    expect(dry.removedItems).toHaveLength(2);
    expect(readdirSync(memory)).toHaveLength(3);
    const report = await pruneStateStorageBudget(paths, options);
    expect(report.compressedItems.map(c => c.sourcePath)).toEqual([join(spool, "idle.ndjson")]);
    expect(readdirSync(memory)).toEqual(["1.heapsnapshot"]);
    expect(readdirSync(spool).filter(name => name.endsWith(".ndjson")).sort())
      .toEqual([".draining-abc.ndjson", "active.ndjson", "link.ndjson", "open.ndjson", "recent.ndjson"]);
    await pruneStateStorageBudget(paths, { ...options, now: now + 25 * hour });
    expect(readdirSync(memory)).toHaveLength(0);
  });

  test("idle background homes compact oversized stores without losing rows and rotate only stale rollouts", async () => {
    const supportDirectory = makeTempDir("scout-idle-codex-");
    const paths = { supportDirectory, controlHome: join(supportDirectory, "control") };
    const home = join(supportDirectory, "runtime", "codex-background-home.noindex");
    const stale = join(home, "sessions", "2026", "rollout-old.jsonl");
    const recent = join(home, "sessions", "rollout-recent.jsonl");
    writeSizedFile(stale, 8192, 1000);
    writeSizedFile(recent, 8192);
    const dbs = ["logs_2.sqlite", "thread_history_1.sqlite"].map(name => join(home, name));
    for (const path of dbs) {
      const db = openControlPlaneSqliteDatabase(path, { create: true });
      db.exec("PRAGMA auto_vacuum=NONE; CREATE TABLE data(k INTEGER PRIMARY KEY, v BLOB); INSERT INTO data VALUES(1, zeroblob(35000000)),(2, 'keep'); DELETE FROM data WHERE k=1;");
      db.close?.();
      utimesSync(path, 1, 1);
    }
    const idleProbe = async () => true;
    const lock = join(home, "thread-writer-locks", "busy.lock");
    writeSizedFile(lock, 1);
    await pruneStateStorageBudget(paths, { idleProbe: async files => !files.includes(lock) });
    expect(existsSync(stale)).toBe(true);
    const wal = dbs[0] + "-wal";
    writeSizedFile(wal, 4096);
    const pinned = await pruneStateStorageBudget(paths, { idleProbe, dryRun: true });
    expect(pinned.reclaimedByCompactionBytes).toBeLessThan(36_000_000);
    rmSync(wal);
    expect((await pruneStateStorageBudget(paths, { idleProbe, dryRun: true })).reclaimedByCompactionBytes).toBeGreaterThan(60_000_000);
    expect(statSync(dbs[0]!).size).toBeGreaterThan(34_000_000);
    const report = await pruneStateStorageBudget(paths, { idleProbe });
    expect(report.reclaimedByCompactionBytes).toBeGreaterThan(60_000_000);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(stale)).toBe(false);
    expect(zstdDecompressSync(readFileSync(stale + ".zst")).toString()).toBe("a".repeat(8192));
    for (const path of dbs) {
      const db = openControlPlaneSqliteDatabase(path, { readonly: true });
      expect(db.query("SELECT v FROM data").get()).toEqual({ v: "keep" });
      db.close?.();
    }
  });

  test("surfaces the largest file in warnings when codex-background-home exceeds cap", async () => {
    const root = makeTempDir("scout-codex-diag-");
    const supportDirectory = join(root, "state");
    const controlHome = join(supportDirectory, "control-plane");
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);

    const threadHistory = join(supportDirectory, "runtime", "codex-background-home", "thread_history_1.sqlite");
    writeSizedFile(threadHistory, 2 * 1024 * 1024, now);

    const config: StateStorageBudgetConfig = {
      enforce: true,
      maxTotalBytes: 10 * 1024 * 1024,
      warnPercent: 80,
      runawayBytesPerHour: 100 * 1024 * 1024,
      activeGraceMs: 60_000,
      instanceGraceMs: 60_000,
      staleAgentRegistrationsWarning: 1000,
      bucketCaps: {
        controlPlaneLive: 2 * 1024 * 1024,
        historyPartitions: 2 * 1024 * 1024,
        runtimeCodexHome: 1 * 1024 * 1024,
        stateArtifacts: 1 * 1024 * 1024,
        runtimeAgents: 2 * 1024 * 1024,
        devInstances: 1 * 1024 * 1024,
        logs: 1 * 1024 * 1024,
      },
    };

    const status = await measureStateStorageBudget({ supportDirectory, controlHome }, { config, now });
    expect(status.buckets.runtimeCodexHome.overBudget).toBe(true);
    expect(status.warnings.some((w) => w.includes("thread_history_1.sqlite"))).toBe(true);
  });
});

describe("runtime SQLite store registration guardrail", () => {
  test("every literal .sqlite database filename in packages/runtime/src is registered in REGISTERED_RUNTIME_SQLITE_STORES", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const registered = new Set(Object.keys(REGISTERED_RUNTIME_SQLITE_STORES));
    const unregistered: string[] = [];

    function walk(dir: string): void {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "test-helpers" || entry.name === "test-fixtures" || entry.name === "test-support") continue;
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
        const text = readFileSync(full, "utf8");
        const matches = text.matchAll(/["'`]([a-z0-9._-]+\.sqlite)["'`]/gi);
        for (const match of matches) {
          const filename = match[1]!;
          if (filename.endsWith(".quarantine.sqlite") || filename === "quarantine.sqlite") continue;
          if (!registered.has(filename)) {
            unregistered.push(`${full.slice(srcRoot.length + 1)} -> ${filename}`);
          }
        }
      }
    }

    walk(srcRoot);
    expect(unregistered).toEqual([]);
  });
});

describe("compactControlPlaneSqlite", () => {
  test("upgrades auto_vacuum=0 to INCREMENTAL, drops legacy events while keeping mesh.bridge.lifecycle, respects briefings migration gate, and enforces 2x free disk safety", async () => {
    const dir = makeTempDir("scout-cp-compact-");
    const dbPath = join(dir, "control-plane.sqlite");
    const webStateDbPath = join(dir, "web-state.sqlite");

    // Create a legacy auto_vacuum=0 database with events, briefings, and dead freelist pages.
    const db = openControlPlaneSqliteDatabase(dbPath, { create: true });
    try {
      db.exec(`
        PRAGMA auto_vacuum = NONE;
        CREATE TABLE events (id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL);
        CREATE TABLE briefings (id TEXT PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE junk (id INTEGER PRIMARY KEY, blob TEXT NOT NULL);
      `);
      for (let i = 0; i < 40; i++) {
        db.query("INSERT INTO events (id, kind, payload_json) VALUES (?1, ?2, ?3)").run(`ev-${i}`, "flight.updated", "x".repeat(4000));
        db.query("INSERT INTO junk (blob) VALUES (?1)").run("y".repeat(4000));
      }
      db.query("INSERT INTO events (id, kind, payload_json) VALUES ('ev-bridge', 'mesh.bridge.lifecycle', '{}')").run();
      db.query("INSERT INTO briefings (id, body) VALUES ('b-1', ?1)").run("z".repeat(8000));
      db.exec("DELETE FROM junk;");
    } finally {
      db.close?.();
    }

    // Without web-state.sqlite import marker, briefings are NOT confirmed and must be kept.
    const dryWithoutWeb = await compactControlPlaneSqlite({ dbPath, webStateDbPath, dryRun: true, freeDiskBytes: 100 * 1024 * 1024 });
    expect(dryWithoutWeb.autoVacuumBefore).toBe(0);
    expect(dryWithoutWeb.legacyEventsCount).toBe(40);
    expect(dryWithoutWeb.migratedBriefingsConfirmed).toBe(false);
    expect(dryWithoutWeb.migratedBriefingsCount).toBe(0);
    expect(dryWithoutWeb.freelistBytesBefore).toBeGreaterThan(0);

    // Insufficient free disk (< 2x DB size) blocks compaction cleanly without modifying the DB.
    const blocked = await compactControlPlaneSqlite({ dbPath, webStateDbPath, dryRun: false, freeDiskBytes: 1024 });
    expect(blocked.vacuumed).toBe(false);
    expect(blocked.blockedReason).toContain("VACUUM needs at least");

    // Now create web-state.sqlite with control-plane-import-v1 proof.
    const webDb = openControlPlaneSqliteDatabase(webStateDbPath, { create: true });
    try {
      webDb.exec("CREATE TABLE web_state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
      webDb.query("INSERT INTO web_state_meta (key, value) VALUES ('control-plane-import-v1', '1')").run();
    } finally {
      webDb.close?.();
    }

    const compacted = await compactControlPlaneSqlite({ dbPath, webStateDbPath, dryRun: false, freeDiskBytes: 100 * 1024 * 1024 });
    expect(compacted.vacuumed).toBe(true);
    expect(compacted.autoVacuumBefore).toBe(0);
    expect(compacted.autoVacuumAfter).toBe(2);
    expect(compacted.deletedLegacyEvents).toBe(40);
    expect(compacted.deletedMigratedBriefings).toBe(1);
    expect(compacted.afterBytes).toBeLessThan(compacted.beforeBytes);
    expect(compacted.freelistBytesAfter).toBe(0);

    // Verify mesh.bridge.lifecycle event survived intact while legacy entity events and migrated briefings were cleared.
    const check = openControlPlaneSqliteDatabase(dbPath, { readonly: true, create: false });
    try {
      const remainingEvents = check.query<{ id: string; kind: string }>("SELECT id, kind FROM events").all();
      expect(remainingEvents).toEqual([{ id: "ev-bridge", kind: "mesh.bridge.lifecycle" }]);
      const remainingBriefings = check.query<{ n: number }>("SELECT COUNT(*) AS n FROM briefings").get();
      expect(remainingBriefings?.n).toBe(0);
    } finally {
      check.close?.();
    }
  });

  test("compacts legacy auto_vacuum=0 catalog databases", async () => {
    const dir = makeTempDir("scout-catalog-compact-");
    const dbPath = join(dir, "control-plane.sqlite");
    const historyDir = join(dir, "history");
    const catalogPath = join(historyDir, "catalog.sqlite");

    // Create an already-compact control-plane.sqlite (auto_vacuum=2) alongside a legacy auto_vacuum=0 catalog.sqlite with dead freelist.
    const cpDb = openControlPlaneSqliteDatabase(dbPath, { create: true });
    try {
      cpDb.exec("PRAGMA auto_vacuum = INCREMENTAL; CREATE TABLE meta (k TEXT PRIMARY KEY);");
    } finally {
      cpDb.close?.();
    }

    mkdirSync(historyDir, { recursive: true });
    const catDb = openControlPlaneSqliteDatabase(catalogPath, { create: true });
    try {
      catDb.exec("PRAGMA auto_vacuum = NONE; CREATE TABLE records (kind TEXT, id TEXT, payload TEXT);");
      for (let i = 0; i < 60; i++) {
        catDb.query("INSERT INTO records (kind, id, payload) VALUES ('message', ?1, ?2)").run(`m-${i}`, "x".repeat(4000));
      }
      catDb.exec("DELETE FROM records WHERE id != 'm-0';");
    } finally {
      catDb.close?.();
    }

    const dry = await compactControlPlaneSqlite({ dbPath, catalogDbPath: catalogPath, dryRun: true, freeDiskBytes: 100 * 1024 * 1024 });
    expect(dry.vacuumNeeded).toBe(false);
    expect(dry.catalog?.exists).toBe(true);
    expect(dry.catalog?.autoVacuumBefore).toBe(0);
    expect(dry.catalog?.freelistBytesBefore).toBeGreaterThan(0);
    expect(dry.catalog?.vacuumNeeded).toBe(true);

    const live = await compactControlPlaneSqlite({ dbPath, catalogDbPath: catalogPath, dryRun: false, freeDiskBytes: 100 * 1024 * 1024 });
    expect(live.vacuumed).toBe(false);
    expect(live.catalog?.vacuumed).toBe(true);
    expect(live.catalog?.autoVacuumAfter).toBe(2);
    expect(live.catalog?.freelistBytesAfter).toBe(0);
    expect(live.catalog?.afterBytes).toBeLessThan(live.catalog?.beforeBytes ?? 0);
  });
});

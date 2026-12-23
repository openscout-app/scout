import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  HOME_MIGRATE_JOURNAL_FILENAME,
  HOME_MIGRATE_LOCK_FILENAME,
  HOME_MIGRATE_MOVED_FILENAME,
  HomeMigrationError,
  inspectHomeLayoutStatus,
  planHomeMigration,
  resolveHomeMigrationPaths,
  runHomeMigration,
  type HomeMigrationJournal,
} from "./home-migrate.ts";
import {
  claimOpenScoutInstance,
  deriveOpenScoutInstanceLayout,
  findOpenScoutInstanceIsolationViolations,
  readOpenScoutInstanceLedger,
} from "./instance.ts";
import { loadOrCreateNodeIdentity } from "./node-identity.ts";
import { PAIRING_HOST_BINDING_FILE } from "./pairing-security/host-binding.ts";
import { PairingTrustOwner } from "./pairing-security/trust-owner.ts";

const sandboxes: string[] = [];

function createSandbox(platform: NodeJS.Platform = "darwin", env: NodeJS.ProcessEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "openscout-home-migrate-test-"));
  sandboxes.push(home);
  const paths = resolveHomeMigrationPaths({ home, platform, env });
  return { home, platform, env, paths };
}

function createWalDatabase(dbPath: string, marker: string): void {
  mkdirSync(join(dbPath, ".."), { recursive: true });
  const db = new Database(dbPath, { create: true });
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA wal_autocheckpoint = 0;");
    db.exec("CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, marker TEXT NOT NULL);");
    db.query("INSERT INTO entries (marker) VALUES (?1);").run(marker);
  } finally {
    db.close();
  }
}

function readDbMarkers(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.query("SELECT marker FROM entries ORDER BY id ASC;").all() as Array<{ marker: string }>;
    return rows.map((row) => row.marker);
  } finally {
    db.close();
  }
}

afterEach(() => {
  for (const dir of sandboxes.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("planHomeMigration & runHomeMigration", () => {
  test("dry-run previews every move and conflict with zero disk mutations and no lock", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");
    mkdirSync(join(paths.legacyScoutDir, "skills"), { recursive: true });
    writeFileSync(join(paths.legacyScoutDir, "skills", "custom.md"), "# skill\n");
    writeFileSync(join(paths.legacyScoutDir, "config.json"), '{"version":1}\n');
    mkdirSync(join(paths.legacyScoutDir, "work", "wt-1"), { recursive: true });
    mkdirSync(join(paths.openscoutHome, "control-plane"), { recursive: true });
    mkdirSync(join(paths.openscoutHome, "release-evidence"), { recursive: true });
    mkdirSync(paths.legacySupportDir, { recursive: true });
    writeFileSync(join(paths.legacySupportDir, "settings.json"), '{"ok":true}\n');
    writeFileSync(join(paths.legacySupportDir, "old.bak"), "backup");
    writeFileSync(join(paths.legacySupportDir, "scratch.tmp"), "temp");
    mkdirSync(paths.legacyDeskDir, { recursive: true });
    mkdirSync(join(home, ".fab"), { recursive: true });
    writeFileSync(join(home, ".fab", "keep.txt"), "fab-owned");

    const result = await runHomeMigration({ home, platform, env, dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.movedCount).toBe(0);
    expect(result.plan.moves.length).toBeGreaterThanOrEqual(6);
    expect(result.plan.skipped.some((entry) => entry.source === join(paths.legacyScoutDir, "work") && entry.reason?.includes("git worktree move"))).toBe(true);
    expect(result.plan.skipped.some((entry) => entry.source.endsWith("old.bak"))).toBe(true);
    expect(result.plan.skipped.some((entry) => entry.source.endsWith("scratch.tmp"))).toBe(true);
    expect(result.plan.entries.some((entry) => entry.source.includes(".fab"))).toBe(false);

    // Zero disk mutations: no state dir, no cache dir, no lock, no journal, no MOVED.md.
    expect(existsSync(paths.stateDir)).toBe(false);
    expect(existsSync(paths.cacheDir)).toBe(false);
    expect(existsSync(paths.lockPath)).toBe(false);
    expect(existsSync(paths.journalPath)).toBe(false);
    expect(existsSync(join(paths.legacyScoutDir, HOME_MIGRATE_MOVED_FILENAME))).toBe(false);
    expect(existsSync(join(paths.legacyScoutDir, "skills", "custom.md"))).toBe(true);
    expect(existsSync(paths.legacyDeskDir)).toBe(true);
  });

  test("the migrated registry keeps the instance root and port reservation isolated", async () => {
    const { home, platform, env, paths } = createSandbox();
    const registry = join(paths.openscoutHome, "instances");
    const entry = claimOpenScoutInstance("review", { OPENSCOUT_INSTANCE_REGISTRY: registry }, home);
    expect(entry).not.toBeNull();
    const options = { home, platform, env, name: "review" };
    expect(deriveOpenScoutInstanceLayout(options).root).toBe(join(registry, "review"));

    await runHomeMigration({ home, platform, env, assertWritersStopped: () => {} });

    const root = join(paths.stateDir, "instances", "review");
    const layout = deriveOpenScoutInstanceLayout(options);
    expect(layout.root).toBe(root);
    expect(layout.ports.broker).toBe(entry!.portBase);
    expect(readOpenScoutInstanceLedger(env, home).instances.review).toEqual(entry!);
    expect(findOpenScoutInstanceIsolationViolations({
      ...options, extraPaths: [{ label: "instance", value: layout.supportDirectory }],
    })).toEqual([]);
    expect(findOpenScoutInstanceIsolationViolations({
      ...options, extraPaths: [{ label: "prod", value: join(paths.stateDir, "pairing") }],
    })).toHaveLength(1);
    expect(existsSync(registry)).toBe(false);
  });

  test("migrates all layout classes, checkpoints real SQLite WAL databases, enforces 0700 pairing, leaves work and .fab untouched, and writes MOVED.md", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");

    // 1. Legacy ~/.scout operator catalogs, config fallbacks, state, and worktrees
    for (const dir of ["skills", "artifacts", "reports", "reviews"]) {
      mkdirSync(join(paths.legacyScoutDir, dir), { recursive: true });
      writeFileSync(join(paths.legacyScoutDir, dir, `${dir}.txt`), dir);
    }
    for (const file of ["config.json", "user.json", "project.json", "continuation-policy.json", "crew.json"]) {
      writeFileSync(join(paths.legacyScoutDir, file), JSON.stringify({ file }));
    }
    mkdirSync(join(paths.legacyScoutDir, "pairing"), { recursive: true });
    chmodSync(join(paths.legacyScoutDir, "pairing"), 0o755);
    writeFileSync(join(paths.legacyScoutDir, "pairing", "identity.key"), "secret");
    mkdirSync(join(paths.legacyScoutDir, "local-edge"), { recursive: true });
    mkdirSync(join(paths.legacyScoutDir, "world-team"), { recursive: true });
    mkdirSync(join(paths.legacyScoutDir, "world-team-history"), { recursive: true });
    mkdirSync(join(paths.legacyScoutDir, "work", "feature-branch"), { recursive: true });
    writeFileSync(join(paths.legacyScoutDir, "work", "feature-branch", ".git"), "gitdir: /repo/.git/worktrees/feature-branch\n");

    // 2. ~/.openscout state + cache (including real SQLite WAL DB with uncheckpointed rows)
    const brokerDbSource = join(paths.openscoutHome, "control-plane", "broker.sqlite");
    createWalDatabase(brokerDbSource, "wal-committed-row");
    for (const dir of ["relay", "instances", "work-archives", "backups"]) {
      mkdirSync(join(paths.openscoutHome, dir), { recursive: true });
      writeFileSync(join(paths.openscoutHome, dir, "marker.txt"), dir);
    }
    for (const dir of ["release-evidence", "evidence"]) {
      mkdirSync(join(paths.openscoutHome, dir), { recursive: true });
      writeFileSync(join(paths.openscoutHome, dir, "build.json"), "{}");
    }

    // 3. Legacy Application Support dir (including WAL DB, identity files, and stray .bak/.tmp)
    const supportRuntimeDb = join(paths.legacySupportDir, "runtime", "state.sqlite");
    createWalDatabase(supportRuntimeDb, "support-wal-row");
    for (const dir of ["logs", "deployments", "catalog"]) {
      mkdirSync(join(paths.legacySupportDir, dir), { recursive: true });
    }
    for (const file of [
      "settings.json",
      "relay-agents.json",
      "managed-installs.json",
      "agent-status.json",
      "workspace-state.json",
      ".host-info",
      "rpc-runtime-cutover-v1",
      "node-identity.json",
      "node-tls-identity.json",
    ]) {
      writeFileSync(join(paths.legacySupportDir, file), file);
    }
    writeFileSync(join(paths.legacySupportDir, "settings.json.bak"), "stray-bak");
    writeFileSync(join(paths.legacySupportDir, "partial.tmp"), "stray-tmp");

    // 4. Scout Desk and untouched ~/.fab
    mkdirSync(join(paths.legacyDeskDir, "grabs"), { recursive: true });
    writeFileSync(join(paths.legacyDeskDir, "grabs", "clip.txt"), "desk-grab");
    mkdirSync(join(home, ".fab"), { recursive: true });
    writeFileSync(join(home, ".fab", "config.json"), '{"fab":true}');

    let writerChecks = 0;
    const result = await runHomeMigration({
      home,
      platform,
      env,
      assertWritersStopped: () => {
        writerChecks += 1;
      },
      now: () => new Date("2026-11-28T12:00:00.000Z"),
    });

    expect(writerChecks).toBe(1);
    expect(result.dryRun).toBe(false);
    expect(result.resumed).toBe(false);
    expect(result.alreadyMigrated).toBe(false);
    expect(result.conflictCount).toBe(0);
    expect(result.journal?.status).toBe("completed");
    expect(existsSync(paths.lockPath)).toBe(false);

    // Operator catalogs & config moved to ~/.openscout top level
    for (const dir of ["skills", "artifacts", "reports", "reviews"]) {
      expect(readFileSync(join(paths.openscoutHome, dir, `${dir}.txt`), "utf8")).toBe(dir);
    }
    for (const file of ["config.json", "user.json", "project.json", "continuation-policy.json", "crew.json"]) {
      expect(existsSync(join(paths.openscoutHome, file))).toBe(true);
    }

    // Scout-owned state moved into ~/.openscout/state
    const movedBrokerDb = join(paths.stateDir, "control-plane", "broker.sqlite");
    const movedSupportDb = join(paths.stateDir, "runtime", "state.sqlite");
    expect(result.checkpointedDatabases).toContain(brokerDbSource);
    expect(result.checkpointedDatabases).toContain(supportRuntimeDb);
    expect(readDbMarkers(movedBrokerDb)).toEqual(["wal-committed-row"]);
    expect(readDbMarkers(movedSupportDb)).toEqual(["support-wal-row"]);
    // WAL files truncated (0 bytes or removed)
    for (const dbPath of [movedBrokerDb, movedSupportDb]) {
      const walPath = `${dbPath}-wal`;
      if (existsSync(walPath)) {
        expect(statSync(walPath).size).toBe(0);
      }
    }

    // Pairing directory mode enforced to 0700
    const movedPairingDir = join(paths.stateDir, "pairing");
    expect(existsSync(join(movedPairingDir, "identity.key"))).toBe(true);
    expect(statSync(movedPairingDir).mode & 0o777).toBe(0o700);

    for (const name of [
      "relay",
      "instances",
      "work-archives",
      "backups",
      "local-edge",
      "world-team",
      "world-team-history",
      "logs",
      "deployments",
      "catalog",
      "settings.json",
      "relay-agents.json",
      "managed-installs.json",
      "agent-status.json",
      "workspace-state.json",
      ".host-info",
      "rpc-runtime-cutover-v1",
      "node-identity.json",
      "node-tls-identity.json",
    ]) {
      expect(existsSync(join(paths.stateDir, name)), name).toBe(true);
    }

    // Stray .bak / .tmp skipped and NOT moved into state/
    expect(existsSync(join(paths.stateDir, "settings.json.bak"))).toBe(false);
    expect(existsSync(join(paths.stateDir, "partial.tmp"))).toBe(false);
    expect(existsSync(join(paths.legacySupportDir, "settings.json.bak"))).toBe(true);

    // Cache moved into ~/.openscout/cache
    expect(existsSync(join(paths.cacheDir, "release-evidence", "build.json"))).toBe(true);
    expect(existsSync(join(paths.cacheDir, "evidence", "build.json"))).toBe(true);

    // Scout Desk moved into ~/.openscout/.desk
    expect(existsSync(paths.legacyDeskDir)).toBe(false);
    expect(readFileSync(join(paths.deskDir, "grabs", "clip.txt"), "utf8")).toBe("desk-grab");

    // ~/.scout/work and ~/.fab completely untouched
    expect(existsSync(join(paths.legacyScoutDir, "work", "feature-branch", ".git"))).toBe(true);
    expect(existsSync(join(paths.openscoutHome, "work"))).toBe(false);
    expect(readFileSync(join(home, ".fab", "config.json"), "utf8")).toBe('{"fab":true}');

    // MOVED.md written in retired legacy folders that still exist
    const scoutMoved = join(paths.legacyScoutDir, HOME_MIGRATE_MOVED_FILENAME);
    const supportMoved = join(paths.legacySupportDir, HOME_MIGRATE_MOVED_FILENAME);
    expect(result.movedMarkers).toEqual([scoutMoved, supportMoved]);
    expect(readFileSync(scoutMoved, "utf8")).toContain("~/.openscout");
    expect(readFileSync(scoutMoved, "utf8")).toContain("git worktree move");
    expect(readFileSync(supportMoved, "utf8")).toContain("~/.openscout");

    // Second run is a clean idempotent no-op
    const secondRun = await runHomeMigration({ home, platform, env });
    expect(secondRun.alreadyMigrated).toBe(true);
    expect(secondRun.movedCount).toBe(0);
  });

  test("resolves Linux XDG_DATA_HOME and default ~/.local/share/openscout support paths", async () => {
    const customXdg = createSandbox("linux", { XDG_DATA_HOME: "/tmp/custom-xdg-ignored" });
    const xdgDir = join(customXdg.home, "xdg-data");
    const envWithXdg = { XDG_DATA_HOME: xdgDir };
    const xdgPaths = resolveHomeMigrationPaths({ home: customXdg.home, platform: "linux", env: envWithXdg });
    expect(xdgPaths.legacySupportDir).toBe(join(xdgDir, "openscout"));

    mkdirSync(xdgPaths.legacySupportDir, { recursive: true });
    writeFileSync(join(xdgPaths.legacySupportDir, "settings.json"), '{"linux":true}');
    const res = await runHomeMigration({ home: customXdg.home, platform: "linux", env: envWithXdg });
    expect(res.movedCount).toBe(1);
    expect(readFileSync(join(xdgPaths.stateDir, "settings.json"), "utf8")).toBe('{"linux":true}');

    const defaultLinux = createSandbox("linux", {});
    expect(defaultLinux.paths.legacySupportDir).toBe(join(defaultLinux.home, ".local", "share", "openscout"));
  });

  test("preserves conflicts with .legacy-YYYY-MM-DD and never merges two SQLite databases", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");
    const targetDb = join(paths.stateDir, "control-plane", "broker.sqlite");
    const legacyDb = join(paths.openscoutHome, "control-plane", "broker.sqlite");
    createWalDatabase(targetDb, "current-state-row");
    createWalDatabase(legacyDb, "legacy-row");

    const result = await runHomeMigration({
      home,
      platform,
      env,
      now: () => new Date("2026-11-28T05:00:00.000Z"),
    });

    expect(result.conflictCount).toBe(1);
    expect(result.movedCount).toBe(0);
    const conflictDir = join(paths.stateDir, "control-plane.legacy-2026-11-28");
    expect(existsSync(conflictDir)).toBe(true);
    expect(existsSync(join(paths.openscoutHome, "control-plane"))).toBe(false);

    // Target DB retains ONLY its own data; legacy DB retains ONLY legacy data (never merged).
    expect(readDbMarkers(targetDb)).toEqual(["current-state-row"]);
    expect(readDbMarkers(join(conflictDir, "broker.sqlite"))).toEqual(["legacy-row"]);

    const journal = JSON.parse(readFileSync(paths.journalPath, "utf8")) as HomeMigrationJournal;
    expect(journal.status).toBe("completed");
    expect(journal.entries[0]?.status).toBe("conflict");
    expect(journal.entries[0]?.conflictTarget).toBe(conflictDir);
  });

  test("aborts immediately on EXDEV without copying or deleting source and releases lock", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");
    mkdirSync(join(paths.legacyScoutDir, "skills"), { recursive: true });
    writeFileSync(join(paths.legacyScoutDir, "skills", "a.md"), "keep-me");

    let caught: unknown;
    try {
      await runHomeMigration({
        home,
        platform,
        env,
        renameImpl: () => {
          const err = new Error("EXDEV: cross-device link not permitted") as NodeJS.ErrnoException;
          err.code = "EXDEV";
          throw err;
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HomeMigrationError);
    expect((caught as HomeMigrationError).code).toBe("EXDEV");
    expect((caught as HomeMigrationError).message).toContain("EXDEV");

    // Source is completely intact, target was never copied, lock released, journal marked failed.
    expect(readFileSync(join(paths.legacyScoutDir, "skills", "a.md"), "utf8")).toBe("keep-me");
    expect(existsSync(join(paths.openscoutHome, "skills"))).toBe(false);
    expect(existsSync(paths.lockPath)).toBe(false);
    const journal = JSON.parse(readFileSync(paths.journalPath, "utf8")) as HomeMigrationJournal;
    expect(journal.status).toBe("failed");
    expect(journal.error).toContain("EXDEV");
  });

  test("refuses when exclusive lock is already held and does not remove the existing lock", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");
    mkdirSync(join(paths.legacyScoutDir, "skills"), { recursive: true });
    mkdirSync(paths.stateDir, { recursive: true });
    writeFileSync(
      paths.lockPath,
      JSON.stringify({ pid: 99999, startedAt: "2026-11-28T00:00:00.000Z", command: "scout home migrate" }),
    );

    let caught: unknown;
    try {
      await runHomeMigration({ home, platform, env });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HomeMigrationError);
    expect((caught as HomeMigrationError).code).toBe("LOCK_HELD");
    expect((caught as HomeMigrationError).message).toContain("scout home migrate");
    expect((caught as HomeMigrationError).message).toContain("99999");
    expect(existsSync(paths.lockPath)).toBe(true);
    expect(existsSync(join(paths.legacyScoutDir, "skills"))).toBe(true);
    expect(existsSync(join(paths.openscoutHome, "skills"))).toBe(false);

    // Dry-run still succeeds without touching the lock.
    const dry = await runHomeMigration({ home, platform, env, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(existsSync(paths.lockPath)).toBe(true);
  });

  test("aborts before taking lock if assertWritersStopped fails", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");
    mkdirSync(join(paths.legacyScoutDir, "skills"), { recursive: true });

    await expect(
      runHomeMigration({
        home,
        platform,
        env,
        assertWritersStopped: () => {
          throw new HomeMigrationError("WRITERS_RUNNING", "broker still running");
        },
      }),
    ).rejects.toThrow("broker still running");

    expect(existsSync(paths.stateDir)).toBe(false);
    expect(existsSync(paths.lockPath)).toBe(false);
    expect(existsSync(join(paths.legacyScoutDir, "skills"))).toBe(true);
  });

  test("resumes cleanly from an incomplete crash journal without deleting unconfirmed sources", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");
    mkdirSync(join(paths.openscoutHome, "skills"), { recursive: true });
    writeFileSync(join(paths.openscoutHome, "skills", "already-moved.md"), "moved-before-crash");
    mkdirSync(join(paths.legacyScoutDir, "artifacts"), { recursive: true });
    writeFileSync(join(paths.legacyScoutDir, "artifacts", "pending.txt"), "still-at-source");
    mkdirSync(paths.stateDir, { recursive: true });

    const partialJournal: HomeMigrationJournal = {
      version: 1,
      startedAt: "2026-11-28T01:00:00.000Z",
      updatedAt: "2026-11-28T01:00:01.000Z",
      completedAt: null,
      status: "in_progress",
      openscoutHome: paths.openscoutHome,
      stateDir: paths.stateDir,
      cacheDir: paths.cacheDir,
      entries: [
        {
          id: "operator-catalog:1",
          category: "operator-catalog",
          sourceRoot: paths.legacyScoutDir,
          source: join(paths.legacyScoutDir, "skills"),
          target: join(paths.openscoutHome, "skills"),
          status: "pending",
          updatedAt: "2026-11-28T01:00:00.000Z",
        },
        {
          id: "operator-catalog:2",
          category: "operator-catalog",
          sourceRoot: paths.legacyScoutDir,
          source: join(paths.legacyScoutDir, "artifacts"),
          target: join(paths.openscoutHome, "artifacts"),
          status: "pending",
          updatedAt: "2026-11-28T01:00:00.000Z",
        },
      ],
      retiredRoots: [],
    };
    writeFileSync(paths.journalPath, JSON.stringify(partialJournal, null, 2));

    const result = await runHomeMigration({ home, platform, env });

    expect(result.resumed).toBe(true);
    expect(result.movedCount).toBe(2);
    expect(result.journal?.status).toBe("completed");
    expect(readFileSync(join(paths.openscoutHome, "skills", "already-moved.md"), "utf8")).toBe("moved-before-crash");
    expect(readFileSync(join(paths.openscoutHome, "artifacts", "pending.txt"), "utf8")).toBe("still-at-source");
    expect(existsSync(join(paths.legacyScoutDir, "artifacts"))).toBe(false);
    expect(existsSync(join(paths.legacyScoutDir, HOME_MIGRATE_MOVED_FILENAME))).toBe(true);
  });

  test("refuses symlink sources without moving symlinks or any sibling files", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");
    const outsideTarget = join(home, "external-skills");
    mkdirSync(outsideTarget, { recursive: true });
    writeFileSync(join(outsideTarget, "a.md"), "external");
    mkdirSync(paths.legacyScoutDir, { recursive: true });
    symlinkSync(outsideTarget, join(paths.legacyScoutDir, "skills"));
    mkdirSync(join(paths.legacyScoutDir, "artifacts"), { recursive: true });
    writeFileSync(join(paths.legacyScoutDir, "artifacts", "keep.txt"), "untouched");

    const plan = planHomeMigration({ home, platform, env });
    expect(plan.refused).toHaveLength(1);
    expect(plan.refused[0]?.source).toBe(join(paths.legacyScoutDir, "skills"));

    // Dry-run reports the refusal without throwing.
    const dry = await runHomeMigration({ home, platform, env, dryRun: true });
    expect(dry.refusedCount).toBe(1);

    // Real run refuses with SYMLINK_SOURCE and touches nothing.
    let caught: unknown;
    try {
      await runHomeMigration({ home, platform, env });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HomeMigrationError);
    expect((caught as HomeMigrationError).code).toBe("SYMLINK_SOURCE");
    expect(lstatSync(join(paths.legacyScoutDir, "skills")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(paths.legacyScoutDir, "artifacts", "keep.txt"))).toBe(true);
    expect(existsSync(join(paths.openscoutHome, "artifacts"))).toBe(false);
  });

  test("inspectHomeLayoutStatus reports pending moves, legacy roots, lock, and journal state", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");
    mkdirSync(join(paths.legacyScoutDir, "skills"), { recursive: true });
    mkdirSync(paths.legacyDeskDir, { recursive: true });

    const before = inspectHomeLayoutStatus({ home, platform, env });
    expect(before.migrationPending).toBe(true);
    expect(before.pendingMoves).toBe(2);
    expect(before.legacy.scout.exists).toBe(true);
    expect(before.legacy.desk.exists).toBe(true);
    expect(before.journal.exists).toBe(false);

    await runHomeMigration({ home, platform, env });

    const after = inspectHomeLayoutStatus({ home, platform, env });
    expect(after.migrationPending).toBe(false);
    expect(after.pendingMoves).toBe(0);
    expect(after.legacy.scout.movedMarkerExists).toBe(true);
    expect(after.legacy.desk.exists).toBe(false);
    expect(after.deskDirExists).toBe(true);
    expect(after.journal.exists).toBe(true);
    expect(after.journal.status).toBe("completed");
    expect(after.journal.doneCount).toBe(2);
    expect(after.lock.held).toBe(false);
    expect(after.lock.path.endsWith(HOME_MIGRATE_LOCK_FILENAME)).toBe(true);
    expect(after.journal.path.endsWith(HOME_MIGRATE_JOURNAL_FILENAME)).toBe(true);
  });

  test("updates LaunchAgent plists, Antigravity hooks, and Claude settings atomically while leaving backups, symlinks, and unrelated hooks untouched", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");
    mkdirSync(join(paths.legacySupportDir, "runtime", "hooks"), { recursive: true });
    writeFileSync(join(paths.legacySupportDir, "runtime", "hooks", "openscout-antigravity-permission-hook.sh"), "#!/bin/sh\n");

    const launchAgentsDir = join(home, "Library", "LaunchAgents");
    mkdirSync(launchAgentsDir, { recursive: true });
    const plistPath = join(launchAgentsDir, "app.openscout.plist");
    const backupPlistPath = join(launchAgentsDir, "app.openscout.plist.backup");
    const plistBody = [
      "<plist><dict>",
      `  <key>StandardOutPath</key><string>${paths.legacySupportDir}/logs/broker/stdout.log</string>`,
      `  <key>StandardErrorPath</key><string>${paths.legacySupportDir}/logs/broker/stderr.log</string>`,
      `  <key>OPENSCOUT_SUPPORT_DIRECTORY</key><string>${paths.legacySupportDir}</string>`,
      `  <key>OPENSCOUT_CONTROL_HOME</key><string>${join(paths.openscoutHome, "control-plane")}</string>`,
      "</dict></plist>\n",
    ].join("\n");
    writeFileSync(plistPath, plistBody);
    chmodSync(plistPath, 0o644);
    writeFileSync(backupPlistPath, plistBody);

    const antigravityHooksPath = join(home, ".gemini", "config", "hooks.json");
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(
      antigravityHooksPath,
      `${JSON.stringify({
        openscout: {
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: `'${join(paths.legacySupportDir, "runtime", "hooks", "openscout-antigravity-permission-hook.sh")}'` }],
            },
          ],
          Stop: [{ type: "command", command: `'${join(paths.legacySupportDir, "runtime", "hooks", "openscout-antigravity-permission-hook.sh")}'` }],
        },
        custom: { Stop: [{ type: "command", command: "/usr/local/bin/other-hook" }] },
      }, null, 2)}\n`,
    );

    const claudeSettingsPath = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      claudeSettingsPath,
      `${JSON.stringify({
        hooks: {
          PermissionRequest: [
            { hooks: [{ type: "command", command: `'${join(paths.legacySupportDir, "runtime", "hooks", "openscout-claude-permission-request.sh")}'` }] },
            { hooks: [{ type: "command", command: "echo keep-other" }] },
          ],
        },
        statusLine: {
          type: "command",
          command: `'${join(paths.legacySupportDir, "runtime", "statusline", "claude-statusline.sh")}'`,
        },
        unrelated: `${paths.legacySupportDir}/user-note.txt`,
      }, null, 2)}\n`,
    );

    // Dry run previews all three host updates without touching disk.
    const dry = await runHomeMigration({ home, platform, env, dryRun: true });
    expect(dry.alreadyMigrated).toBe(false);
    expect(dry.plan.hostUpdates.map((u) => u.kind)).toEqual([
      "launch-agent",
      "antigravity-hooks",
      "claude-settings",
    ]);
    expect(readFileSync(plistPath, "utf8")).toContain(paths.legacySupportDir);
    expect(readFileSync(antigravityHooksPath, "utf8")).toContain(paths.legacySupportDir);

    // Live migration moves runtime/ AND updates all three host configs.
    const live = await runHomeMigration({ home, platform, env });
    expect(live.updatedHostFiles.map((u) => u.kind)).toEqual([
      "launch-agent",
      "antigravity-hooks",
      "claude-settings",
    ]);

    const updatedPlist = readFileSync(plistPath, "utf8");
    expect(updatedPlist).not.toContain(paths.legacySupportDir);
    expect(updatedPlist).not.toContain(join(paths.openscoutHome, "control-plane"));
    expect(updatedPlist).toContain(`${paths.stateDir}/logs/broker/stdout.log`);
    expect(updatedPlist).toContain(`<string>${paths.stateDir}</string>`);
    expect(updatedPlist).toContain(`<string>${join(paths.stateDir, "control-plane")}</string>`);
    expect(statSync(plistPath).mode & 0o777).toBe(0o644);
    // Backup plist file must not be touched.
    expect(readFileSync(backupPlistPath, "utf8")).toContain(paths.legacySupportDir);

    const updatedAg = JSON.parse(readFileSync(antigravityHooksPath, "utf8"));
    expect(updatedAg.openscout.PreToolUse[0].hooks[0].command).toBe(
      `'${join(paths.stateDir, "runtime", "hooks", "openscout-antigravity-permission-hook.sh")}'`,
    );
    expect(updatedAg.openscout.Stop[0].command).toBe(
      `'${join(paths.stateDir, "runtime", "hooks", "openscout-antigravity-permission-hook.sh")}'`,
    );
    expect(updatedAg.custom.Stop[0].command).toBe("/usr/local/bin/other-hook");

    const updatedClaude = JSON.parse(readFileSync(claudeSettingsPath, "utf8"));
    expect(updatedClaude.hooks.PermissionRequest[0].hooks[0].command).toBe(
      `'${join(paths.stateDir, "runtime", "hooks", "openscout-claude-permission-request.sh")}'`,
    );
    expect(updatedClaude.hooks.PermissionRequest[1].hooks[0].command).toBe("echo keep-other");
    expect(updatedClaude.statusLine.command).toBe(
      `'${join(paths.stateDir, "runtime", "statusline", "claude-statusline.sh")}'`,
    );
    // Non-hook/statusline strings in settings.json are left untouched.
    expect(updatedClaude.unrelated).toBe(`${paths.legacySupportDir}/user-note.txt`);

    // Second run is a complete no-op.
    const second = await runHomeMigration({ home, platform, env });
    expect(second.alreadyMigrated).toBe(true);
    expect(second.updatedHostFiles).toHaveLength(0);
  });

  test("a migrated Claude statusline stops invoking a cached CLI without replacing custom scripts", async () => {
    const { home, platform, env, paths } = createSandbox("linux");
    const options = { home, platform, env };
    const wrapper = join(paths.legacySupportDir, "runtime/statusline/claude-statusline.sh");
    const installed = join(home, ".bun/install/global/node_modules/@openscout/scout/bin/scout");
    const launcher = join(home, ".local/bin/scout");
    for (const path of [wrapper, installed, launcher]) mkdirSync(join(path, ".."), { recursive: true });
    const script = (bin: string) => `#!/bin/sh\nset -eu\nexec '${bin}' statusline claude --delegate "$@"\n`;
    const stale = script(join(home, ".cache/.bun/bin/scout"));
    writeFileSync(wrapper, stale, { mode: 0o755 });
    expect(planHomeMigration(options).hostUpdates).toHaveLength(0);
    writeFileSync(installed, "#!/bin/sh\n", { mode: 0o644 });
    symlinkSync(installed, launcher);
    expect(planHomeMigration(options).hostUpdates).toHaveLength(0);
    chmodSync(installed, 0o755);
    writeFileSync(wrapper, stale + "# customized\n");
    expect(planHomeMigration(options).hostUpdates).toHaveLength(0);
    writeFileSync(wrapper, stale);
    expect(planHomeMigration(options).hostUpdates.map(update => update.kind)).toEqual(["claude-statusline"]);
    await runHomeMigration(options);
    const moved = join(paths.stateDir, "runtime/statusline/claude-statusline.sh");
    expect(readFileSync(moved, "utf8")).toBe(script(launcher));
    expect(statSync(moved).mode & 0o111).toBe(0o111);
    expect(inspectHomeLayoutStatus(options).migrationPending).toBe(false);
  });

  test("Linux moves the HUD and repairs its receipt, launcher and user services exactly once", async () => {
    const { home, platform, env, paths } = createSandbox("linux");
    const desktop = join(paths.legacySupportDir, "linux-desktop");
    const bin = join(home, ".local/bin");
    const units = join(home, ".config/systemd/user");
    for (const dir of [desktop, bin, units]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(desktop, "desktop-install.json"), JSON.stringify({ tuiBin: join(desktop, "bin/scout-tui") }));
    writeFileSync(join(bin, "scout-hud-tui"), "receipt = common.data_home() / 'openscout/linux-desktop/desktop-install.json'", { mode: 0o755 });
    writeFileSync(join(bin, "scout-notifications"), `exec ${desktop}/scout-notifications.js`, { mode: 0o755 });
    for (const name of ["scout", "scout-notifications", "another"]) {
      writeFileSync(join(units, name + ".service"), `ExecStart=${desktop}/run`);
    }
    const opts = { home, platform, env };
    expect(inspectHomeLayoutStatus(opts).pendingHostUpdates).toBe(5);
    await runHomeMigration(opts);
    const moved = join(paths.stateDir, "linux-desktop");
    expect(JSON.parse(readFileSync(join(moved, "desktop-install.json"), "utf8")).tuiBin).toBe(join(moved, "bin/scout-tui"));
    for (const path of [join(bin, "scout-hud-tui"), join(bin, "scout-notifications"), join(units, "scout.service"), join(units, "scout-notifications.service")]) {
      expect(readFileSync(path, "utf8")).toContain(moved);
    }
    expect(statSync(join(bin, "scout-hud-tui")).mode & 0o111).toBe(0o111);
    expect(readFileSync(join(units, "another.service"), "utf8")).toContain(desktop);
    expect(inspectHomeLayoutStatus(opts).migrationPending).toBe(false);
  });

  test("updates Linux systemd user units and repairs stale host configs even after files were already migrated", async () => {
    const xdgConfig = mkdtempSync(join(tmpdir(), "openscout-xdg-config-"));
    sandboxes.push(xdgConfig);
    const { home, platform, env, paths } = createSandbox("linux", { XDG_CONFIG_HOME: xdgConfig });

    // Simulate an already-migrated state dir with a stale systemd unit left behind.
    mkdirSync(paths.stateDir, { recursive: true });
    const unitDir = join(xdgConfig, "systemd", "user");
    mkdirSync(unitDir, { recursive: true });
    const unitPath = join(unitDir, "openscout.service");
    writeFileSync(
      unitPath,
      [
        "[Service]",
        `Environment="OPENSCOUT_SUPPORT_DIRECTORY=${paths.legacySupportDir}"`,
        `Environment="OPENSCOUT_CONTROL_HOME=${join(paths.openscoutHome, "control-plane")}"`,
        "",
      ].join("\n"),
    );

    const statusBefore = inspectHomeLayoutStatus({ home, platform, env });
    expect(statusBefore.pendingMoves).toBe(0);
    expect(statusBefore.pendingHostUpdates).toBe(1);
    expect(statusBefore.migrationPending).toBe(true);

    const repaired = await runHomeMigration({ home, platform, env });
    expect(repaired.alreadyMigrated).toBe(false);
    expect(repaired.movedCount).toBe(0);
    expect(repaired.updatedHostFiles).toEqual([
      { kind: "systemd-unit", path: unitPath, replacements: 2 },
    ]);

    const updatedUnit = readFileSync(unitPath, "utf8");
    expect(updatedUnit).toContain(`OPENSCOUT_SUPPORT_DIRECTORY=${paths.stateDir}`);
    expect(updatedUnit).toContain(`OPENSCOUT_CONTROL_HOME=${join(paths.stateDir, "control-plane")}`);

    const statusAfter = inspectHomeLayoutStatus({ home, platform, env });
    expect(statusAfter.pendingHostUpdates).toBe(0);
    expect(statusAfter.migrationPending).toBe(false);
  });

  test("rebinds pairing host binding and upgrades legacy APFS dev:ino authority when moving pairing", async () => {
    const { home, platform, env, paths } = createSandbox("darwin");
    mkdirSync(paths.legacySupportDir, { recursive: true });
    const identity = loadOrCreateNodeIdentity(paths.legacySupportDir);
    const legacyPairing = join(paths.legacyScoutDir, "pairing");
    mkdirSync(legacyPairing, { recursive: true, mode: 0o700 });

    const peer = { publicKey: "a".repeat(64), pairedAt: "2026-01-01T00:00:00.000Z" };
    new PairingTrustOwner(legacyPairing).mutate(0, "grant", { type: "grant", peer });
    const initialBinding = new PairingTrustOwner(legacyPairing, {
      host: () => ({ identity, instanceId: "prod" }),
      requireHostBinding: true,
    }).bindToHost("legacy-bind", { quiescent: true });
    expect(initialBinding.authorityId).toMatch(/^[0-9]+:[0-9]+$/);

    const result = await runHomeMigration({ home, platform, env });
    expect(result.alreadyMigrated).toBe(false);

    const targetPairing = join(paths.stateDir, "pairing");
    const migratedBinding = JSON.parse(readFileSync(join(targetPairing, PAIRING_HOST_BINDING_FILE), "utf8"));
    expect(migratedBinding.path).toBe(realpathSync(targetPairing));
    expect(migratedBinding.authorityId).toMatch(/^host-store:[a-f0-9-]{36}$/);

    const verified = new PairingTrustOwner(targetPairing, {
      host: () => ({ identity, instanceId: "prod" }),
      requireHostBinding: true,
    }).read();
    expect(verified.peers).toEqual([peer]);
  });
});

import { required } from "../errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { dirname, join } from "node:path";

import { createScoutCommandContext } from "../context.ts";
import { runStorageCommand } from "./storage.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSizedFile(path: string, bytes: number, mtimeMs: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, 0x61));
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = required(tempDirs.pop(), "tempDirs.pop");
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("scout storage command", () => {
  test("reports state footprint status and supports dry-run + live prune", async () => {
    const root = makeTempDir("scout-cli-storage-");
    const stateDir = join(root, "state");
    const oldMtime = Date.now() - 48 * 60 * 60 * 1_000;
    const rotatedLog = join(stateDir, "logs", "web", "supervised-web.log.1.gz");
    writeSizedFile(rotatedLog, 2 * 1024 * 1024, oldMtime);

    const env: NodeJS.ProcessEnv = {
      HOME: root,
      OPENSCOUT_INSTANCE: "prod",
      OPENSCOUT_STATE_DIR: stateDir,
      OPENSCOUT_STORAGE_LOGS_MAX_MB: "1",
    };

    const statusLines: string[] = [];
    await runStorageCommand(
      createScoutCommandContext({ env, outputMode: "json", stdout: (line) => statusLines.push(line) }),
      ["status"],
    );
    const statusJson = JSON.parse(statusLines.join("\n"));
    expect(statusJson.state).toBe("over_budget");
    expect(statusJson.buckets.logs.overBudget).toBe(true);

    const dryLines: string[] = [];
    await runStorageCommand(
      createScoutCommandContext({ env, outputMode: "json", stdout: (line) => dryLines.push(line) }),
      ["prune", "--dry-run"],
    );
    const dryJson = JSON.parse(dryLines.join("\n"));
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.reclaimedBytes).toBe(2 * 1024 * 1024);
    expect(existsSync(rotatedLog)).toBe(true);

    const pruneLines: string[] = [];
    await runStorageCommand(
      createScoutCommandContext({ env, outputMode: "json", stdout: (line) => pruneLines.push(line) }),
      ["prune"],
    );
    const pruneJson = JSON.parse(pruneLines.join("\n"));
    expect(pruneJson.dryRun).toBe(false);
    expect(pruneJson.reclaimedBytes).toBe(2 * 1024 * 1024);
    expect(existsSync(rotatedLog)).toBe(false);
  });

  test("rejects --dry-run with status and unknown args", async () => {
    const root = makeTempDir("scout-cli-storage-err-");
    const env: NodeJS.ProcessEnv = { HOME: root, OPENSCOUT_STATE_DIR: join(root, "state") };
    await expect(
      runStorageCommand(createScoutCommandContext({ env, stdout: () => {} }), ["status", "--dry-run"]),
    ).rejects.toThrow(/only supported with/i);
    await expect(
      runStorageCommand(createScoutCommandContext({ env, stdout: () => {} }), ["bogus"]),
    ).rejects.toThrow(/Unknown argument/i);
  });

  test("supports compact --dry-run and gates live compact on stopped writers", async () => {
    const root = makeTempDir("scout-cli-storage-compact-");
    const stateDir = join(root, "state");
    const env: NodeJS.ProcessEnv = { HOME: root, OPENSCOUT_INSTANCE: "prod", OPENSCOUT_STATE_DIR: stateDir };

    const dryLines: string[] = [];
    await runStorageCommand(
      createScoutCommandContext({ env, outputMode: "json", stdout: (line) => dryLines.push(line) }),
      ["compact", "--dry-run"],
    );
    const dryJson = JSON.parse(dryLines.join("\n"));
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.exists).toBe(false);

    await expect(
      runStorageCommand(
        createScoutCommandContext({ env, outputMode: "json", stdout: () => {} }),
        ["compact"],
        { assertWritersStopped: () => { throw new Error("broker is still running"); } },
      ),
    ).rejects.toThrow(/broker is still running/i);
  });

  test("tables lists the largest tables of Spine and control-plane SQLite, read-only", async () => {
    const root = makeTempDir("scout-cli-storage-tables-");
    const env: NodeJS.ProcessEnv = { HOME: root, OPENSCOUT_INSTANCE: "prod", OPENSCOUT_STATE_DIR: join(root, "state") };
    const read = async (args: string[]) => {
      const lines: string[] = [];
      await runStorageCommand(createScoutCommandContext({ env, outputMode: "json", stdout: (line) => lines.push(line) }), args);
      return JSON.parse(lines.join("\n")) as { databases: Array<{ path: string; exists: boolean; tables: Array<{ table: string }> }> };
    };

    const missing = await read(["tables"]);
    expect(missing.databases.map((db) => [db.path.split("/").at(-1), db.exists])).toEqual([
      ["spine.sqlite", false],
      ["control-plane.sqlite", false],
    ]);

    const spinePath = missing.databases[0].path;
    mkdirSync(dirname(spinePath), { recursive: true });
    const db = new Database(spinePath);
    db.exec("CREATE TABLE log (seq INTEGER PRIMARY KEY, body TEXT)");
    db.query("INSERT INTO log (body) VALUES ('x')").run();
    db.close();
    const measured = await read(["tables", "--json"]);
    expect(measured.databases[0].exists).toBe(true);
    expect(measured.databases[0].tables.map((table) => table.table)).toContain("log");
    expect(measured.databases[0]).toMatchObject({ autoVacuum: "none", freelistBytes: 0, withinTarget: true });

    const plain: string[] = [];
    await runStorageCommand(createScoutCommandContext({ env, outputMode: "plain", stdout: (line) => plain.push(line) }), ["tables"]);
    const text = plain.join("\n");
    expect(text).toMatch(/spine\.sqlite: .*, within the 200\.0 MiB target/);
    expect(text).toContain("auto_vacuum none. Stop Scout, then run `scout storage compact`");
    await expect(read(["tables", "--dry-run"])).rejects.toThrow(/only supported with/i);
  });
});

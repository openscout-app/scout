import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
    const dir = tempDirs.pop()!;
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
      ...process.env,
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
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, OPENSCOUT_STATE_DIR: join(root, "state") };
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
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, OPENSCOUT_INSTANCE: "prod", OPENSCOUT_STATE_DIR: stateDir };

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
});

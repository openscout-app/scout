import { required } from "../errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ScoutCommandContext } from "../context.ts";
import { runTracesCommand } from "./traces.ts";

const tempDirs: string[] = [];
const prevSupport = process.env.OPENSCOUT_SUPPORT_DIRECTORY;

function createContext(): { context: ScoutCommandContext; stdout: () => string } {
  const chunks: string[] = [];
  const context = {
    cwd: process.cwd(),
    stdout: (line: string) => {
      chunks.push(line);
    },
    stderr: () => {},
  } as unknown as ScoutCommandContext;
  return { context, stdout: () => chunks.join("\n") };
}

afterEach(() => {
  if (prevSupport === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
  else process.env.OPENSCOUT_SUPPORT_DIRECTORY = prevSupport;
  while (tempDirs.length > 0) {
    rmSync(required(tempDirs.pop(), "tempDirs.pop()"), { recursive: true, force: true });
  }
});

describe("scout traces CLI", () => {
  test("status, dry-run rotate, local rotate + evict, and fetch round-trip", async () => {
    const supportDir = mkdtempSync(join(tmpdir(), "scout-cli-traces-"));
    tempDirs.push(supportDir);
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = supportDir;

    const sessionsDir = join(supportDir, "runtime", "codex-background-home", "sessions", "2026", "10");
    mkdirSync(sessionsDir, { recursive: true });
    const traceFile = join(sessionsDir, "rollout-2026-10-20T12-00-00-01a1678c-9269-7352-b199-301f7d7d4d62.jsonl");
    writeFileSync(
      traceFile,
      `${JSON.stringify({ type: "event_msg", timestamp: "2026-10-20T12:00:00Z", payload: { type: "user_message", message: "hello trace" } })}\n`,
      "utf8",
    );
    const oldTime = new Date(Date.now() - 30 * 86_400_000);
    utimesSync(traceFile, oldTime, oldTime);

    const statusRun = createContext();
    await runTracesCommand(statusRun.context, ["status", "--json"]);
    const statusJson = JSON.parse(statusRun.stdout());
    expect(statusJson.totalCandidates).toBe(1);

    const dryRun = createContext();
    await runTracesCommand(dryRun.context, ["rotate", "--dry-run", "--older-than", "14d", "--json"]);
    const dryJson = JSON.parse(dryRun.stdout());
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.archived).toBe(1);
    expect(dryJson.evicted).toBe(0);

    const realRun = createContext();
    await runTracesCommand(realRun.context, ["rotate", "--older-than", "14d", "--evict", "--json"]);
    const realJson = JSON.parse(realRun.stdout());
    expect(realJson.archived).toBe(1);
    expect(realJson.evicted).toBe(1);

    const restoredPath = join(supportDir, "restored.jsonl");
    const fetchRun = createContext();
    await runTracesCommand(fetchRun.context, ["fetch", "01a1678c", "--out", restoredPath]);
    expect(readFileSync(restoredPath, "utf8")).toContain("hello trace");
  });
});

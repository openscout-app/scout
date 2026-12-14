import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHarnessAdapterRegistry,
  formatReplayScorecard,
  parseReplayCliArgs,
  replaySessionDirectory,
  runReplayCli,
} from "./index.js";

describe("adapter doctor & read-only session replay CLI", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sweeps nested session directories read-only, verifies rawRefs, and builds a drift scorecard", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "openscout-replay-"));
    tempDirs.push(workDir);

    const nestedA = join(workDir, "project-alpha");
    const nestedB = join(workDir, "2026", "12", "13");
    mkdirSync(nestedA, { recursive: true });
    mkdirSync(nestedB, { recursive: true });

    const fileA = join(nestedA, "session-a.jsonl");
    const fileB = join(nestedB, "session-b.jsonl");
    const ignored = join(nestedA, "notes.txt");

    writeFileSync(
      fileA,
      [
        JSON.stringify({ type: "user", timestamp: "2026-12-13T10:00:00Z", content: "Inspect tests" }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-13T10:00:02Z",
          message: { model: "synth-model-1", content: [{ type: "text", text: "Running suite now." }], usage: { input_tokens: 40, output_tokens: 15 } },
        }),
        "{malformed-json-line",
        JSON.stringify({ type: "telemetry_pulse", timestamp: "2026-12-13T10:00:05Z", text: "heartbeat" }),
      ].join("\n") + "\n",
      "utf8",
    );

    writeFileSync(
      fileB,
      [
        JSON.stringify({ type: "event_msg", timestamp: 1734134410000, payload: { type: "tool_use", text: "rg pattern" } }),
        JSON.stringify({ type: "event_msg", timestamp: 1734134411000, payload: { type: "mystery_delta", text: "unseen native kind" } }),
        JSON.stringify({ type: "telemetry_pulse", timestamp: 1734134412000, text: "heartbeat 2" }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(ignored, "should be ignored by jsonl observer", "utf8");

    const mtimeBeforeA = statSync(fileA).mtimeMs;
    const mtimeBeforeB = statSync(fileB).mtimeMs;

    const registry = createHarnessAdapterRegistry({ harnessesDir: join(workDir, "harnesses") });
    const adapter = registry.require("generic-jsonl");

    const scorecard = await replaySessionDirectory({
      dir: workDir,
      adapter,
      verifyRefs: "all",
    });

    // Strictly read-only: source files must remain untouched.
    expect(statSync(fileA).mtimeMs).toBe(mtimeBeforeA);
    expect(statSync(fileB).mtimeMs).toBe(mtimeBeforeB);

    expect(scorecard.filesDiscovered).toBe(2);
    expect(scorecard.filesParsed).toBe(2);
    expect(scorecard.fileErrors).toBe(0);
    expect(scorecard.totalEvents).toBe(6);
    expect(scorecard.parseErrorCount).toBe(1);
    expect(scorecard.rawRefs).toMatchObject({
      mode: "all",
      checked: 6,
      passed: 6,
      stale: 0,
      notFound: 0,
      failed: 0,
    });
    expect(scorecard.drift.unknownEvents).toBe(3);
    expect(scorecard.drift.unknownByNativeType).toEqual({
      telemetry_pulse: 2,
      "event_msg:mystery_delta": 1,
    });
    expect(scorecard.fileLatency.count).toBe(2);
    expect(scorecard.rawRefLatency.count).toBe(6);

    const formatted = formatReplayScorecard(scorecard);
    expect(formatted).toContain("Replay & Drift Scorecard (generic-jsonl)");
    expect(formatted).toContain("telemetry_pulse: 2");
    expect(formatted).toContain("event_msg:mystery_delta: 1");
    expect(formatted).toContain("Parse errors: 1");
    expect(formatted).toContain("p50=");
    expect(formatted).toContain("p99=");
  });

  test("CLI argument parser and runReplayCli handle --dir, --doctor, and --json", async () => {
    const parsed = parseReplayCliArgs([
      "--dir",
      "/example/sessions",
      "--adapter",
      "custom-id",
      "--max-files",
      "25",
      "--verify-refs",
      "sample",
      "--json",
    ]);
    expect(parsed).toEqual({
      dir: "/example/sessions",
      adapter: "custom-id",
      maxFiles: 25,
      verifyRefs: "sample",
      doctor: false,
      json: true,
      help: false,
    });

    const workDir = mkdtempSync(join(tmpdir(), "openscout-replay-cli-"));
    tempDirs.push(workDir);
    const sessionsDir = join(workDir, "logs");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, "s1.jsonl"),
      `${JSON.stringify({ type: "user", ts: 1734134400000, text: "ping" })}\n`,
      "utf8",
    );

    const jsonRun = await runReplayCli([
      "--dir",
      sessionsDir,
      "--config-dir",
      join(workDir, "harnesses"),
      "--json",
    ]);
    expect(jsonRun.exitCode).toBe(0);
    const payload = JSON.parse(jsonRun.output);
    expect(payload.totalEvents).toBe(1);
    expect(payload.rawRefs.passed).toBe(1);

    const doctorRun = await runReplayCli([
      "--doctor",
      "--config-dir",
      join(workDir, "harnesses"),
    ]);
    expect(doctorRun.exitCode).toBe(0);
    expect(doctorRun.output).toContain("Harness Adapter Doctor");
    expect(doctorRun.output).toContain("generic-jsonl");

    // Nonexistent --dir must fail loudly with non-zero exit code (not empty 0-file success)
    const missingDir = join(workDir, "does-not-exist");
    const missingRun = await runReplayCli([
      "--dir",
      missingDir,
      "--config-dir",
      join(workDir, "harnesses"),
    ]);
    expect(missingRun.exitCode).toBe(1);
    expect(missingRun.output).toContain("does not exist");
  });
});

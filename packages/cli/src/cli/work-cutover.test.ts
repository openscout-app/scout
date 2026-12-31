import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CollaborationEvent, CollaborationRecord, WorkItemRecord } from "@openscout/protocol";
import { openRuntimeSqliteDatabase, readWorkMigrationState } from "@openscout/runtime/storage";
import { openSpineKernel } from "@openscout/runtime/spine";
import { SQLiteControlPlaneStore } from "../../../runtime/src/sqlite-store.ts";
import { applyWorkMigrationPreflight } from "../../../runtime/src/spine/work-commit.ts";

import { createScoutCommandContext } from "./context.ts";
import { required, ScoutCliError } from "./errors.ts";
import { shouldEnsureBrokerUptodateForCommand } from "./uptodate.ts";
import { parseWorkCommandArgs } from "./commands/work.ts";
import {
  executeWorkCutover,
  parseWorkCutoverArgs,
  readWorkCutoverStatus,
  renderWorkCutoverResult,
  runWorkCutoverCommand,
  WORK_CUTOVER_HELP,
  type WorkCutoverResult,
} from "./work-cutover.ts";

const SPINE_NODE = "node_live_spine";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Fixture = { dir: string; auxPath: string; spinePath: string };

function work(id: string, overrides: Partial<WorkItemRecord> = {}): WorkItemRecord {
  return {
    id,
    kind: "work_item",
    title: `Work ${id}`,
    createdById: "operator",
    state: "open",
    acceptanceState: "none",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function event(id: string, recordId: string, at: number): CollaborationEvent {
  return { id, recordId, recordKind: "work_item", kind: "progressed", actorId: "operator", at, summary: `progressed ${id}` };
}

function makeFixture(options: { records?: CollaborationRecord[]; events?: CollaborationEvent[]; preflight?: boolean } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "scout-cli-work-cutover-"));
  dirs.push(dir);
  const fixture = { dir, auxPath: join(dir, "control-plane.sqlite"), spinePath: join(dir, "spine.sqlite") };
  const store = new SQLiteControlPlaneStore(fixture.auxPath, { auxOnly: true });
  try {
    for (const record of options.records ?? [work("w_a"), work("w_b", { parentId: "w_a" })]) store.recordCollaborationRecord(record);
    for (const item of options.events ?? [event("e_1", "w_a", 2_000), event("e_2", "w_b", 3_000)]) store.recordCollaborationEvent(item);
  } finally {
    store.close();
  }
  const kernel = openSpineKernel({ dbPath: fixture.spinePath, nodeId: SPINE_NODE, readerPoolSize: 1 });
  try {
    if (options.preflight) applyWorkMigrationPreflight(kernel.writer.db);
  } finally {
    kernel.close();
  }
  return fixture;
}

function withDb(path: string, sql: string): void {
  const db = openRuntimeSqliteDatabase(path);
  try {
    db.query(sql).run();
  } finally {
    db.close?.();
  }
}

/** Hashes of each store file (main and WAL) and the folder listing, to prove nothing was written. */
function fingerprint(fixture: Fixture): Record<string, string> {
  const out: Record<string, string> = { files: readdirSync(fixture.dir).sort().join(",") };
  for (const base of [fixture.auxPath, fixture.spinePath]) {
    for (const path of [base, `${base}-wal`]) {
      if (existsSync(path)) out[path] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  }
  return out;
}

function makeContext(fixture: Fixture, outputMode: "plain" | "json" = "plain") {
  const lines: string[] = [];
  const context = createScoutCommandContext({
    cwd: fixture.dir,
    // Defaults resolve under the fixture, never the operator's control home.
    env: { HOME: fixture.dir, OPENSCOUT_CONTROL_HOME: fixture.dir },
    stdout: (line) => lines.push(line),
    stderr: (line) => lines.push(line),
    outputMode,
  });
  return { context, lines };
}

async function run(fixture: Fixture, args: string[]): Promise<WorkCutoverResult> {
  const parsed = parseWorkCutoverArgs(args);
  if (!parsed) throw new Error("expected a cutover mode");
  return executeWorkCutover(makeContext(fixture).context, parsed);
}

/** Runs the command entry point and returns the JSON it printed and the exit code it set. */
async function runJson(fixture: Fixture, args: string[]): Promise<{ value: WorkCutoverResult; exitCode: number }> {
  const { context, lines } = makeContext(fixture, "json");
  const previous = process.exitCode;
  process.exitCode = 0;
  try {
    await runWorkCutoverCommand(context, [...args, "--json"]);
    return { value: JSON.parse(lines.join("\n")) as WorkCutoverResult, exitCode: Number(process.exitCode ?? 0) };
  } finally {
    process.exitCode = previous;
  }
}

function blockWithMalformedRecord(fixture: Fixture): void {
  withDb(fixture.auxPath, "UPDATE collaboration_records SET detail_json = '{not json' WHERE id = 'w_b'");
}

describe("scout work cutover argument parsing", () => {
  test("defaults to status and reads value flags in both spellings", () => {
    expect(parseWorkCutoverArgs([])).toEqual({ mode: "status", confirm: false });
    expect(parseWorkCutoverArgs(["--dry-run", "--spine", "a.sqlite", "--aux=b.sqlite", "--node-id", "n1", "--limit=5", "--batch-size", "10", "--json"]))
      .toEqual({ mode: "dry_run", confirm: false, spinePath: "a.sqlite", auxPath: "b.sqlite", nodeId: "n1", limit: 5, batchSize: 10 });
    expect(parseWorkCutoverArgs(["--apply", "--confirm"])).toEqual({ mode: "apply", confirm: true });
    expect(parseWorkCutoverArgs(["--rollback", "--confirm", "--spine", "s.sqlite"])).toEqual({ mode: "rollback", confirm: true, spinePath: "s.sqlite" });
    expect(parseWorkCutoverArgs(["--rollback", "--aux", "a.sqlite"])).toEqual({ mode: "rollback", confirm: false, auxPath: "a.sqlite" });
    expect(parseWorkCutoverArgs(["--apply", "--confirm", "--acknowledge-reverse-watermark", "0"]))
      .toEqual({ mode: "apply", confirm: true, acknowledgeReverseWatermark: 0 });
    expect(parseWorkCutoverArgs(["--help"])).toBeNull();
  });

  test("rejects conflicting modes, stray --confirm, misplaced flags and bad values", () => {
    for (const args of [
      ["--status", "--dry-run"],
      ["--apply", "--rollback"],
      ["--dry-run", "--confirm"],
      ["--confirm"],
      ["--status", "--aux", "x"],
      ["--rollback", "--limit", "1"],
      ["--dry-run", "--limit", "0"],
      ["--dry-run", "--batch-size", "1.5"],
      ["--dry-run", "--spine"],
      ["--dry-run", "--spine", "--json"],
      ["--dry-run", "extra"],
      ["--dry-run", "--acknowledge-reverse-watermark", "3"],
      ["--rollback", "--acknowledge-reverse-watermark", "3"],
      ["--apply", "--acknowledge-reverse-watermark", "-1"],
      ["--apply", "--acknowledge-reverse-watermark", "x"],
    ]) {
      expect(() => parseWorkCutoverArgs(args)).toThrow(ScoutCliError);
    }
  });

  test("scout work routes cutover, including its help, and skips the broker restart check", () => {
    expect(parseWorkCommandArgs(["cutover", "--dry-run"])).toEqual({ action: "work_cutover", args: ["--dry-run"] });
    expect(parseWorkCommandArgs(["cutover", "--help"])).toEqual({ action: "work_cutover", args: ["--help"] });
    expect(WORK_CUTOVER_HELP).toContain("--acknowledge-reverse-watermark");
    expect(WORK_CUTOVER_HELP).not.toContain("writer_unavailable");
    expect(shouldEnsureBrokerUptodateForCommand("work", ["cutover", "--status"])).toBe(false);
  });
});

describe("scout work cutover --status", () => {
  test("reports a pre-v3 Spine without throwing", async () => {
    const fixture = makeFixture();
    const result = await run(fixture, ["--status"]);
    expect(result.exitCode).toBe(0);
    expect(result.status).toMatchObject({ exists: true, initialized: true, nodeId: SPINE_NODE, migration: null });
    expect(result.status.note).toContain("preflight has not run");
    expect(result.paths).toEqual({ spine: fixture.spinePath, aux: null });
    expect(renderWorkCutoverResult(result)).toContain("phase              not started");
  });

  test("reads phase and both watermarks after the preflight, in plain text and JSON", async () => {
    const fixture = makeFixture({ preflight: true });
    withDb(fixture.spinePath, "UPDATE work_migration SET phase = 'shadow', source_watermark = 7, reverse_watermark = 3 WHERE singleton = 1");
    const before = fingerprint(fixture);

    const plain = renderWorkCutoverResult(await run(fixture, []));
    expect(plain).toContain("phase              shadow");
    expect(plain).toContain("source watermark   7");
    expect(plain).toContain("reverse watermark  3");

    const { value, exitCode } = await runJson(fixture, ["--status"]);
    expect(exitCode).toBe(0);
    expect(value.status.migration).toEqual({ phase: "shadow", sourceWatermark: 7, reverseWatermark: 3 });
    expect(value).toMatchObject({ action: "status", verdict: null, changed: false, refusal: null, rehearsal: null });
    expect(fingerprint(fixture)).toEqual(before);
  });

  test("a missing Spine file reads as absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-cli-work-cutover-"));
    dirs.push(dir);
    expect(readWorkCutoverStatus(join(dir, "spine.sqlite"))).toMatchObject({ exists: false, initialized: false, migration: null });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("scout work cutover --dry-run", () => {
  test("a clean pair is READY and neither store changes", async () => {
    const fixture = makeFixture();
    const before = fingerprint(fixture);
    const result = await run(fixture, ["--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(result.verdict).toBe("READY");
    expect(result.paths).toEqual({ spine: fixture.spinePath, aux: fixture.auxPath });
    expect(result.rehearsal?.nodeId).toBe(SPINE_NODE);
    expect(result.rehearsal?.report.staged).toMatchObject({ workItems: 2, events: 2 });
    const plain = renderWorkCutoverResult(result);
    expect(plain).toContain("Work cutover rehearsal: READY");
    expect(plain).toContain("work items         2 staged of 2 read");
    expect(plain).toContain("Read-only: neither store was written.");
    expect(plain).not.toContain("Blockers:");
    expect(fingerprint(fixture)).toEqual(before);
  });

  test("blockers make it BLOCKED with exit 1, in plain text and JSON", async () => {
    const fixture = makeFixture();
    blockWithMalformedRecord(fixture);
    const before = fingerprint(fixture);

    const result = await run(fixture, ["--dry-run", "--spine", fixture.spinePath, "--aux", fixture.auxPath]);
    expect(result.verdict).toBe("BLOCKED");
    expect(result.exitCode).toBe(1);
    const plain = renderWorkCutoverResult(result);
    expect(plain).toContain("Work cutover rehearsal: BLOCKED");
    expect(plain).toContain("Blockers:");
    expect(plain).toContain("malformed JSON");

    const { value, exitCode } = await runJson(fixture, ["--dry-run"]);
    expect(exitCode).toBe(1);
    expect(value.verdict).toBe("BLOCKED");
    expect(value.rehearsal?.report.ready).toBe(false);
    expect(value.rehearsal?.report.blockers.some((line) => line.includes("malformed JSON"))).toBe(true);
    expect(fingerprint(fixture)).toEqual(before);
  });

  test("a limited run is BLOCKED and says so", async () => {
    const fixture = makeFixture();
    const result = await run(fixture, ["--dry-run", "--limit", "1"]);
    expect(result.verdict).toBe("BLOCKED");
    expect(renderWorkCutoverResult(result)).toContain("1 staged of 1 read (limit 1)");
  });

  test("an uninitialized Spine needs --node-id", async () => {
    const fixture = makeFixture();
    const emptySpine = join(fixture.dir, "empty.sqlite");
    withDb(emptySpine, "CREATE TABLE placeholder (id INTEGER)");
    await expect(run(fixture, ["--dry-run", "--spine", emptySpine])).rejects.toThrow("pass --node-id");
  });
});

describe("scout work cutover --apply and --rollback", () => {
  test("--apply without --confirm prints the preview, exits 1 and changes nothing", async () => {
    const fixture = makeFixture();
    const before = fingerprint(fixture);
    const { value, exitCode } = await runJson(fixture, ["--apply"]);
    expect(exitCode).toBe(1);
    expect(value).toMatchObject({ action: "apply", verdict: "READY", confirmed: false, changed: false, refusal: { code: "confirm_required" } });
    expect(value.rehearsal?.report.ready).toBe(true);
    const plain = renderWorkCutoverResult(await run(fixture, ["--apply"]));
    expect(plain).toContain("Work cutover apply (preview): rehearsal READY");
    expect(plain).toContain("Pass --confirm to apply");
    expect(fingerprint(fixture)).toEqual(before);
  });

  test("--apply --confirm refuses while the rehearsal is BLOCKED", async () => {
    const fixture = makeFixture();
    blockWithMalformedRecord(fixture);
    const before = fingerprint(fixture);
    const result = await run(fixture, ["--apply", "--confirm"]);
    expect(result).toMatchObject({ verdict: "BLOCKED", confirmed: true, changed: false, exitCode: 1, refusal: { code: "rehearsal_blocked" } });
    expect(fingerprint(fixture)).toEqual(before);
  });

  test("--apply --confirm cuts over, a second apply is a no-op, and --rollback --confirm hands work back", async () => {
    const fixture = makeFixture();
    const { value, exitCode } = await runJson(fixture, ["--apply", "--confirm"]);
    expect(exitCode).toBe(0);
    expect(value).toMatchObject({
      action: "apply",
      verdict: "READY",
      confirmed: true,
      changed: true,
      refusal: null,
      apply: { outcome: "applied", commit: { legacyMappings: { work: 2, events: 2 } }, verification: { ok: true } },
    });
    expect(value.status.migration).toEqual({ phase: "spine_authoritative", sourceWatermark: 3_000, reverseWatermark: 0 });
    expect(value.rehearsal?.report.ready).toBe(true);

    const plain = renderWorkCutoverResult(await run(fixture, ["--status"]));
    expect(plain).toContain("phase              spine_authoritative");

    const again = await run(fixture, ["--apply", "--confirm"]);
    expect(again).toMatchObject({ changed: false, exitCode: 0, refusal: null, apply: { outcome: "already_applied" } });
    expect(renderWorkCutoverResult(again)).toContain("already authoritative");

    const rolled = await run(fixture, ["--rollback", "--confirm"]);
    expect(rolled).toMatchObject({ changed: true, exitCode: 0, refusal: null, rollback: { outcome: "rolled_back" } });
    const reverse = required(rolled.status.migration, "rolled.status.migration").reverseWatermark;
    expect(rolled.status.migration).toEqual({ phase: "rolled_back", sourceWatermark: 3_000, reverseWatermark: reverse });
    expect(reverse).toBeGreaterThan(0);
    const rolledText = renderWorkCutoverResult(rolled);
    expect(rolledText).toContain("Rolled back:");
    expect(rolledText).toContain(`reverse watermark  ${reverse}`);
    expect(rolledText).not.toContain("Read-only");

    expect(await run(fixture, ["--rollback", "--confirm"])).toMatchObject({ changed: false, exitCode: 0, rollback: { outcome: "already_rolled_back" } });

    // Re-entering authority needs the stored reverse watermark.
    expect(await run(fixture, ["--apply", "--confirm"])).toMatchObject({ changed: false, exitCode: 1, refusal: { code: "reverse_watermark_unacknowledged" } });
    const reapplied = await run(fixture, ["--apply", "--confirm", "--acknowledge-reverse-watermark", String(reverse)]);
    expect(reapplied).toMatchObject({ changed: true, exitCode: 0, apply: { outcome: "applied" } });
    const spine = openRuntimeSqliteDatabase(fixture.spinePath, { readonly: true });
    try {
      expect(readWorkMigrationState(spine)).toEqual({ phase: "spine_authoritative", sourceWatermark: 3_000, reverseWatermark: reverse });
    } finally {
      spine.close?.();
    }
  });

  test("--rollback is guarded and refuses outside spine_authoritative", async () => {
    const fixture = makeFixture({ preflight: true });
    expect(await run(fixture, ["--rollback"])).toMatchObject({ exitCode: 1, refusal: { code: "confirm_required" }, rehearsal: null });
    expect(await run(fixture, ["--rollback", "--confirm"])).toMatchObject({ exitCode: 1, refusal: { code: "nothing_to_roll_back" } });

    withDb(fixture.spinePath, "UPDATE work_migration SET phase = 'shadow' WHERE singleton = 1");
    const before = fingerprint(fixture);
    const result = await run(fixture, ["--rollback", "--confirm"]);
    expect(result).toMatchObject({ exitCode: 1, changed: false, refusal: { code: "nothing_to_roll_back" } });
    expect(renderWorkCutoverResult(result)).toContain("Work cutover rollback");
    expect(fingerprint(fixture)).toEqual(before);
  });
});

/**
 * `scout work cutover`: the operator surface for moving `work_item` authority
 * from the broker store (`control-plane.sqlite`, the "aux" store) to the Spine
 * (`spine.sqlite`).
 *
 * `--status` and `--dry-run` only read. They open both files read-only and
 * never call the broker. `--apply` and `--rollback` are guarded: without
 * `--confirm` they print the preview and exit non-zero, and `--apply` refuses
 * while the rehearsal reports blockers. The runtime does not ship a cutover
 * writer yet, so a confirmed `--apply` or `--rollback` still refuses after its
 * checks and writes nothing.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { resolveOpenScoutSupportPaths } from "@openscout/runtime/config";
import { openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "@openscout/runtime/storage";
// The rehearsal is not exported from `@openscout/runtime/spine` yet. The CLI
// bundles runtime source, so a source import resolves in both bun and the build.
import type { CutoverRehearsalReport } from "../../../../runtime/src/spine/work-cutover-rehearsal.ts";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export const WORK_CUTOVER_HELP = [
  "Usage:",
  "  scout work cutover [--status] [--spine <path>] [--json]",
  "  scout work cutover --dry-run [--spine <path>] [--aux <path>] [--node-id <id>] [--limit <n>] [--batch-size <n>] [--json]",
  "  scout work cutover --apply [--confirm] [paths and rehearsal options] [--json]",
  "  scout work cutover --rollback [--confirm] [--spine <path>] [--json]",
  "",
  "Move work_item authority from control-plane.sqlite to spine.sqlite.",
  "",
  "Modes:",
  "  --status      Read work_migration (phase and watermarks) from the Spine. The default.",
  "  --dry-run     Stage every work item into a throwaway in-memory Spine and report parity,",
  "                quarantines and blockers. Both live files are opened read-only.",
  "  --apply       Without --confirm, print the dry-run preview and exit 1. Refuses while the",
  "                rehearsal is BLOCKED.",
  "  --rollback    Without --confirm, print the current state and exit 1.",
  "",
  "Options:",
  "  --confirm          Required by --apply and --rollback before anything may change.",
  "  --spine <path>     Spine store (default: <control home>/spine.sqlite)",
  "  --aux <path>       Broker store (default: <control home>/control-plane.sqlite)",
  "  --node-id <id>     Node the staged Spine claims authority as (default: the Spine's node id)",
  "  --limit <n>        Rehearse only the first n work items. A limited run is always BLOCKED.",
  "  --batch-size <n>   Keyset page size for the rehearsal",
  "  --json             Structured output",
  "",
  "Exit status: 0 when the status was read or the rehearsal is READY; 1 when the rehearsal is",
  "BLOCKED, or when --apply or --rollback did not change anything.",
  "",
  "The runtime does not include a cutover writer yet. A confirmed --apply or --rollback runs",
  "its checks, then refuses with code writer_unavailable and writes nothing.",
].join("\n");

export type WorkCutoverMode = "status" | "dry_run" | "apply" | "rollback";

export type ParsedWorkCutoverArgs = {
  mode: WorkCutoverMode;
  confirm: boolean;
  spinePath?: string;
  auxPath?: string;
  nodeId?: string;
  limit?: number;
  batchSize?: number;
};

const MODE_FLAGS: Record<string, WorkCutoverMode> = {
  "--status": "status",
  "--dry-run": "dry_run",
  "--apply": "apply",
  "--rollback": "rollback",
};

const VALUE_FLAGS = ["--spine", "--aux", "--node-id", "--limit", "--batch-size"] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

function positiveInteger(flag: string, raw: string): number {
  const value = Number(raw);
  if (!raw.trim() || !Number.isSafeInteger(value) || value < 1) {
    throw new ScoutCliError(`${flag} needs a positive integer, got "${raw}".\n\n${WORK_CUTOVER_HELP}`);
  }
  return value;
}

/** Returns null for help. Throws `ScoutCliError` for bad input. */
export function parseWorkCutoverArgs(args: string[]): ParsedWorkCutoverArgs | null {
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") return null;
  const modes = new Set<WorkCutoverMode>();
  const values: Partial<Record<ValueFlag, string>> = {};
  let confirm = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") continue;
    if (arg === "--confirm") { confirm = true; continue; }
    if (MODE_FLAGS[arg]) { modes.add(MODE_FLAGS[arg]); continue; }
    const flag = VALUE_FLAGS.find((name) => arg === name || arg.startsWith(`${name}=`));
    if (flag) {
      const inline = arg.startsWith(`${flag}=`) ? arg.slice(flag.length + 1) : undefined;
      const value = inline ?? args[i + 1];
      if (inline === undefined) i += 1;
      if (value === undefined || (inline === undefined && value.startsWith("--")) || !value.trim()) {
        throw new ScoutCliError(`${flag} needs a value.\n\n${WORK_CUTOVER_HELP}`);
      }
      values[flag] = value;
      continue;
    }
    throw new ScoutCliError(`Unknown argument for scout work cutover: ${arg}\n\n${WORK_CUTOVER_HELP}`);
  }
  if (modes.size > 1) {
    throw new ScoutCliError(`Pick one of --status, --dry-run, --apply or --rollback.\n\n${WORK_CUTOVER_HELP}`);
  }
  const mode = [...modes][0] ?? "status";
  if (confirm && mode !== "apply" && mode !== "rollback") {
    throw new ScoutCliError(`--confirm only applies to --apply or --rollback.\n\n${WORK_CUTOVER_HELP}`);
  }
  const rehearses = mode === "dry_run" || mode === "apply";
  for (const flag of ["--aux", "--node-id", "--limit", "--batch-size"] as const) {
    if (values[flag] !== undefined && !rehearses) {
      throw new ScoutCliError(`${flag} only applies to --dry-run or --apply.\n\n${WORK_CUTOVER_HELP}`);
    }
  }
  return {
    mode,
    confirm,
    ...(values["--spine"] ? { spinePath: values["--spine"] } : {}),
    ...(values["--aux"] ? { auxPath: values["--aux"] } : {}),
    ...(values["--node-id"] ? { nodeId: values["--node-id"].trim() } : {}),
    ...(values["--limit"] ? { limit: positiveInteger("--limit", values["--limit"]) } : {}),
    ...(values["--batch-size"] ? { batchSize: positiveInteger("--batch-size", values["--batch-size"]) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export type WorkCutoverMigrationState = {
  phase: string;
  sourceWatermark: number;
  reverseWatermark: number;
};

export type WorkCutoverStatus = {
  spinePath: string;
  exists: boolean;
  /** False when the file has no `store_meta` row. */
  initialized: boolean;
  schemaVersion: number | null;
  nodeId: string | null;
  /** Null before the v3 work migration preflight created `work_migration`. */
  migration: WorkCutoverMigrationState | null;
  note: string | null;
};

/** Reads `work_migration` without writing. Pre-v3 or missing stores report nulls, not errors. */
export function readWorkCutoverStatus(spinePath: string): WorkCutoverStatus {
  const base: WorkCutoverStatus = {
    spinePath,
    exists: existsSync(spinePath),
    initialized: false,
    schemaVersion: null,
    nodeId: null,
    migration: null,
    note: null,
  };
  if (!base.exists) return { ...base, note: "The Spine store does not exist." };
  let db: ControlPlaneSqliteDatabase | undefined;
  try {
    db = openRuntimeSqliteDatabase(spinePath, { readonly: true });
    db.exec("PRAGMA query_only = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    const tables = new Set(
      db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    );
    const meta = tables.has("store_meta")
      ? db.query<{ node_id: string; schema_version: number }>(
        "SELECT node_id, schema_version FROM store_meta WHERE singleton = 1",
      ).get() ?? null
      : null;
    const row = tables.has("work_migration")
      ? db.query<{ phase: string; source_watermark: number; reverse_watermark: number }>(
        "SELECT phase, source_watermark, reverse_watermark FROM work_migration WHERE singleton = 1",
      ).get() ?? null
      : null;
    const migration = row
      ? { phase: row.phase, sourceWatermark: row.source_watermark, reverseWatermark: row.reverse_watermark }
      : null;
    let note: string | null = null;
    if (!meta) note = "The Spine store is not initialized (no store_meta row).";
    else if (!tables.has("work_migration")) note = "No work_migration table: the v3 work migration preflight has not run on this store.";
    else if (!row) note = "The work_migration table has no row.";
    return {
      ...base,
      initialized: Boolean(meta),
      schemaVersion: meta?.schema_version ?? null,
      nodeId: meta?.node_id ?? null,
      migration,
      note,
    };
  } catch (error) {
    throw new ScoutCliError(`Cannot read the Spine store ${spinePath}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    db?.close?.();
  }
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type WorkCutoverRefusalCode = "confirm_required" | "rehearsal_blocked" | "writer_unavailable" | "nothing_to_roll_back";

export type WorkCutoverResult = {
  action: WorkCutoverMode;
  /** "READY" or "BLOCKED" when a rehearsal ran; null otherwise. */
  verdict: "READY" | "BLOCKED" | null;
  confirmed: boolean;
  /** Always false: this CLI never writes either store. */
  changed: false;
  paths: { spine: string; aux: string | null };
  status: WorkCutoverStatus;
  rehearsal: { durationMs: number; nodeId: string; report: CutoverRehearsalReport } | null;
  refusal: { code: WorkCutoverRefusalCode; message: string } | null;
  exitCode: number;
};

function resolveControlHome(env: NodeJS.ProcessEnv): string {
  return env.OPENSCOUT_CONTROL_HOME?.trim() || resolveOpenScoutSupportPaths().controlHome;
}

async function rehearse(
  parsed: ParsedWorkCutoverArgs,
  paths: { spine: string; aux: string },
  status: WorkCutoverStatus,
): Promise<NonNullable<WorkCutoverResult["rehearsal"]>> {
  const { rehearseWorkCutover, CutoverRehearsalError } = await import("../../../../runtime/src/spine/work-cutover-rehearsal.ts");
  const nodeId = parsed.nodeId || status.nodeId;
  if (!nodeId) {
    throw new ScoutCliError(`The Spine store ${paths.spine} has no node id; pass --node-id for the rehearsal.`);
  }
  const started = performance.now();
  try {
    const report = rehearseWorkCutover({
      spinePath: paths.spine,
      auxPath: paths.aux,
      nodeId,
      ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      ...(parsed.batchSize !== undefined ? { batchSize: parsed.batchSize } : {}),
    });
    return { durationMs: Math.round(performance.now() - started), nodeId, report };
  } catch (error) {
    if (error instanceof CutoverRehearsalError) {
      throw new ScoutCliError(`Cutover rehearsal failed (${error.code}): ${error.message}`);
    }
    throw error;
  }
}

/** Runs one cutover mode and returns the result with its exit code. Never writes either store. */
export async function executeWorkCutover(context: ScoutCommandContext, parsed: ParsedWorkCutoverArgs): Promise<WorkCutoverResult> {
  const storePath = (override: string | undefined, file: string) =>
    override ? resolve(context.cwd, override) : join(resolveControlHome(context.env), file);
  const spine = storePath(parsed.spinePath, "spine.sqlite");
  const rehearses = parsed.mode === "dry_run" || parsed.mode === "apply";
  const aux = rehearses ? storePath(parsed.auxPath, "control-plane.sqlite") : null;
  const status = readWorkCutoverStatus(spine);

  const result: WorkCutoverResult = {
    action: parsed.mode,
    verdict: null,
    confirmed: parsed.confirm,
    changed: false,
    paths: { spine, aux },
    status,
    rehearsal: null,
    refusal: null,
    exitCode: 0,
  };
  const refuse = (code: WorkCutoverRefusalCode, message: string): WorkCutoverResult => ({ ...result, refusal: { code, message }, exitCode: 1 });

  if (parsed.mode === "status") return result;

  if (parsed.mode === "rollback") {
    if (!parsed.confirm) {
      return refuse("confirm_required", "Preview only. Pass --confirm to roll back. Nothing was changed.");
    }
    if (!status.migration || status.migration.phase === "preflight") {
      return refuse("nothing_to_roll_back", `The work migration is ${status.migration ? "still in preflight" : "not started"}; there is nothing to roll back. Nothing was changed.`);
    }
    return refuse("writer_unavailable", "This runtime has no cutover rollback writer yet. Nothing was changed.");
  }

  result.rehearsal = await rehearse(parsed, { spine, aux: aux! }, status);
  result.verdict = result.rehearsal.report.ready ? "READY" : "BLOCKED";
  if (parsed.mode === "dry_run") return { ...result, exitCode: result.rehearsal.report.ready ? 0 : 1 };

  if (!parsed.confirm) {
    return refuse("confirm_required", "Preview only. Pass --confirm to apply. Nothing was changed.");
  }
  if (!result.rehearsal.report.ready) {
    return refuse("rehearsal_blocked", "Refusing to apply: the rehearsal is BLOCKED. Clear the blockers and run it again. Nothing was changed.");
  }
  return refuse("writer_unavailable", "The rehearsal is READY, but this runtime has no cutover apply writer yet. Nothing was changed.");
}

// ---------------------------------------------------------------------------
// Plain rendering
// ---------------------------------------------------------------------------

function renderStatusLines(status: WorkCutoverStatus): string[] {
  const lines = [`  spine              ${status.spinePath}`];
  if (status.exists && status.initialized) {
    lines.push(`  schema             ${status.schemaVersion ?? "unknown"} (node ${status.nodeId ?? "unknown"})`);
  }
  if (status.migration) {
    lines.push(
      `  phase              ${status.migration.phase}`,
      `  source watermark   ${status.migration.sourceWatermark}`,
      `  reverse watermark  ${status.migration.reverseWatermark}`,
    );
  } else {
    lines.push("  phase              not started");
  }
  if (status.note) lines.push(`  note               ${status.note}`);
  return lines;
}

function ratio(matched: number, checked: number): string {
  return `${matched}/${checked}`;
}

function renderRehearsalLines(result: WorkCutoverResult): string[] {
  const rehearsal = result.rehearsal!;
  const { report } = rehearsal;
  const { parity, staged, source } = report;
  const quarantineReasons = Object.entries(report.quarantineCounts)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(", ");
  const lines = [
    `  aux                ${result.paths.aux}`,
    `  staged as node     ${rehearsal.nodeId}`,
    `  work items         ${staged.workItems} staged of ${source.workItemsRead} read${report.truncated ? ` (limit ${report.limit})` : ""}`,
    `  questions          ${source.questions} (stay in the aux store)`,
    `  events             ${staged.events} staged of ${source.eventsRead} read`,
    `  edges              needs ${staged.edges.needs}, feedsBackTo ${staged.edges.feedsBackTo}`,
    `  parity             records ${ratio(parity.records.matched, parity.records.checked)}, `
      + `edges ${ratio(parity.edges.matched, parity.edges.checked)}, `
      + `claims ${ratio(parity.claims.matched, parity.claims.checked)}, `
      + `revisions ${ratio(parity.revisions.matched, parity.revisions.checked)}, `
      + `graph ${ratio(parity.graph.matched, parity.graph.checked)}, `
      + `event mismatches ${parity.events.mismatched.count}`,
    `  quarantined        ${Object.values(report.quarantineCounts).reduce((sum, n) => sum + (n ?? 0), 0)}${quarantineReasons ? ` (${quarantineReasons})` : ""}`,
    `  board claims       ${report.inventory.board.claims.unsettled} unsettled`,
    `  duration           ${rehearsal.durationMs} ms`,
  ];
  if (report.blockers.length > 0) {
    lines.push("", "Blockers:", ...report.blockers.map((blocker) => `  - ${blocker}`));
  }
  return lines;
}

export function renderWorkCutoverResult(result: WorkCutoverResult): string {
  const title = result.action === "status"
    ? "Work cutover status"
    : result.action === "dry_run"
      ? `Work cutover rehearsal: ${result.verdict}`
      : result.action === "apply"
        ? `Work cutover apply${result.confirmed ? "" : " (preview)"}: rehearsal ${result.verdict}`
        : `Work cutover rollback${result.confirmed ? "" : " (preview)"}`;
  const lines = [title, ...renderStatusLines(result.status)];
  if (result.rehearsal) lines.push(...renderRehearsalLines(result));
  if (result.rehearsal || result.action !== "status") {
    lines.push("", "Read-only: neither store was written.");
  }
  if (result.refusal) lines.push(result.refusal.message);
  return lines.join("\n");
}

export async function runWorkCutoverCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const parsed = parseWorkCutoverArgs(args);
  if (!parsed) {
    context.output.writeText(WORK_CUTOVER_HELP);
    return;
  }
  const result = await executeWorkCutover(context, parsed);
  context.output.writeValue(result, renderWorkCutoverResult);
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}

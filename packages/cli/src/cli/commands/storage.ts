import { homedir } from "node:os";
import { join } from "node:path";

import {
  deriveOpenScoutInstanceLayout,
  resolveOpenScoutInstanceName,
} from "@openscout/runtime/config";
import {
  compactControlPlaneSqlite,
  formatStorageBytes,
  measureSqliteTableSizes,
  measureStateStorageBudget,
  pruneStateStorageBudget,
  resolveStateStorageBudgetConfig,
  type ControlPlaneCompactReport,
  type SqliteTableSizeReport,
  type StateStorageBudgetStatus,
  type StateStoragePruneReport,
} from "@openscout/runtime/storage";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { assertHomeMigrationWritersStopped } from "./home.ts";

export type RunStorageCommandDeps = {
  assertWritersStopped?: () => Promise<void> | void;
};

const HELP_FLAGS = new Set(["help", "--help", "-h"]);

const USAGE = [
  "Usage: scout storage [status|prune|compact|tables] [--dry-run] [--json]",
  "",
  "Inspect, pull back, or compact Scout's bounded operational state footprint",
  "(control-plane live files, history partitions, background harness runtimes,",
  "dead dev instances, and rotated logs). User files such as grabs and videos",
  "are never modified by state storage enforcement.",
  "",
  "Subcommands:",
  "  status            Show current state footprint vs. configured caps (default)",
  "  prune             Rotate idle files and prune over-budget cold/ephemeral state",
  "  compact           Upgrade Spine and control-plane SQLite to incremental vacuum",
  "  tables            Show size against target, free pages and the largest tables of",
  "                    Spine and control-plane SQLite",
  "",
  "Flags:",
  "  --dry-run         Preview prune or compact without modifying files",
  "  --json            Print structured JSON output",
  "",
  "Receipt replay: OPENSCOUT_SPINE_RECEIPT_RETENTION_MS defaults to 86400000",
  "(24 hours); 0 retains indefinitely. Filesystem recovery receipts are separate.",
  "Prune keeps pending hooks drainable and never deletes Codex database rows.",
  "Idle checks require lsof; Codex database compaction also requires sqlite3.",
  "",
  "Environment overrides (MiB):",
  "  OPENSCOUT_STORAGE_MAX_STATE_MB           Total state budget (default 1536)",
  "  OPENSCOUT_STORAGE_HOT_MAX_MB             Hot control-plane soft cap (default 512)",
  "  OPENSCOUT_STORAGE_HISTORY_MAX_MB         Cold history partitions cap (default 256)",
  "  OPENSCOUT_STORAGE_RUNTIME_CODEX_MAX_MB   Codex background home cap (default 256)",
  "  OPENSCOUT_STORAGE_ARTIFACTS_MAX_MB       Operational artifacts cap (default 192)",
  "  OPENSCOUT_STORAGE_RUNTIME_AGENTS_MAX_MB  Ephemeral session agents cap (default 192)",
  "  OPENSCOUT_STORAGE_INSTANCES_MAX_MB       Dead dev instances cap (default 64)",
  "  OPENSCOUT_STORAGE_LOGS_MAX_MB            Rotated service logs cap (default 64)",
  "  OPENSCOUT_STORAGE_BUDGET_ENFORCE=0       Disable automatic broker pullback",
].join("\n");

function renderStatusLines(status: StateStorageBudgetStatus): string[] {
  const lines: string[] = [];
  const pct = status.maxTotalBytes > 0 ? Math.round((status.totalBytes / status.maxTotalBytes) * 100) : 0;
  lines.push(
    `Scout state footprint: ${formatStorageBytes(status.totalBytes)} / ${formatStorageBytes(status.maxTotalBytes)} (${pct}%) [${status.state}]`,
  );
  lines.push(`Auto-enforce: ${status.enforce ? "enabled" : "disabled"}`);
  lines.push("");
  lines.push("BUCKET                  TIER       CURRENT      CAP        STATUS");
  for (const bucket of Object.values(status.buckets)) {
    const label = bucket.label.padEnd(23);
    const tier = bucket.tier.padEnd(10);
    const bytes = formatStorageBytes(bucket.bytes).padStart(10);
    const cap = formatStorageBytes(bucket.maxBytes).padStart(10);
    const flag = bucket.runaway
      ? "RUNAWAY"
      : bucket.overBudget
        ? (bucket.autoPrune ? "OVER (zip+LRU)" : "OVER (compact)")
        : bucket.nearBudget
          ? `WARN (${bucket.percentUsed}%)`
          : "ok";
    lines.push(`${label} ${tier} ${bytes} ${cap}   ${flag}`);
  }
  if (status.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const warning of status.warnings) {
      lines.push(`  - ${warning}`);
    }
  }
  lines.push("");
  lines.push("User files (grabs, videos, Studio media) are outside Scout state budgets.");
  return lines;
}

function renderPruneLines(report: StateStoragePruneReport): string[] {
  const lines: string[] = [];
  const verb = report.dryRun ? "Would reclaim" : "Reclaimed";
  lines.push(
    `${verb} ${formatStorageBytes(report.reclaimedBytes)} `
    + `(zipped ${report.compressedItems.length} file(s) saving ${formatStorageBytes(report.savedByCompressionBytes)}; `
    + `compacted ${formatStorageBytes(report.reclaimedByCompactionBytes)}; evicted ${report.removedItems.length} item(s) reclaiming ${formatStorageBytes(report.reclaimedByEvictionBytes)}) `
    + `[${formatStorageBytes(report.beforeTotalBytes)} -> ${formatStorageBytes(report.afterTotalBytes)}].`,
  );
  for (const [name, summary] of Object.entries(report.buckets)) {
    if (summary.reclaimedBytes <= 0 && summary.removedCount <= 0 && summary.compressedCount <= 0) continue;
    const actions: string[] = [];
    if (summary.compressedCount > 0) actions.push(`${summary.compressedCount} zipped`);
    if (summary.removedCount > 0) actions.push(`${summary.removedCount} evicted`);
    if (actions.length === 0) actions.push("compacted");
    lines.push(
      `  ${name}: ${formatStorageBytes(summary.beforeBytes)} -> ${formatStorageBytes(summary.afterBytes)} `
      + `(${actions.join(", ")}, -${formatStorageBytes(summary.reclaimedBytes)})`,
    );
  }
  if (report.reclaimedBytes === 0) {
    lines.push("No eligible storage to reclaim.");
  }
  return lines;
}

/** Read-only: each file's largest tables (indexes included) and largest b-trees. */
export const STORAGE_TABLE_FILES = ["spine.sqlite", "control-plane.sqlite"] as const;

/** What, if anything, a vacuum would do for this file. */
function vacuumAdvice(report: SqliteTableSizeReport): string {
  if (report.autoVacuum !== "incremental") return "Stop Scout, then run `scout storage compact` to return free pages.";
  return report.freelistBytes > 0
    ? "The running runtime returns free pages in small steps."
    : "No free pages: the size is live rows, so a vacuum would not shrink it much.";
}

function renderTableLines(reports: SqliteTableSizeReport[]): string[] {
  const lines: string[] = [];
  for (const report of reports) {
    if (lines.length > 0) lines.push("");
    if (!report.exists) {
      lines.push(`${report.path}: not found`);
      continue;
    }
    if (report.error) {
      lines.push(`${report.path}: unreadable (${report.error})`);
      continue;
    }
    lines.push(`${report.path}: ${formatStorageBytes(report.totalBytes)}, ${report.withinTarget ? "within" : "OVER"} the ${formatStorageBytes(report.targetBytes)} target`);
    lines.push(`WAL ${formatStorageBytes(report.walBytes)}, free pages ${formatStorageBytes(report.freelistBytes)}, auto_vacuum ${report.autoVacuum}. ${vacuumAdvice(report)}`);
    lines.push("TABLE                                     TOTAL    INDEXES");
    for (const table of report.tables) {
      lines.push(`${table.table.padEnd(38)} ${formatStorageBytes(table.bytes).padStart(9)} ${formatStorageBytes(table.indexBytes).padStart(10)}`);
    }
  }
  lines.push("");
  lines.push("Measured read-only with dbstat. Retention in the runtime prunes aged terminal rows.");
  return lines;
}

function resolveStoragePathsForEnv(env: NodeJS.ProcessEnv) {
  const home = env.HOME?.trim() || homedir();
  const layout = deriveOpenScoutInstanceLayout({ env, home });
  const supportDirectory = env.OPENSCOUT_STATE_DIR?.trim()
    || env.OPENSCOUT_SUPPORT_DIRECTORY?.trim()
    || layout.supportDirectory;
  const controlHome = env.OPENSCOUT_CONTROL_HOME?.trim()
    || (layout.isProd ? join(supportDirectory, "control-plane") : layout.controlHome);
  return {
    supportDirectory,
    controlHome,
    logsDirectory: join(supportDirectory, "logs"),
    runtimeDirectory: join(supportDirectory, "runtime"),
    instancesDirectory: join(supportDirectory, "instances"),
  };
}

function renderCompactLines(report: ControlPlaneCompactReport): string[] {
  const lines: string[] = [];
  if (report.spine) {
    const db = report.spine;
    const action = db.blockedReason ?? (db.vacuumed ? "compacted" : db.vacuumNeeded ? "would compact" : "already compact");
    lines.push(`spine.sqlite: ${action}; ${formatStorageBytes(db.beforeBytes)} -> ${formatStorageBytes(db.afterBytes)} (free pages: ${formatStorageBytes(db.freelistBytesBefore)})`);
  }
  if (!report.exists) {
    lines.push(`No control-plane database found at ${report.dbPath}.`);
    return lines;
  }
  const avLabel = (mode: number) => mode === 2 ? "2 (INCREMENTAL)" : mode === 1 ? "1 (FULL)" : "0 (NONE)";
  if (report.dryRun) {
    lines.push(`Control-plane SQLite compact preview (${report.dbPath}):`);
    lines.push(`  Current size:       ${formatStorageBytes(report.beforeBytes)}`);
    lines.push(`  auto_vacuum mode:   ${avLabel(report.autoVacuumBefore)}${report.autoVacuumBefore !== 2 ? " -> would upgrade to 2 (INCREMENTAL)" : ""}`);
    lines.push(`  Dead freelist:      ${formatStorageBytes(report.freelistBytesBefore)}`);
    lines.push(`  Legacy events rows: ${report.legacyEventsCount}`);
    lines.push(`  Migrated briefings: ${report.migratedBriefingsConfirmed ? `${report.migratedBriefingsCount} (confirmed in web-state.sqlite)` : "not confirmed (kept)"}`);
    if (report.supersededCoreConfirmed) {
      lines.push(`  Superseded aux core:${` ${report.supersededCoreRows ?? 0} row(s) (Spine authoritative; thread_events + reactions backfilled first)`}`);
    }
    lines.push(`  Free disk check:    ${formatStorageBytes(report.freeDiskBytes)} available / ${formatStorageBytes(report.requiredFreeDiskBytes)} required`);
    if (report.catalog?.exists) {
      lines.push(`History catalog preview (${report.catalog.dbPath}):`);
      lines.push(`  Current size:       ${formatStorageBytes(report.catalog.beforeBytes)}`);
      lines.push(`  auto_vacuum mode:   ${avLabel(report.catalog.autoVacuumBefore)}${report.catalog.autoVacuumBefore !== 2 ? " -> would upgrade to 2 (INCREMENTAL)" : ""}`);
      lines.push(`  Dead freelist:      ${formatStorageBytes(report.catalog.freelistBytesBefore)}`);
      if (report.catalog.blockedReason) {
        lines.push(`  Blocked:            ${report.catalog.blockedReason}`);
      }
    }
    const anyNeeded = report.vacuumNeeded || report.spine?.vacuumNeeded || report.catalog?.vacuumNeeded;
    if (report.blockedReason) {
      lines.push(`  Blocked:            ${report.blockedReason}`);
    } else if (!anyNeeded) {
      lines.push("  Status:             Already compact and on auto_vacuum=INCREMENTAL.");
    } else {
      lines.push("  Next:               Stop the Scout broker, then run `scout storage compact`.");
    }
    return lines;
  }

  if (report.blockedReason) {
    lines.push(`Compact skipped: ${report.blockedReason}`);
    return lines;
  }
  if (!report.vacuumed) {
    lines.push(`Control-plane SQLite is already compact (${formatStorageBytes(report.beforeBytes)}, auto_vacuum=${avLabel(report.autoVacuumBefore)}).`);
  } else {
    lines.push(
      `Compacted control-plane.sqlite: ${formatStorageBytes(report.beforeBytes)} -> ${formatStorageBytes(report.afterBytes)} `
      + `(-${formatStorageBytes(report.reclaimedBytes)}, auto_vacuum ${avLabel(report.autoVacuumBefore)} -> ${avLabel(report.autoVacuumAfter)}).`,
    );
    if (report.deletedLegacyEvents > 0 || report.deletedMigratedBriefings > 0) {
      lines.push(
        `  Cleared ${report.deletedLegacyEvents} legacy event row(s) and ${report.deletedMigratedBriefings} migrated briefing row(s).`,
      );
    }
    if ((report.deletedSupersededCoreRows ?? 0) > 0 || (report.backfilledThreadEvents ?? 0) > 0 || (report.backfilledReactions ?? 0) > 0) {
      lines.push(
        `  Backfilled ${report.backfilledThreadEvents ?? 0} thread event(s) and ${report.backfilledReactions ?? 0} reaction(s) to Spine; cleared ${report.deletedSupersededCoreRows ?? 0} superseded core aux row(s).`,
      );
    }
  }
  if (report.catalog?.exists) {
    if (report.catalog.blockedReason) {
      lines.push(`History catalog compact skipped: ${report.catalog.blockedReason}`);
    } else if (report.catalog.vacuumed) {
      lines.push(
        `Compacted history/catalog.sqlite: ${formatStorageBytes(report.catalog.beforeBytes)} -> ${formatStorageBytes(report.catalog.afterBytes)} `
        + `(-${formatStorageBytes(report.catalog.reclaimedBytes)}, auto_vacuum ${avLabel(report.catalog.autoVacuumBefore)} -> ${avLabel(report.catalog.autoVacuumAfter)}).`,
      );
    } else {
      lines.push(
        `History catalog is already compact (${formatStorageBytes(report.catalog.beforeBytes)}, auto_vacuum=${avLabel(report.catalog.autoVacuumBefore)}).`,
      );
    }
  }
  return lines;
}

export async function runStorageCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: RunStorageCommandDeps = {},
): Promise<void> {
  if (args.some((arg) => HELP_FLAGS.has(arg))) {
    context.output.writeText(USAGE);
    return;
  }

  let subcommand: "status" | "prune" | "compact" | "tables" = "status";
  let dryRun = false;
  let explicitSubcommand = false;

  for (const arg of args) {
    if (arg === "--json") continue;
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--prune") {
      subcommand = "prune";
      continue;
    }
    if (!explicitSubcommand && (arg === "status" || arg === "prune" || arg === "compact" || arg === "tables")) {
      subcommand = arg;
      explicitSubcommand = true;
      continue;
    }
    throw new ScoutCliError(`Unknown argument for \`scout storage\`: ${arg}\n\n${USAGE}`);
  }

  if ((subcommand === "status" || subcommand === "tables") && dryRun) {
    throw new ScoutCliError("`--dry-run` is only supported with `scout storage prune` or `scout storage compact`.");
  }

  const config = resolveStateStorageBudgetConfig(context.env);
  const paths = resolveStoragePathsForEnv(context.env);

  if (subcommand === "status") {
    const status = await measureStateStorageBudget(paths, { config });
    context.output.writeValue(status, (value) => renderStatusLines(value).join("\n"));
    return;
  }

  if (subcommand === "tables") {
    const reports = STORAGE_TABLE_FILES.map((file) => measureSqliteTableSizes(join(paths.controlHome, file), { limit: 15 }));
    context.output.writeValue({ databases: reports }, (value) => renderTableLines(value.databases).join("\n"));
    return;
  }

  if (subcommand === "compact") {
    if (!dryRun) {
      if (deps.assertWritersStopped) {
        await deps.assertWritersStopped();
      } else {
        await assertHomeMigrationWritersStopped(context);
      }
    }
    const report = await compactControlPlaneSqlite({
      dbPath: join(paths.controlHome, "control-plane.sqlite"),
      webStateDbPath: join(paths.controlHome, "web-state.sqlite"),
      dryRun,
    });
    context.output.writeValue(report, (value) => renderCompactLines(value).join("\n"));
    return;
  }

  const report = await pruneStateStorageBudget(paths, {
    config,
    dryRun,
    activeInstanceName: resolveOpenScoutInstanceName(context.env),
  });
  context.output.writeValue(report, (value) => renderPruneLines(value).join("\n"));
}

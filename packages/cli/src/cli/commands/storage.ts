import { homedir } from "node:os";
import { join } from "node:path";

import {
  deriveOpenScoutInstanceLayout,
  resolveOpenScoutInstanceName,
} from "@openscout/runtime/config";
import {
  formatStorageBytes,
  measureStateStorageBudget,
  pruneStateStorageBudget,
  resolveStateStorageBudgetConfig,
  type StateStorageBudgetStatus,
  type StateStoragePruneReport,
} from "@openscout/runtime/storage";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const HELP_FLAGS = new Set(["help", "--help", "-h"]);

const USAGE = [
  "Usage: scout storage [status|prune] [--dry-run] [--json]",
  "",
  "Inspect or pull back Scout's bounded operational state footprint",
  "(control-plane live files, history partitions, background harness runtimes,",
  "dead dev instances, and rotated logs). User files such as grabs and videos",
  "are never modified by state storage enforcement.",
  "",
  "Subcommands:",
  "  status            Show current state footprint vs. configured caps (default)",
  "  prune             Pull back over-budget cold/ephemeral state buckets",
  "",
  "Flags:",
  "  --dry-run         Preview what prune would reclaim without deleting files",
  "  --json            Print structured JSON output",
  "",
  "Environment overrides (MiB):",
  "  OPENSCOUT_STORAGE_MAX_STATE_MB           Total state budget (default 1536)",
  "  OPENSCOUT_STORAGE_HOT_MAX_MB             Hot control-plane soft cap (default 512)",
  "  OPENSCOUT_STORAGE_HISTORY_MAX_MB         Cold history partitions cap (default 256)",
  "  OPENSCOUT_STORAGE_RUNTIME_CODEX_MAX_MB   Codex background home cap (default 384)",
  "  OPENSCOUT_STORAGE_RUNTIME_AGENTS_MAX_MB  Ephemeral session agents cap (default 192)",
  "  OPENSCOUT_STORAGE_INSTANCES_MAX_MB       Dead dev instances cap (default 128)",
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
    + `evicted ${report.removedItems.length} item(s) reclaiming ${formatStorageBytes(report.reclaimedByEvictionBytes)}) `
    + `[${formatStorageBytes(report.beforeTotalBytes)} -> ${formatStorageBytes(report.afterTotalBytes)}].`,
  );
  for (const [name, summary] of Object.entries(report.buckets)) {
    if (summary.reclaimedBytes <= 0 && summary.removedCount <= 0 && summary.compressedCount <= 0) continue;
    const actions: string[] = [];
    if (summary.compressedCount > 0) actions.push(`${summary.compressedCount} zipped`);
    if (summary.removedCount > 0) actions.push(`${summary.removedCount} evicted`);
    lines.push(
      `  ${name}: ${formatStorageBytes(summary.beforeBytes)} -> ${formatStorageBytes(summary.afterBytes)} `
      + `(${actions.join(", ")}, -${formatStorageBytes(summary.reclaimedBytes)})`,
    );
  }
  if (report.removedItems.length === 0 && report.compressedItems.length === 0) {
    lines.push("All auto-prunable state buckets are within their configured caps.");
  }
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

export async function runStorageCommand(
  context: ScoutCommandContext,
  args: string[],
): Promise<void> {
  if (args.some((arg) => HELP_FLAGS.has(arg))) {
    context.output.writeText(USAGE);
    return;
  }

  let subcommand: "status" | "prune" = "status";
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
    if (!explicitSubcommand && (arg === "status" || arg === "prune")) {
      subcommand = arg;
      explicitSubcommand = true;
      continue;
    }
    throw new ScoutCliError(`Unknown argument for \`scout storage\`: ${arg}\n\n${USAGE}`);
  }

  if (subcommand === "status" && dryRun) {
    throw new ScoutCliError("`--dry-run` is only supported with `scout storage prune`.");
  }

  const config = resolveStateStorageBudgetConfig(context.env);
  const paths = resolveStoragePathsForEnv(context.env);

  if (subcommand === "status") {
    const status = await measureStateStorageBudget(paths, { config });
    context.output.writeValue(status, (value) => renderStatusLines(value).join("\n"));
    return;
  }

  const report = await pruneStateStorageBudget(paths, {
    config,
    dryRun,
    activeInstanceName: resolveOpenScoutInstanceName(context.env),
  });
  context.output.writeValue(report, (value) => renderPruneLines(value).join("\n"));
}

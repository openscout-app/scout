import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  compileWorkLifecycle,
  hashWorkLifecycle,
  validateWorkLifecycle,
  workLifecycleToXState,
  type WorkLifecycle,
  type WorkLifecycleSummary,
} from "@openscout/protocol";
import {
  WorkLifecycleError,
  WorkLifecycleRegistry,
  workLifecycleDirectory,
} from "@openscout/runtime";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerControlUrl, resolveOpenScoutSupportPaths } from "@openscout/runtime/config";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export const WORK_COMMAND_HELP = [
  "Usage: scout work lifecycle <list|put> [options]",
  "",
  "Manage declarative work lifecycles (built-in presets and custom JSON documents).",
  "",
  "Subcommands:",
  "  lifecycle list [--local] [--json]",
  "      List built-in and saved work lifecycles with versions and hashes.",
  "  lifecycle put <file.json> [--dry-run] [--local] [--json]",
  "      Validate, hash, and install a versioned work lifecycle document.",
  "",
  "Flags:",
  "  --dry-run   Validate and compile without saving or updating the runtime",
  "  --local     Read/write the local lifecycle directory directly without calling the runtime",
  "  --json      Print structured JSON output",
].join("\n");

export interface ParsedWorkLifecycleListCommand {
  action: "list";
  local: boolean;
}

export interface ParsedWorkLifecyclePutCommand {
  action: "put";
  filePath: string;
  dryRun: boolean;
  local: boolean;
}

export type ParsedWorkCommand =
  | ParsedWorkLifecycleListCommand
  | ParsedWorkLifecyclePutCommand;

export function parseWorkCommandArgs(args: string[]): ParsedWorkCommand | null {
  if (!args.length || args.includes("--help") || args.includes("-h") || args[0] === "help") {
    return null;
  }
  const [group, subcommand, ...rest] = args;
  if (group !== "lifecycle") {
    throw new ScoutCliError(`Unknown work subcommand: ${group}\n\n${WORK_COMMAND_HELP}`);
  }
  if (!subcommand || subcommand === "help") {
    return null;
  }

  let dryRun = false;
  let local = false;
  const positional: string[] = [];

  for (const arg of rest) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--local") {
      local = true;
    } else if (arg === "--json") {
      // Handled globally by ScoutCommandContext output mode.
    } else if (arg.startsWith("-")) {
      throw new ScoutCliError(`Unknown flag for scout work lifecycle ${subcommand}: ${arg}\n\n${WORK_COMMAND_HELP}`);
    } else {
      positional.push(arg);
    }
  }

  if (subcommand === "list" || subcommand === "ls") {
    if (dryRun || positional.length > 0) {
      throw new ScoutCliError(`Unexpected arguments for scout work lifecycle list.\n\n${WORK_COMMAND_HELP}`);
    }
    return { action: "list", local };
  }

  if (subcommand === "put") {
    if (positional.length !== 1 || !positional[0]?.trim()) {
      throw new ScoutCliError(`scout work lifecycle put requires one <file.json> path.\n\n${WORK_COMMAND_HELP}`);
    }
    return {
      action: "put",
      filePath: positional[0].trim(),
      dryRun,
      local,
    };
  }

  throw new ScoutCliError(`Unknown work lifecycle subcommand: ${subcommand}\n\n${WORK_COMMAND_HELP}`);
}

function countShadowRules(doc: WorkLifecycle): number {
  let count = 0;
  for (const station of doc.stations) {
    for (const rule of station.rules ?? []) {
      if (rule.shadow) count += 1;
    }
  }
  for (const transition of doc.transitions) {
    for (const rule of transition.rules ?? []) {
      if (rule.shadow) count += 1;
    }
  }
  return count;
}

function isRuntimeUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string; cause?: { code?: string } } | null)?.code
    ?? (error as { cause?: { code?: string } } | null)?.cause?.code;
  if (code === "ECONNREFUSED" || code === "ENOENT" || code === "ECONNRESET" || code === "ConnectionRefused") {
    return true;
  }
  return /ECONNREFUSED|Unable to connect|ConnectionRefused|fetch failed|ENOENT/i.test(message);
}

function localRegistry(context: ScoutCommandContext): { directory: string; registry: WorkLifecycleRegistry } {
  const explicitControlHome = context.env.OPENSCOUT_CONTROL_HOME?.trim();
  const explicitSupportDir = context.env.OPENSCOUT_SUPPORT_DIRECTORY?.trim();
  const controlHome = explicitControlHome
    || (explicitSupportDir ? join(explicitSupportDir, "control-plane") : resolveOpenScoutSupportPaths().controlHome);
  const directory = workLifecycleDirectory(controlHome);
  return { directory, registry: new WorkLifecycleRegistry(directory) };
}

function formatLifecycleTable(lifecycles: WorkLifecycleSummary[]): string {
  if (!lifecycles.length) return "No work lifecycles registered.";
  const lines = [
    "ID                   VER  SOURCE    STATIONS  MAX_ROUNDS  HASH",
    ...lifecycles.map((entry) => {
      const id = entry.lifecycle.id.padEnd(20);
      const version = `v${entry.lifecycle.version}`.padEnd(4);
      const source = (entry.builtIn ? "built-in" : "saved").padEnd(9);
      const stations = String(entry.lifecycle.stations.length).padEnd(9);
      const maxRounds = String(entry.lifecycle.maxRounds ?? "-").padEnd(11);
      return `${id} ${version} ${source} ${stations} ${maxRounds} ${entry.hash.slice(0, 12)}`;
    }),
  ];
  return lines.join("\n");
}

function readLifecycleDocument(cwd: string, filePath: string): WorkLifecycle {
  const resolved = resolve(cwd, filePath);
  let raw: string;
  try {
    raw = readFileSync(resolved, "utf8");
  } catch (error) {
    throw new ScoutCliError(`Could not read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ScoutCliError(`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ScoutCliError(`Lifecycle file ${filePath} must contain a JSON object.`);
  }
  return parsed as WorkLifecycle;
}

export async function runWorkCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const parsed = parseWorkCommandArgs(args);
  if (!parsed) {
    context.output.writeText(WORK_COMMAND_HELP);
    return;
  }

  const brokerUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const socketPath = context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined;

  if (parsed.action === "list") {
    let lifecycles: WorkLifecycleSummary[];
    let source: "runtime" | "local" = "local";
    if (!parsed.local) {
      try {
        const remote = await requestScoutBrokerJson<{ lifecycles: WorkLifecycleSummary[] }>(
          brokerUrl,
          "/v1/work/lifecycles",
          { socketPath, signal: AbortSignal.timeout(5_000) },
        );
        lifecycles = remote.lifecycles;
        source = "runtime";
      } catch (error) {
        if (!isRuntimeUnavailableError(error)) {
          throw new ScoutCliError(error instanceof Error ? error.message : String(error));
        }
        lifecycles = localRegistry(context).registry.list();
      }
    } else {
      lifecycles = localRegistry(context).registry.list();
    }

    context.output.writeValue(
      { source, lifecycles },
      () => formatLifecycleTable(lifecycles),
    );
    return;
  }

  // `scout work lifecycle put <file.json> [--dry-run] [--local]`
  const doc = readLifecycleDocument(context.cwd, parsed.filePath);
  const errors = validateWorkLifecycle(doc);
  if (errors.length > 0) {
    throw new ScoutCliError(`Invalid work lifecycle:\n${errors.map((err) => `  - ${err}`).join("\n")}`);
  }
  const compiled = compileWorkLifecycle(doc);
  const hash = hashWorkLifecycle(doc);
  const shadowRules = countShadowRules(doc);

  if (parsed.dryRun) {
    const preview = {
      dryRun: true,
      valid: true,
      lifecycle: doc,
      hash,
      shadowRules,
      stations: doc.stations.length,
      transitions: doc.transitions.length,
      machine: workLifecycleToXState(compiled),
    };
    context.output.writeValue(
      preview,
      () =>
        `Valid work lifecycle (dry run): ${doc.id} v${doc.version} [${hash.slice(0, 12)}] `
        + `(${doc.stations.length} stations, ${doc.transitions.length} transitions, ${shadowRules} shadow rules)`,
    );
    return;
  }

  let saved: WorkLifecycleSummary;
  let source: "runtime" | "local" = "local";

  if (!parsed.local) {
    try {
      saved = await requestScoutBrokerJson<WorkLifecycleSummary>(
        brokerUrl,
        "/v1/work/lifecycles",
        {
          method: "POST",
          body: doc,
          socketPath,
          signal: AbortSignal.timeout(5_000),
        },
      );
      source = "runtime";
    } catch (error) {
      if (!isRuntimeUnavailableError(error)) {
        throw new ScoutCliError(error instanceof Error ? error.message : String(error));
      }
      try {
        saved = localRegistry(context).registry.save(doc);
      } catch (saveError) {
        if (saveError instanceof WorkLifecycleError) {
          throw new ScoutCliError(saveError.message);
        }
        throw saveError;
      }
    }
  } else {
    try {
      saved = localRegistry(context).registry.save(doc);
    } catch (saveError) {
      if (saveError instanceof WorkLifecycleError) {
        throw new ScoutCliError(saveError.message);
      }
      throw saveError;
    }
  }

  context.output.writeValue(
    { source, shadowRules, ...saved },
    () =>
      `Saved work lifecycle ${saved.lifecycle.id} v${saved.lifecycle.version} [${saved.hash.slice(0, 12)}] `
      + `via ${source} (${shadowRules} shadow rules).`,
  );
}

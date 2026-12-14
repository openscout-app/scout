import { homedir } from "node:os";
import {
  queryToolUseIndex,
  TOOL_USE_GROUP_BY_VALUES,
  TOOL_USE_HARNESSES,
  type ToolUseGroupBy,
  type ToolUseQueryInput,
  type ToolUseQueryResult,
} from "@openscout/runtime";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const HELP_FLAGS = new Set(["--help", "-h"]);

const QUERY_HELP = `scout query — query derived local Scout read-model indexes

Usage:
  scout query tools [options]

Subcommands:
  tools                 Query the incremental 30-day cross-session tool-use index

Options for \`scout query tools\`:
  --since <window>      Lookback window (30d, 7d, 24h, 90m, 2w) or ISO timestamp (default: 30d)
  --until <iso>         Upper timestamp bound (ISO timestamp or epoch ms; default: now)
  --harness <id>        Filter by harness (${TOOL_USE_HARNESSES.join(", ")}). Repeatable or comma-separated.
  --tool <name>         Filter by normalized tool name (e.g. Bash, Read, mcp__scout__ask)
  --mcp-server <name>   Filter by MCP server name (e.g. scout)
  --command-bin <bin>   Filter by shell command binary (e.g. git, bun, scout, codex, claude)
  --session <id>        Filter by native session id
  --project <name>      Filter by project path or basename
  --group-by <dim>      Group breakdown by: ${TOOL_USE_GROUP_BY_VALUES.join(" | ")} (default: tool)
  --limit <n>           Maximum groups / calls to return (1..500, default: 50)
  --samples <n>         Sample rawRef pointers per group (0..20, default: 5)
  --calls               Include detailed matching tool calls with rawRef deep links
  --revealed-preference Emphasize Scout MCP/CLI vs raw harness CLI comparison
  --reindex             Force re-indexing discovered files inside the window
  --no-index            Query existing index read-only without syncing files
  --index-path <path>   Use an alternate SQLite index file path
  --json                Output validated JSON (scout.tool-use-query/v1)

Examples:
  scout query tools --since 30d
  scout query tools --since 7d --group-by command_bin
  scout query tools --since 30d --mcp-server scout --calls
  scout query tools --since 30d --revealed-preference --json
`;

function takeFlagValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
  const current = args[index]!;
  if (current.startsWith(`${flag}=`)) {
    const value = current.slice(flag.length + 1);
    if (!value) throw new ScoutCliError(`missing value for ${flag}`);
    return { value, nextIndex: index };
  }
  const next = args[index + 1];
  if (!next || next.startsWith("-")) {
    throw new ScoutCliError(`missing value for ${flag}`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parseIntInRange(raw: string, flag: string, min: number, max: number): number {
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ScoutCliError(`invalid ${flag}: ${raw} (expected integer ${min}..${max})`);
  }
  return value;
}

function foldHome(path: string): string {
  const home = homedir();
  if (home && path.startsWith(`${home}/`)) {
    return `~/${path.slice(home.length + 1)}`;
  }
  return path;
}

export type ParsedQueryToolsArgs = {
  help: boolean;
  revealedPreferenceFocus: boolean;
  input: ToolUseQueryInput;
};

export function parseQueryToolsArgs(args: string[]): ParsedQueryToolsArgs {
  const harnesses: string[] = [];
  const input: ToolUseQueryInput = {};
  let revealedPreferenceFocus = false;

  for (let i = 0; i < args.length; i += 1) {
    const current = args[i]!;
    if (current === "--") {
      if (i + 1 < args.length) {
        throw new ScoutCliError(`unexpected positional argument: ${args[i + 1]}`);
      }
      break;
    }
    if (HELP_FLAGS.has(current)) {
      return { help: true, revealedPreferenceFocus: false, input };
    }
    if (current === "--since" || current.startsWith("--since=")) {
      const taken = takeFlagValue(args, i, "--since");
      input.since = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (current === "--until" || current.startsWith("--until=")) {
      const taken = takeFlagValue(args, i, "--until");
      input.until = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (current === "--harness" || current.startsWith("--harness=")) {
      const taken = takeFlagValue(args, i, "--harness");
      harnesses.push(...taken.value.split(",").map((part) => part.trim()).filter(Boolean));
      i = taken.nextIndex;
      continue;
    }
    if (current === "--tool" || current.startsWith("--tool=")) {
      const taken = takeFlagValue(args, i, "--tool");
      input.tool = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (current === "--mcp-server" || current.startsWith("--mcp-server=")) {
      const taken = takeFlagValue(args, i, "--mcp-server");
      input.mcpServer = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (current === "--command-bin" || current.startsWith("--command-bin=")) {
      const taken = takeFlagValue(args, i, "--command-bin");
      input.commandBin = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (current === "--session" || current.startsWith("--session=")) {
      const taken = takeFlagValue(args, i, "--session");
      input.sessionId = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (current === "--project" || current.startsWith("--project=")) {
      const taken = takeFlagValue(args, i, "--project");
      input.project = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (current === "--group-by" || current.startsWith("--group-by=")) {
      const taken = takeFlagValue(args, i, "--group-by");
      if (!(TOOL_USE_GROUP_BY_VALUES as readonly string[]).includes(taken.value)) {
        throw new ScoutCliError(
          `invalid --group-by: ${taken.value} (expected one of: ${TOOL_USE_GROUP_BY_VALUES.join(", ")})`,
        );
      }
      input.groupBy = taken.value as ToolUseGroupBy;
      i = taken.nextIndex;
      continue;
    }
    if (current === "--limit" || current.startsWith("--limit=")) {
      const taken = takeFlagValue(args, i, "--limit");
      input.limit = parseIntInRange(taken.value, "--limit", 1, 500);
      i = taken.nextIndex;
      continue;
    }
    if (current === "--samples" || current.startsWith("--samples=")) {
      const taken = takeFlagValue(args, i, "--samples");
      input.samples = parseIntInRange(taken.value, "--samples", 0, 20);
      i = taken.nextIndex;
      continue;
    }
    if (current === "--calls") {
      input.includeCalls = true;
      continue;
    }
    if (current === "--revealed-preference") {
      revealedPreferenceFocus = true;
      continue;
    }
    if (current === "--reindex") {
      input.reindex = true;
      continue;
    }
    if (current === "--no-index") {
      input.noIndex = true;
      continue;
    }
    if (current === "--index-path" || current.startsWith("--index-path=")) {
      const taken = takeFlagValue(args, i, "--index-path");
      input.indexPath = taken.value;
      i = taken.nextIndex;
      continue;
    }
    throw new ScoutCliError(`unknown flag for scout query tools: ${current}; run scout query --help`);
  }

  if (harnesses.length > 0) {
    input.harness = harnesses;
  }

  return { help: false, revealedPreferenceFocus, input };
}

function formatRevealedPreferenceLines(result: ToolUseQueryResult): string[] {
  const rp = result.revealedPreference;
  const shareText = rp.scoutSharePct === null ? "n/a" : `${rp.scoutSharePct.toFixed(1)}%`;
  const lines = [
    "Revealed preference (Scout vs raw harness CLI):",
    `  Scout MCP:       ${rp.scoutMcpCalls} calls (${rp.scoutMcpSessions} sessions)`,
    `  Scout CLI:       ${rp.scoutCliCalls} calls (${rp.scoutCliSessions} sessions)`,
    `  Scout Total:     ${rp.scoutTotalCalls} calls`,
    `  Raw harness CLI: ${rp.rawHarnessCliCalls} calls (${rp.rawHarnessCliSessions} sessions)`,
    `  Scout share:     ${shareText}`,
  ];
  if (rp.scoutMcpByTool.length > 0) {
    lines.push("  Top Scout MCP tools:");
    for (const row of rp.scoutMcpByTool.slice(0, 10)) {
      lines.push(`    ${row.toolName.padEnd(36)} ${String(row.count).padStart(6)} calls  (${row.distinctSessions} sessions)`);
    }
  }
  if (rp.rawHarnessCliByBin.length > 0) {
    lines.push("  Raw harness CLI binaries:");
    for (const row of rp.rawHarnessCliByBin.slice(0, 10)) {
      lines.push(`    ${row.commandBin.padEnd(36)} ${String(row.count).padStart(6)} calls  (${row.distinctSessions} sessions)`);
    }
  }
  return lines;
}

export function formatToolUseQueryResult(
  result: ToolUseQueryResult,
  options: { revealedPreferenceFocus?: boolean } = {},
): string {
  const lines: string[] = [
    `Tool-use index (${result.window.sinceIso.slice(0, 10)} .. ${result.window.untilIso.slice(0, 10)})`,
    `  Total calls: ${result.totals.calls} across ${result.totals.distinctSessions} sessions (${result.totals.distinctTools} tools, ${result.totals.distinctHarnesses} harnesses)`,
    `  Index sync:  discovered=${result.index.discoveredFiles} skipped=${result.index.skippedUnchangedFiles} indexed=${result.index.indexedFiles} (appended=${result.index.appendedFiles}) malformed=${result.index.malformedLines} (${result.index.indexDurationMs}ms sync, ${result.index.queryDurationMs}ms query)`,
  ];

  if (options.revealedPreferenceFocus) {
    lines.push("");
    lines.push(...formatRevealedPreferenceLines(result));
  }

  lines.push("");
  if (result.groups.length === 0) {
    lines.push(`No tool calls matched (group-by=${result.groupBy}).`);
  } else {
    lines.push(`Breakdown by ${result.groupBy}:`);
    const keyWidth = Math.min(40, Math.max(16, ...result.groups.map((g) => g.key.length + 2)));
    for (let i = 0; i < result.groups.length; i += 1) {
      const bucket = result.groups[i]!;
      const rank = String(i + 1).padStart(2);
      const label = bucket.key.length > keyWidth ? `${bucket.key.slice(0, keyWidth - 1)}…` : bucket.key.padEnd(keyWidth);
      const sample = bucket.samples[0];
      const refHint = sample
        ? `  ref=${foldHome(sample.rawRef.path)}:${sample.rawRef.line} [${sample.rawRef.byteOffset}+${sample.rawRef.byteLength}]`
        : "";
      lines.push(
        `  ${rank}. ${label} ${String(bucket.count).padStart(7)} calls  ${String(bucket.distinctSessions).padStart(4)} sess  ${bucket.sharePct.toFixed(1).padStart(5)}%${refHint}`,
      );
    }
  }

  if (!options.revealedPreferenceFocus) {
    lines.push("");
    lines.push(...formatRevealedPreferenceLines(result));
  }

  if (result.calls.length > 0) {
    lines.push("");
    lines.push(`Matching calls (${result.calls.length}):`);
    for (const call of result.calls) {
      const ts = new Date(call.ts).toISOString().replace("T", " ").slice(0, 19);
      const extra = [
        call.mcpServer ? `mcp=${call.mcpServer}` : null,
        call.commandBin ? `bin=${call.commandBin}` : null,
        call.status !== "invoked" ? `status=${call.status}` : null,
      ].filter(Boolean).join(" ");
      lines.push(`  [${ts}] (${call.harness}) ${call.toolName}${extra ? ` · ${extra}` : ""}`);
      if (call.summary) lines.push(`    ${call.summary}`);
      lines.push(`    rawRef: ${foldHome(call.rawRef.path)}:${call.rawRef.line} (offset=${call.rawRef.byteOffset}, bytes=${call.rawRef.byteLength})`);
    }
  }

  return lines.join("\n");
}

export async function runQueryCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const subcommand = args[0];
  if (!subcommand || HELP_FLAGS.has(subcommand) || subcommand === "help") {
    context.output.writeText(QUERY_HELP);
    return;
  }

  if (subcommand === "tools") {
    const parsed = parseQueryToolsArgs(args.slice(1));
    if (parsed.help) {
      context.output.writeText(QUERY_HELP);
      return;
    }
    try {
      const result = queryToolUseIndex(parsed.input, {
        env: context.env,
      });
      context.output.writeValue(result, (value) =>
        formatToolUseQueryResult(value, { revealedPreferenceFocus: parsed.revealedPreferenceFocus }),
      );
    } catch (error) {
      throw new ScoutCliError(error instanceof Error ? error.message : String(error));
    }
    return;
  }

  throw new ScoutCliError(`unknown query subcommand: ${subcommand} (expected: tools). Run \`scout query --help\`.`);
}

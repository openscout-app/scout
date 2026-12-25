import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { parseWhoCommandOptions } from "../options.ts";
import type { ScoutWhoEntry } from "../../lib/core/broker/directory.ts";

const HELP_FLAGS = new Set(["--help", "-h"]);
const DEFAULT_WHO_DISPLAY_LIMIT = 50;
const DEFAULT_WHO_OFFLINE_FALLBACK_LIMIT = 20;

export function selectWhoDisplayEntries(
  entries: ScoutWhoEntry[],
  options: { all?: boolean; limit?: number } = {},
): { entries: ScoutWhoEntry[]; omitted: number } {
  if (options.all) {
    const capped = options.limit !== undefined ? entries.slice(0, options.limit) : entries;
    return { entries: capped, omitted: Math.max(0, entries.length - capped.length) };
  }
  const relevant = entries.filter(
    (entry) =>
      entry.state !== "offline"
      || entry.registrationKind !== "broker"
      || Boolean(entry.roster)
      || Boolean(entry.aliases?.length),
  );
  const limit = options.limit ?? (relevant.length > 0 ? DEFAULT_WHO_DISPLAY_LIMIT : DEFAULT_WHO_OFFLINE_FALLBACK_LIMIT);
  const pool = relevant.length > 0 ? relevant : entries;
  const visible = pool.slice(0, limit);
  return { entries: visible, omitted: Math.max(0, entries.length - visible.length) };
}

export function renderWhoCommandHelp(): string {
  return [
    "Usage: scout who [--machine <name>] [--all] [--limit <n>] [--context-root <path>] [--json]",
    "",
    "List agents known to the broker for routing and discovery.",
    "By default, text output shows active, configured, and recently active agents (up to 50); pass --all or --limit <n> to include offline historical entries.",
    "Filter by node id, name, hostname, or a short name token (mini); all matching nodes are included.",
    "",
    "Use this before sending or asking when you need the exact target.",
    "Short handles like @hudson can be ambiguous; copy a qualified handle or agent id from discovery output when needed.",
    "Qualified handles can include harness and model selectors, such as @talkie#codex?5.5.",
    "",
    "Examples:",
    "  scout who",
    "  scout who --all",
    "  scout who --limit 25",
    "  scout who --json",
    "  scout who --machine mini",
    "  scout ask --to talkie#codex?5.5 \"status?\"",
  ].join("\n");
}

export async function runWhoCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.some((arg) => HELP_FLAGS.has(arg))) {
    context.output.writeText(renderWhoCommandHelp());
    return;
  }

  const options = parseWhoCommandOptions(args, defaultScoutContextDirectory(context));
  const [{ listScoutAgents }, { renderScoutAgentList }] = await Promise.all([
    import("../../lib/core/broker/directory.ts"),
    import("../../lib/ui/terminal/broker.ts"),
  ]);
  const entries = await listScoutAgents({ currentDirectory: options.currentDirectory, machine: options.machine });
  const jsonEntries = options.limit !== undefined ? entries.slice(0, options.limit) : entries;
  context.output.writeValue(jsonEntries, () => {
    const selected = selectWhoDisplayEntries(entries, { all: options.all, limit: options.limit });
    const rendered = renderScoutAgentList(selected.entries, { groupByMachine: Boolean(options.machine) });
    if (selected.omitted <= 0) return rendered;
    const noun = selected.omitted === 1 ? "agent" : "agents";
    return `${rendered}\n\n... and ${selected.omitted} offline/historical ${noun} omitted. Run \`scout who --all\` (or \`--limit <n>\`, \`--machine <name>\`) to list all.`;
  });
}

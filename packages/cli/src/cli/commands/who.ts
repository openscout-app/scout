import { SESSION_ACTIVE_HORIZON_MS, WHO_DEFAULT_PAGE_LIMIT } from "@openscout/runtime/config";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { parseWhoCommandOptions } from "../options.ts";
import type { ScoutWhoEntry } from "../../lib/core/broker/directory.ts";

const HELP_FLAGS = new Set(["--help", "-h"]);
const DEFAULT_WHO_OFFLINE_FALLBACK_LIMIT = 20;

function isWithinActiveHorizon(lastSeenSec: number | null, nowSec: number): boolean {
  if (lastSeenSec === null || !Number.isFinite(lastSeenSec) || lastSeenSec <= 0) return false;
  return nowSec - lastSeenSec <= Math.floor(SESSION_ACTIVE_HORIZON_MS / 1_000);
}

/**
 * Rank entries by Scout's opinionated live posture so active/waiting/recent
 * sessions always lead ahead of thousands of dormant week-old `"active"`-marked
 * historical registrations.
 */
function whoLivePostureRank(entry: ScoutWhoEntry, nowSec: number): number {
  const recent = isWithinActiveHorizon(entry.lastSeen, nowSec) || Boolean(entry.currentTask);
  if (entry.state === "waiting" && recent) return 0;
  if (entry.state === "active" && recent) return 1;
  if (entry.state === "idle" && recent) return 2;
  if (entry.state === "waiting") return 3;
  if (entry.state === "active") return 4;
  if (entry.state === "idle") return 5;
  if (entry.roster || entry.aliases?.length || entry.registrationKind !== "broker") return 6;
  return 7;
}

export function sortWhoEntriesByLivePosture(
  entries: readonly ScoutWhoEntry[],
  nowMs = Date.now(),
): ScoutWhoEntry[] {
  const nowSec = Math.floor(nowMs / 1_000);
  return [...entries].sort((lhs, rhs) => {
    const rankDelta = whoLivePostureRank(lhs, nowSec) - whoLivePostureRank(rhs, nowSec);
    if (rankDelta !== 0) return rankDelta;
    const lastSeenDelta = (rhs.lastSeen ?? -1) - (lhs.lastSeen ?? -1);
    if (lastSeenDelta !== 0) return lastSeenDelta;
    return lhs.agentId.localeCompare(rhs.agentId);
  });
}

export function selectWhoDisplayEntries(
  entries: ScoutWhoEntry[],
  options: { all?: boolean; limit?: number; nowMs?: number } = {},
): { entries: ScoutWhoEntry[]; omitted: number } {
  const ranked = sortWhoEntriesByLivePosture(entries, options.nowMs);
  if (options.all) {
    const capped = options.limit !== undefined ? ranked.slice(0, options.limit) : ranked;
    return { entries: capped, omitted: Math.max(0, ranked.length - capped.length) };
  }
  const relevant = ranked.filter(
    (entry) =>
      entry.state !== "offline"
      || entry.registrationKind !== "broker"
      || Boolean(entry.roster)
      || Boolean(entry.aliases?.length),
  );
  const limit = options.limit ?? (relevant.length > 0 ? WHO_DEFAULT_PAGE_LIMIT : DEFAULT_WHO_OFFLINE_FALLBACK_LIMIT);
  const pool = relevant.length > 0 ? relevant : ranked;
  const visible = pool.slice(0, limit);
  return { entries: visible, omitted: Math.max(0, ranked.length - visible.length) };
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
  const entries = sortWhoEntriesByLivePosture(
    await listScoutAgents({ currentDirectory: options.currentDirectory, machine: options.machine }),
  );
  const jsonEntries = options.limit !== undefined ? entries.slice(0, options.limit) : entries;
  context.output.writeValue(jsonEntries, () => {
    const selected = selectWhoDisplayEntries(entries, { all: options.all, limit: options.limit });
    const rendered = renderScoutAgentList(selected.entries, { groupByMachine: Boolean(options.machine) });
    if (selected.omitted <= 0) return rendered;
    const noun = selected.omitted === 1 ? "agent" : "agents";
    return `${rendered}\n\n... and ${selected.omitted} offline/historical ${noun} omitted. Run \`scout who --all\` (or \`--limit <n>\`, \`--machine <name>\`) to list all.`;
  });
}

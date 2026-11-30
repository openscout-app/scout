import { basename } from "node:path";
import type { ObservedSessionActivity, ObservedSessionRadar, ObservedSessionRadarRow } from "@openscout/protocol";

import { defaultScoutContextDirectory, type ScoutCommandContext } from "../context.ts";
import { parseRadarCommandOptions } from "../options.ts";
import { readObservedSessionRadar } from "../runtime-read.ts";

export const RADAR_HELP = `scout radar — live read-only fleet brief of observed sessions

Usage:
  scout radar [--on <machine>] [--project <path-or-name>] [--active] [--since <dur> | --all] [--limit <n>] [--json]

Options:
  --on <machine>      Read another machine in this mesh (aliases: --host, --machine)
  --project <value>   Filter by repository path or basename
  --active            Include only active or blocked sessions
  --since <dur>       Recency window for idle sessions (e.g. 30m, 2h, 24h, 7d; default 2h)
  --all               Include all observed sessions without a recency cutoff
  --limit <n>         Maximum rows to return (1-100, default 25)
  --json              Emit exact ObservedSessionRadar JSON

Default roll call shows working/blocked sessions, live harness processes, and
sessions touched in the last 2h.

Examples:
  scout radar
  scout radar --on archie
  scout radar --since 24h
  scout radar --all --limit 50
  scout radar --active
  scout radar --project . --limit 10
  scout radar --json`;

function oneLine(value: string | null | undefined, maxChars: number): string {
  const collapsed = (value ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return "-";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function formatCompactAgeSeconds(ageSeconds: number | null): string | null {
  if (ageSeconds === null || !Number.isFinite(ageSeconds) || ageSeconds < 0) return null;
  const whole = Math.floor(ageSeconds);
  if (whole < 60) return `${whole}s`;
  if (whole < 3_600) return `${Math.floor(whole / 60)}m`;
  if (whole < 86_400) return `${Math.floor(whole / 3_600)}h`;
  return `${Math.floor(whole / 86_400)}d`;
}

function formatStateCell(activity: ObservedSessionActivity, hasBlocker: boolean): string {
  const age = formatCompactAgeSeconds(activity.ageSeconds);
  const blockerSuffix = hasBlocker && activity.state !== "waiting_for_approval" ? " !" : "";
  return `${activity.state}${age ? ` (${age})` : ""}${blockerSuffix}`;
}

function formatSessionCell(row: ObservedSessionRadarRow, agentCounts: ReadonlyMap<string, number>): string {
  const agentLink = row.links.find((link) => link.kind === "agent");
  const useAgentHandle = Boolean(agentLink && (agentCounts.get(agentLink.id) ?? 0) === 1);
  const handle = useAgentHandle ? agentLink!.id : oneLine(row.identity.nativeSessionId, 36);
  return `${handle} (${row.identity.harness})`;
}

function formatRepoBranchCell(row: ObservedSessionRadarRow): string {
  const repo = row.repoName ?? (row.cwd ? basename(row.cwd) : null);
  if (!repo && !row.branch) return "-";
  if (repo && row.branch) return oneLine(`${repo}@${row.branch}`, 34);
  return oneLine(repo ?? row.branch, 34);
}

export function renderObservedSessionRadar(radar: ObservedSessionRadar): string {
  if (radar.sessions.length === 0) {
    if (radar.availability === "not_scanned") {
      return "No observed sessions yet (runtime session cache has not scanned).";
    }
    if (radar.availability === "unavailable") {
      return `Observed session radar unavailable on ${radar.nodeId}.`;
    }
    return `No matching observed sessions on ${radar.nodeId}.`;
  }

  const agentCounts = new Map<string, number>();
  for (const row of radar.sessions) {
    const agentLink = row.links.find((link) => link.kind === "agent");
    if (agentLink) {
      agentCounts.set(agentLink.id, (agentCounts.get(agentLink.id) ?? 0) + 1);
    }
  }

  const rows = radar.sessions.map((row) => ({
    state: formatStateCell(row.activity, row.hasBlocker),
    session: formatSessionCell(row, agentCounts),
    repoBranch: formatRepoBranchCell(row),
    headline: oneLine(row.headline ?? row.title, 56),
    files: String(row.changedFileCount),
  }));

  const stateWidth = Math.max("STATE".length, ...rows.map((row) => row.state.length));
  const sessionWidth = Math.max("SESSION".length, ...rows.map((row) => row.session.length));
  const repoWidth = Math.max("REPO@BRANCH".length, ...rows.map((row) => row.repoBranch.length));
  const headlineWidth = Math.max("HEADLINE".length, ...rows.map((row) => row.headline.length));

  const lines = [
    [
      "STATE".padEnd(stateWidth),
      "SESSION".padEnd(sessionWidth),
      "REPO@BRANCH".padEnd(repoWidth),
      "HEADLINE".padEnd(headlineWidth),
      "FILES",
    ].join("  "),
  ];

  for (const row of rows) {
    lines.push(
      [
        row.state.padEnd(stateWidth),
        row.session.padEnd(sessionWidth),
        row.repoBranch.padEnd(repoWidth),
        row.headline.padEnd(headlineWidth),
        row.files,
      ].join("  "),
    );
  }

  const availabilityNote = radar.availability !== "available" ? ` (${radar.availability})` : "";
  if (radar.truncated) {
    lines.push(`… showing ${radar.sessions.length} of ${radar.totalMatched} sessions on ${radar.nodeId}${availabilityNote}`);
  } else {
    lines.push(`${radar.sessions.length} session${radar.sessions.length === 1 ? "" : "s"} on ${radar.nodeId}${availabilityNote}`);
  }

  return lines.join("\n");
}

export async function runRadarCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    context.output.writeText(RADAR_HELP);
    return;
  }

  const options = parseRadarCommandOptions(args, defaultScoutContextDirectory(context));
  const radar = await readObservedSessionRadar(context, {
    on: options.on,
    project: options.project,
    activeOnly: options.activeOnly,
    all: options.all,
    maxAgeSeconds: options.maxAgeSeconds,
    limit: options.limit,
  });

  if (options.json && context.output.mode !== "json") {
    context.output.writeText(JSON.stringify(radar, null, 2));
    return;
  }
  context.output.writeValue(radar, renderObservedSessionRadar);
}

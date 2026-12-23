import { radarDeliveryLabel } from "../../lib/radar-delivery.ts";
import { basename } from "node:path";
import type {
  ObservedSessionActivity,
  ObservedSessionFleetFinishedGroup,
  ObservedSessionFleetRadar,
  ObservedSessionFleetSession,
  ObservedSessionRadar,
  ObservedSessionRadarRow,
} from "@openscout/protocol";

import { renderMeshFix } from "../../lib/core/mesh/overview.ts";
import { ALL_HOSTS_RADAR_DEFAULT_LIMIT, describePartialRadarSources } from "../../lib/core/mesh/session-brief.ts";
import { defaultScoutContextDirectory, type ScoutCommandContext } from "../context.ts";
import { INTERPRET_HELP, INTERPRET_USAGE, writeFacts, type Interpreter } from "../interpret.ts";
import { parseRadarCommandOptions } from "../options.ts";
import {
  readObservedSessionFleetRadar,
  readObservedSessionRadar,
  type ReadObservedSessionFleetRadarOptions,
  type ReadObservedSessionRadarOptions,
} from "../../lib/core/runtime-read.ts";

export const RADAR_HELP = `scout radar — live read-only fleet brief of observed sessions

Usage:
  scout radar [--on <machine> | --all-hosts] [--project <path-or-name>] [--query <text>] [--model <name>] [--active] [--since <dur> | --all] [--limit <n>] [--json] ${INTERPRET_USAGE}

Options:
  --on <machine>      Read another machine in this mesh (aliases: --host, --machine)
  --all-hosts         Read every visible mesh machine live in one call (short limit per machine,
                      grouped into waiting on the operator, working now, recently finished, and can't see)
  --project <value>   Filter by repository path, basename, or cross-repo touched worktree
  --query <text>      Filter and rank by topic, file path, milestone, or agent/subagent attribution
  --model <name>      Filter by recorded model substring (e.g. astra, opus, sonnet)
  --active            Include only active or blocked sessions
  --since <dur>       Recency window for idle sessions (e.g. 30m, 2h, 24h, 7d; default 2h)
  --all               Include all observed sessions without a recency cutoff
  --limit <n>         Maximum rows per machine (1-100, default 25 single-host or ${ALL_HOSTS_RADAR_DEFAULT_LIMIT} with --all-hosts)
  --json              Emit exact ObservedSessionRadar (or ObservedSessionFleetRadar) JSON

${INTERPRET_HELP}

The default view shows working/blocked sessions, live harness processes, and
sessions touched in the last 2h.

Examples:
  scout radar
  scout radar --all-hosts
  scout radar --on archie
  scout radar --since 24h
  scout radar --all --limit 50
  scout radar --active
  scout radar --project . --limit 10
  scout radar --json
  scout radar --all-hosts --interpret tlm`;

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
  const handle = oneLine(useAgentHandle ? agentLink!.id : row.identity.nativeSessionId, 36);
  return `${handle} (${oneLine(row.identity.harness, 40)})`;
}

function formatRepoBranchCell(row: ObservedSessionRadarRow): string {
  const repo = row.repoName ?? (row.cwd ? basename(row.cwd) : null);
  if (!repo && !row.branch) return "-";
  if (repo && row.branch) return oneLine(`${repo}@${row.branch}`, 34);
  return oneLine(repo ?? row.branch, 34);
}

function formatAvailabilityNote(radar: ObservedSessionRadar): string {
  if (radar.availability === "available") return "";
  if (radar.availability === "partial") {
    const missing = describePartialRadarSources(radar);
    return missing.length > 0 ? ` (partial: missing ${missing.join(", ")})` : " (partial)";
  }
  return ` (${radar.availability})`;
}

export function renderObservedSessionRadar(radar: ObservedSessionRadar): string {
  if (radar.sessions.length === 0) {
    if (radar.availability === "not_scanned") {
      return "No observed sessions yet (runtime session cache has not scanned).";
    }
    if (radar.availability === "unavailable") {
      const missing = describePartialRadarSources(radar);
      const detail = missing.length > 0 ? ` (${missing.join(", ")})` : "";
      return `Observed session radar unavailable on ${radar.nodeId}${detail}.`;
    }
    return `No matching observed sessions on ${radar.nodeId}${formatAvailabilityNote(radar)}.`;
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
    delivery: radarDeliveryLabel(row.delivery),
    files: String(row.changedFileCount),
  }));

  const hasDelivery = rows.some(row => row.delivery);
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
      ...(hasDelivery ? ["DELIVERY"] : []),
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
        ...(hasDelivery ? [row.delivery ?? "—"] : []),
      ].join("  "),
    );
  }

  const availabilityNote = formatAvailabilityNote(radar);
  if (radar.truncated) {
    lines.push(`… showing ${radar.sessions.length} of ${radar.totalMatched} sessions on ${radar.nodeId}${availabilityNote}`);
  } else {
    lines.push(`${radar.sessions.length} session${radar.sessions.length === 1 ? "" : "s"} on ${radar.nodeId}${availabilityNote}`);
  }

  return lines.join("\n");
}

function formatHostLabel(host: string, local: boolean): string {
  const name = oneLine(host, 80);
  return local ? `${name} (this machine)` : name;
}

function formatFleetRepo(session: Pick<ObservedSessionFleetSession, "repoName" | "branch" | "cwd">): string {
  const repo = session.repoName ?? (session.cwd ? basename(session.cwd) : null);
  if (!repo && !session.branch) return "-";
  return oneLine(repo && session.branch ? `${repo}@${session.branch}` : repo ?? session.branch, 120);
}

function formatFleetFiles(session: ObservedSessionFleetSession): string {
  if (session.files.length > 0) {
    const shown = session.files.slice(0, 5).map((file) => oneLine(file, 160));
    const total = Math.max(session.files.length, session.changedFileCount);
    const extra = total - shown.length;
    return `${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`;
  }
  if (session.changedFileCount > 0) {
    return `${session.changedFileCount} changed file${session.changedFileCount === 1 ? "" : "s"}`;
  }
  return "none";
}

function formatFleetFinishedSummary(session: ObservedSessionFleetSession): string {
  const age = formatCompactAgeSeconds(session.activity.ageSeconds);
  const stateTag = session.activity.state === "errored"
    ? " [errored]"
    : session.activity.state === "unknown"
      ? " [unknown]"
      : "";
  const detail = session.activity.state === "errored" && session.blockers[0]
    ? session.blockers[0]
    : (session.headline ?? session.goal ?? session.title);
  const tail = detail ? ` — ${oneLine(detail, 110)}` : "";
  return `${age ? `${age}` : "-"}${stateTag}${tail}`;
}

function renderFinishedGroup(group: ObservedSessionFleetFinishedGroup): string[] {
  const lines: string[] = [];
  if (group.session) {
    const s = group.session;
    const repo = formatFleetRepo(s);
    const repoPart = repo !== "-" ? ` · ${repo}` : "";
    lines.push(
      `  ${formatHostLabel(s.host, s.local)} · ${oneLine(s.handle, 36)} (${oneLine(s.identity.harness, 40)})${repoPart}${s.delivery ? " · " + radarDeliveryLabel(s.delivery) : ""} · ${formatFleetFinishedSummary(s)}`,
    );
  } else if (group.parent) {
    const p = group.parent;
    const repo = formatFleetRepo({ repoName: p.repoName, branch: p.branch, cwd: null });
    const repoPart = repo !== "-" ? ` · ${repo}` : "";
    const stateNote = p.state === "unseen" ? "outside scan" : p.state;
    lines.push(
      `  ${formatHostLabel(p.host, p.local)} · parent ${oneLine(p.handle, 36)} (${oneLine(p.harness, 40)}, ${stateNote})${repoPart}`,
    );
  }
  for (const sub of group.subagents) {
    lines.push(
      `    ↳ ${oneLine(sub.handle, 36)} (${oneLine(sub.identity.harness, 40)}) · ${formatFleetFinishedSummary(sub)}`,
    );
  }
  return lines;
}

export function renderObservedSessionFleetRadar(fleet: ObservedSessionFleetRadar): string {
  const sections: string[] = [];

  if (fleet.waitingOnOperator.length === 0) {
    sections.push("Waiting on the operator: none");
  } else {
    const lines = [`Waiting on the operator (${fleet.waitingOnOperator.length}):`];
    for (const s of fleet.waitingOnOperator) {
      const repo = formatFleetRepo(s);
      const age = formatCompactAgeSeconds(s.activity.ageSeconds);
      const parts = [
        formatHostLabel(s.host, s.local),
        `${oneLine(s.handle, 36)} (${oneLine(s.identity.harness, 40)})`,
        ...(repo !== "-" ? [repo] : []),
        ...(s.delivery ? [radarDeliveryLabel(s.delivery)] : []),
        ...(age ? [age] : []),
        ...(s.parentSessionId ? [`subagent of ${oneLine(s.parentSessionId, 28)}`] : []),
      ];
      lines.push(`  ${parts.join(" · ")}`);
      lines.push(`    approval: ${oneLine(s.approval ?? s.blockers[0] ?? s.headline ?? "Waiting for operator approval", 180)}`);
    }
    sections.push(lines.join("\n"));
  }

  if (fleet.workingNow.length === 0) {
    sections.push("Working now: none");
  } else {
    const lines = [`Working now (${fleet.workingNow.length}):`];
    for (const s of fleet.workingNow) {
      const age = formatCompactAgeSeconds(s.activity.ageSeconds);
      const parts = [
        formatHostLabel(s.host, s.local),
        `${oneLine(s.handle, 36)} (${oneLine(s.identity.harness, 40)})`,
        ...(s.delivery ? [radarDeliveryLabel(s.delivery)] : []),
        ...(age ? [age] : []),
        ...(s.activity.activeTool ? [`tool ${oneLine(s.activity.activeTool, 60)}`] : []),
        ...(s.parentSessionId ? [`subagent of ${oneLine(s.parentSessionId, 28)}`] : []),
      ];
      lines.push(`  ${parts.join(" · ")}`);
      lines.push(`    goal:  ${oneLine(s.goal ?? s.headline ?? s.title, 140)}`);
      lines.push(`    repo:  ${formatFleetRepo(s)}`);
      lines.push(`    files: ${formatFleetFiles(s)}`);
    }
    sections.push(lines.join("\n"));
  }

  const finishedCount = fleet.recentlyFinished.reduce(
    (sum, group) => sum + (group.session ? 1 : 0) + group.subagents.length,
    0,
  );
  if (finishedCount === 0) {
    sections.push("Recently finished: none");
  } else {
    const lines = [`Recently finished (${finishedCount}):`];
    for (const group of fleet.recentlyFinished) {
      lines.push(...renderFinishedGroup(group));
    }
    sections.push(lines.join("\n"));
  }

  if (fleet.cantSee.length === 0) {
    sections.push("Can't see: none");
  } else {
    const lines = [`Can't see (${fleet.cantSee.length}):`];
    for (const item of fleet.cantSee) {
      const fixText = renderMeshFix({ next: item.fix, fixOn: item.fixOn, then: item.then });
      lines.push(`  ${formatHostLabel(item.host, item.local)}: ${oneLine(item.why, 400)} · fix: ${fixText}`);
    }
    sections.push(lines.join("\n"));
  }

  const machineCount = fleet.machines.length;
  sections.push(
    `Scanned ${machineCount} machine${machineCount === 1 ? "" : "s"} live (limit ${fleet.perMachineLimit}/machine).`,
  );

  return sections.join("\n\n");
}

const RADAR_INTERPRET = {
  subject: "Scout radar status",
  defaultQuestion: "what is stuck, which sessions overlap, and what needs a decision from the operator?",
};

export async function runRadarCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: {
    readRadar?: (ctx: ScoutCommandContext, opts: ReadObservedSessionRadarOptions) => Promise<ObservedSessionRadar>;
    readFleetRadar?: (ctx: ScoutCommandContext, opts: ReadObservedSessionFleetRadarOptions) => Promise<ObservedSessionFleetRadar>;
    interpret?: Interpreter;
  } = {},
): Promise<void> {
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    context.output.writeText(RADAR_HELP);
    return;
  }

  const options = parseRadarCommandOptions(args, defaultScoutContextDirectory(context));
  if (options.allHosts) {
    const fleet = await (deps.readFleetRadar ?? readObservedSessionFleetRadar)(context, {
      project: options.project,
      query: options.query,
      model: options.model,
      activeOnly: options.activeOnly,
      all: options.all,
      maxAgeSeconds: options.maxAgeSeconds,
      limit: options.limit,
    });
    await writeFacts(context, {
      ...RADAR_INTERPRET,
      facts: fleet,
      render: renderObservedSessionFleetRadar,
      json: options.json,
      options,
      interpreter: deps.interpret,
    });
    return;
  }

  const radar = await (deps.readRadar ?? readObservedSessionRadar)(context, {
    on: options.on,
    project: options.project,
    query: options.query,
    model: options.model,
    activeOnly: options.activeOnly,
    all: options.all,
    maxAgeSeconds: options.maxAgeSeconds,
    limit: options.limit,
  });

  await writeFacts(context, {
    ...RADAR_INTERPRET,
    facts: radar,
    render: renderObservedSessionRadar,
    json: options.json,
    options,
    interpreter: deps.interpret,
  });
}

import { radarDeliveryLabel } from "../lib/radar-delivery.ts";
/**
 * The text `session_radar` returns over MCP for one machine.
 *
 * Text-only hosts (Claude Code) show this and nothing else, so it stands on
 * its own: sessions grouped by what they need, each with the exact ref that
 * `session_peek` takes. The CLI's `scout radar` keeps its column table.
 */
import { basename } from "node:path";
import type { ObservedSessionRadar, ObservedSessionRadarRow } from "@openscout/protocol";
import { formatCompactAgeSeconds } from "../lib/ui/terminal/radar.ts";
import { describePartialRadarSources } from "../lib/core/mesh/session-brief.ts";

function oneLine(value: string | null | undefined, maxChars: number): string | null {
  const collapsed = (value ?? "").replace(/\s+/gu, " ").trim();
  if (!collapsed) return null;
  return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

/** The exact `<nodeId>/<harness>/<nativeSessionId>` ref that `session_peek` takes. */
export function sessionRadarRef(row: Pick<ObservedSessionRadarRow, "identity">): string {
  return `${row.identity.nodeId}/${row.identity.harness}/${row.identity.nativeSessionId}`;
}

function repoAt(row: ObservedSessionRadarRow): string | null {
  const repo = row.repoName ?? (row.cwd ? basename(row.cwd) : null);
  if (repo && row.branch) return oneLine(`${repo}@${row.branch}`, 60);
  return oneLine(repo ?? row.branch, 60);
}

/** Agent handles that name exactly one session here, so they can stand in for it. */
function agentHandles(radar: ObservedSessionRadar): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const row of radar.sessions) {
    const agent = row.links.find((link) => link.kind === "agent");
    if (agent) counts.set(agent.id, (counts.get(agent.id) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count === 1).map(([id]) => id));
}

/** `tlm (codex)` when the session has an agent handle of its own, else the harness. */
function who(row: ObservedSessionRadarRow, uniqueAgents: ReadonlySet<string>): string | null {
  const harness = oneLine(row.identity.harness, 40);
  const agent = row.links.find((link) => link.kind === "agent" && uniqueAgents.has(link.id));
  return agent ? `${oneLine(agent.id, 36)} (${harness})` : harness;
}

function summary(row: ObservedSessionRadarRow, agents: ReadonlySet<string>, extra: Array<string | null> = []): string {
  const title = oneLine(row.headline ?? row.title ?? row.goal, 100) ?? oneLine(row.identity.nativeSessionId, 36) ?? "session";
  const parts = [
    who(row, agents),
    radarDeliveryLabel(row.delivery),
    repoAt(row),
    formatCompactAgeSeconds(row.activity.ageSeconds),
    ...extra,
    row.parentSessionId ? "subagent" : null,
  ].filter((part): part is string => Boolean(part));
  return `${title} — ${parts.join(" · ")}`;
}

function needsYou(row: ObservedSessionRadarRow): boolean {
  return row.activity.state === "waiting_for_approval";
}

export function renderSessionRadarText(radar: ObservedSessionRadar): string {
  const need = radar.sessions.filter(needsYou);
  const working = radar.sessions.filter((row) => !needsYou(row) && row.activity.state === "working");
  const errored = radar.sessions.filter((row) => row.activity.state === "errored");
  const rest = radar.sessions.filter((row) => !needsYou(row) && row.activity.state !== "working" && row.activity.state !== "errored");
  const lines: string[] = [`Scout Radar · ${radar.nodeId}`];
  const agents = agentHandles(radar);

  if (need.length) {
    lines.push("", `Needs you (${need.length})`);
    for (const row of need) {
      lines.push(`  ${summary(row, agents)}`);
      const ask = oneLine(row.blockers?.[0], 200);
      if (ask) lines.push(`    waiting for: ${ask}`);
      lines.push(`    ref: ${sessionRadarRef(row)}`);
    }
  }
  if (working.length) {
    lines.push("", `Working (${working.length})`);
    for (const row of working) {
      const files = row.changedFileCount > 0 ? `${row.changedFileCount} changed file${row.changedFileCount === 1 ? "" : "s"}` : null;
      lines.push(`  ${summary(row, agents, [files])}`, `    ref: ${sessionRadarRef(row)}`);
    }
  }
  if (errored.length) {
    lines.push("", `Errored (${errored.length})`);
    for (const row of errored) {
      lines.push(`  ${summary(row, agents)}`);
      const why = oneLine(row.blockers?.[0], 200);
      if (why) lines.push(`    error: ${why}`);
      lines.push(`    ref: ${sessionRadarRef(row)}`);
    }
  }
  if (rest.length) {
    lines.push("", `Idle (${rest.length})`);
    for (const row of rest) lines.push(`  ${summary(row, agents)} · ref ${sessionRadarRef(row)}`);
  }

  if (!radar.sessions.length) {
    lines.push(
      "",
      radar.availability === "not_scanned"
        ? "No sessions yet: Scout has not scanned this machine's harnesses."
        : radar.availability === "unavailable"
          ? "Scout could not read sessions on this machine."
          : "No sessions in this window. Nothing needs you.",
    );
  } else if (!need.length) {
    lines.push("", "Nothing needs you.");
  }

  const notes: string[] = [];
  if (radar.truncated) notes.push(`Showing ${radar.sessions.length} of ${radar.totalMatched} sessions.`);
  if (radar.availability === "partial" || radar.availability === "unavailable") {
    const missing = describePartialRadarSources(radar);
    if (missing.length) notes.push(`Not read: ${missing.join(", ")}.`);
  }
  if (radar.sessions.length) notes.push("Pass a ref to session_peek for a read-only brief.");
  if (notes.length) lines.push("", ...notes);
  return lines.join("\n");
}

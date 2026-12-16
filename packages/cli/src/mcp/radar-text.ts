/**
 * The text `session_radar` returns over MCP for one machine.
 *
 * Text-only hosts (Claude Code) show this and nothing else, so it stands on
 * its own: sessions grouped by what they need, each with the exact ref that
 * `session_peek` takes. The CLI's `scout radar` keeps its column table.
 */
import { basename } from "node:path";
import type { ObservedSessionRadar, ObservedSessionRadarRow } from "@openscout/protocol";
import { formatCompactAgeSeconds } from "../cli/commands/radar.ts";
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

function summary(row: ObservedSessionRadarRow, extra: Array<string | null> = []): string {
  const title = oneLine(row.headline ?? row.title ?? row.goal, 100) ?? oneLine(row.identity.nativeSessionId, 36) ?? "session";
  const parts = [
    oneLine(row.identity.harness, 40),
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

  if (need.length) {
    lines.push("", `Needs you (${need.length})`);
    for (const row of need) {
      lines.push(`  ${summary(row)}`);
      const ask = oneLine(row.blockers?.[0], 200);
      if (ask) lines.push(`    waiting for: ${ask}`);
      lines.push(`    ref: ${sessionRadarRef(row)}`);
    }
  }
  if (working.length) {
    lines.push("", `Working (${working.length})`);
    for (const row of working) {
      const files = row.changedFileCount > 0 ? `${row.changedFileCount} changed file${row.changedFileCount === 1 ? "" : "s"}` : null;
      lines.push(`  ${summary(row, [files])}`, `    ref: ${sessionRadarRef(row)}`);
    }
  }
  if (errored.length) {
    lines.push("", `Errored (${errored.length})`);
    for (const row of errored) {
      lines.push(`  ${summary(row)}`);
      const why = oneLine(row.blockers?.[0], 200);
      if (why) lines.push(`    error: ${why}`);
      lines.push(`    ref: ${sessionRadarRef(row)}`);
    }
  }
  if (rest.length) {
    lines.push("", `Idle (${rest.length})`);
    for (const row of rest) lines.push(`  ${summary(row)} · ref ${sessionRadarRef(row)}`);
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

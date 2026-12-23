import {
  OBSERVED_SESSION_BRIEF_LIMITS,
  type ObservedSessionActionSummary,
  type ObservedSessionBrief,
} from "@openscout/protocol";

import { formatCompactAgeSeconds } from "./radar.ts";

function oneLine(value: string | null | undefined, maxChars: number): string {
  const collapsed = (value ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function formatBriefIdentity(brief: ObservedSessionBrief): string {
  return `${brief.identity.nodeId}/${brief.identity.harness}/${brief.identity.nativeSessionId}`;
}

function formatWorkspaceSummary(brief: ObservedSessionBrief): string {
  const { workspace } = brief;
  if (!workspace.available) {
    return `${brief.cwd ?? "(unknown)"} · git unavailable`;
  }
  const repoBranch = `${workspace.repoName ?? "(repo)"}@${workspace.branch ?? "detached"}`;
  const commit = workspace.headCommit ? ` (${workspace.headCommit})` : "";
  const syncParts: string[] = [];
  if (typeof workspace.ahead === "number" && workspace.ahead > 0) syncParts.push(`+${workspace.ahead}`);
  if (typeof workspace.behind === "number" && workspace.behind > 0) syncParts.push(`-${workspace.behind}`);
  const sync = syncParts.length > 0 ? ` [${syncParts.join("/")}]` : "";
  return `${repoBranch}${commit}${sync} · ${workspace.changedCount} dirty`;
}

function formatActionLine(action: ObservedSessionActionSummary): string {
  const statusLabel = action.status === "completed" ? "ok" : action.status;
  const target = action.target ? ` ${oneLine(action.target, 84)}` : "";
  return `  [${statusLabel}] ${action.tool}${target}`;
}

/**
 * Render the brief as plain text. `transcriptHint` adds the command that shows
 * the full recent transcript; pass it only when the session is on this machine,
 * because `scout tail` reads the local firehose.
 */
export function renderObservedSessionBrief(
  brief: ObservedSessionBrief,
  options: { transcriptHint?: boolean } = {},
): string {
  const agentLinks = brief.links
    .filter((link) => link.kind === "agent")
    .map((link) => link.id)
    .join(", ");
  const titleSuffix = brief.title ? ` — ${oneLine(brief.title, 64)}` : "";
  const age = formatCompactAgeSeconds(brief.activity.ageSeconds);
  const stateParts = [
    brief.activity.state,
    ...(age ? [age] : []),
    ...(brief.activity.activeTool ? [`tool ${brief.activity.activeTool}`] : []),
    ...(brief.coverage.headTailTruncated ? ["head+tail window"] : []),
  ];

  const lines: string[] = [
    `session:  ${formatBriefIdentity(brief)}${agentLinks ? ` (${agentLinks})` : ""}${titleSuffix}`,
    ...(brief.model ? [`model:    ${oneLine(brief.model, OBSERVED_SESSION_BRIEF_LIMITS.modelChars)}`] : []),
    `state:    ${stateParts.join(" · ")}`,
    `repo:     ${formatWorkspaceSummary(brief)}`,
  ];

  if (brief.workspace.dirtyFiles.length > 0) {
    const shownDirty = brief.workspace.dirtyFiles.slice(0, 4);
    const remainingDirty = Math.max(0, brief.workspace.changedCount - shownDirty.length);
    lines.push(
      `dirty:    ${shownDirty.join(", ")}${remainingDirty > 0 ? ` (+${remainingDirty} more)` : ""}`,
    );
  } else if (brief.touchedFiles.length > 0) {
    const shownTouched = brief.touchedFiles.slice(0, 4);
    const remainingTouched = Math.max(0, brief.touchedFiles.length - shownTouched.length);
    lines.push(
      `touched:  ${shownTouched.map((file) => `${file.path}${file.state === "modified" ? "*" : ""}`).join(", ")}${remainingTouched > 0 ? ` (+${remainingTouched} more)` : ""}`,
    );
  }

  lines.push(`goal:     ${brief.goal ? oneLine(brief.goal, 120) : "(none)"}`);
  lines.push(`intent:   ${brief.latestIntent ? oneLine(brief.latestIntent, OBSERVED_SESSION_BRIEF_LIMITS.intentChars) : "(none)"}`);

  const shownActions = brief.recentActions.slice(-5);
  if (shownActions.length === 0) {
    lines.push("actions:  none");
  } else {
    lines.push(`actions:  last ${shownActions.length} of ${brief.recentActions.length}`);
    for (const action of shownActions) {
      lines.push(formatActionLine(action));
    }
  }

  if (brief.blockers.length === 0) {
    lines.push("blockers: none");
  } else {
    const shownBlockers = brief.blockers.slice(0, 4);
    lines.push(`blockers: ${brief.blockers.length}`);
    for (const blocker of shownBlockers) {
      lines.push(`  ! ${oneLine(blocker, 120)}`);
    }
  }

  if (options.transcriptHint && /^[A-Za-z0-9._:-]+$/u.test(brief.identity.nativeSessionId)) {
    lines.push(`more:     scout tail --session ${brief.identity.nativeSessionId} --transcripts --once`);
  }

  return lines.join("\n");
}

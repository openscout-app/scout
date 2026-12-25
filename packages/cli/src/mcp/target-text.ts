/** Target labels and the text about them. Kept apart from agent-directory.ts, which loads the directory. */
import type * as z from "zod/v4";
import type { ObservedSessionRadarRow } from "@openscout/protocol";
import { LOCAL_AGENT_HARNESS_VALUES, type startSuggestionSchema } from "./schemas.ts";

export const AGENT_CANDIDATE_LIMIT = 50;

export type ScoutMcpStartSuggestion = z.infer<typeof startSuggestionSchema>;

export function parseStartTargetLabel(
  targetLabel: string | null | undefined,
): {
  agentName: string | null;
  harness: (typeof LOCAL_AGENT_HARNESS_VALUES)[number] | null;
  model: string | null;
} {
  const rawLabel = targetLabel?.trim();
  if (!rawLabel) {
    return { agentName: null, harness: null, model: null };
  }

  const label = rawLabel.replace(/^@+/, "");
  const harnessMatch = label.match(/(?:#|harness:)(claude|codex|cursor|antigravity|devin|grok|kimi|opencode|pi)\b/i);
  const shorthandModelMatch = label.match(/\?([^#\s.]+)/);
  const qualifiedModelMatch = label.match(/(?:^|\.)model:([^#?\s.]+)/i);
  const base = label
    .split("?")[0]
    ?.split("#")[0]
    ?.replace(/\.harness:.*/i, "")
    ?? "";
  const agentName = base.split(".")[0]?.trim() || null;
  const harnessValue = harnessMatch?.[1]?.toLowerCase();
  const harness = LOCAL_AGENT_HARNESS_VALUES.find((value) => value === harnessValue) ?? null;
  const model =
    shorthandModelMatch?.[1]?.trim()
    || qualifiedModelMatch?.[1]?.trim()
    || null;

  return { agentName, harness, model };
}

export function renderStartSuggestionText(
  startSuggestion: ScoutMcpStartSuggestion | null | undefined,
): string {
  if (!startSuggestion) {
    return "";
  }
  const args = [
    startSuggestion.agentName
      ? `agentName="${startSuggestion.agentName}"`
      : null,
    startSuggestion.harness ? `harness="${startSuggestion.harness}"` : null,
    startSuggestion.model ? `model="${startSuggestion.model}"` : null,
    `projectPath="${startSuggestion.projectPath}"`,
  ].filter(Boolean);
  return ` If this should be a new session, call agent_start with ${args.join(", ")} and then retry using the returned exactTargetAgentId.`;
}

export function renderExactTargetNoStartSuggestionText(
  targetDiagnostic: Record<string, unknown> | null | undefined,
): string {
  const diagnosticKind = typeof targetDiagnostic?.kind === "string"
    ? targetDiagnostic.kind
    : "";
  if (
    diagnosticKind !== "exact_target_id_unresolved" &&
    diagnosticKind !== "exact_target_ids_unresolved"
  ) {
    return "";
  }
  return " Exact targetAgentId paths cannot infer agent_start arguments; use agent_search to pick an existing agent, or call agent_start with a targetLabel/agentName/harness/model and retry with the returned exactTargetAgentId.";
}

export function renderUnroutedTargetSummary(input: {
  kind: "Message" | "Ask";
  target: string;
  targetDiagnostic?: Record<string, unknown> | null;
  startSuggestion?: ScoutMcpStartSuggestion | null;
}): string {
  const diagnosticKind = typeof input.targetDiagnostic?.kind === "string"
    ? input.targetDiagnostic.kind
    : "";
  if (diagnosticKind === "target_constraint_mismatch") {
    return `${input.kind} was not sent; target constraints did not match any resolved agent: ${input.target}.${renderStartSuggestionText(input.startSuggestion)}`;
  }
  if (diagnosticKind === "target_constraint_ambiguous") {
    return `${input.kind} was not sent; target constraints matched multiple agents: ${input.target}.${renderStartSuggestionText(input.startSuggestion)}`;
  }
  return `${input.kind} was not sent; unresolved target: ${input.target}.${renderStartSuggestionText(input.startSuggestion)}${renderExactTargetNoStartSuggestionText(input.targetDiagnostic)}`;
}

export function buildExactTargetIdsDiagnostic(
  targetAgentIds: string[],
): Record<string, unknown> | null {
  const unresolvedTargetIds = [
    ...new Set(targetAgentIds.map((value) => value.trim()).filter(Boolean)),
  ];
  if (unresolvedTargetIds.length === 0) {
    return null;
  }
  return {
    kind: unresolvedTargetIds.length === 1
      ? "exact_target_id_unresolved"
      : "exact_target_ids_unresolved",
    unresolvedTargetIds,
    startSuggestionAvailable: false,
    detail:
      "Exact targetAgentId routing does not include enough label information to infer safe agent_start arguments.",
  };
}

export function metadataStringValue(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

/** The exact `<nodeId>/<harness>/<nativeSessionId>` ref that `session_peek` takes. */
export function sessionRadarRef(row: Pick<ObservedSessionRadarRow, "identity">): string {
  return `${row.identity.nodeId}/${row.identity.harness}/${row.identity.nativeSessionId}`;
}

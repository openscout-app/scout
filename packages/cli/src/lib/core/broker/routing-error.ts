import type { ScoutMessagePostResult } from "./service.ts";

function renderTargetLabel(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) {
    return "";
  }
  if (
    trimmed.startsWith("@")
    || /^(?:ref|session|target|target-handle|target_handle|channel):/i.test(trimmed)
    || /^broadcast$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return `@${trimmed}`;
}

function renderAmbiguousCandidate(label: string): string {
  const rendered = renderTargetLabel(label);
  return rendered || label.trim();
}

export function formatScoutRoutingError(
  result: Pick<ScoutMessagePostResult, "targetDiagnostic" | "unresolvedTargets">,
): string {
  const diagnostic = result.targetDiagnostic;
  if (diagnostic?.state === "unknown") {
    return `there is no ${renderTargetLabel(diagnostic.agentId)}; nothing was sent.`;
  }
  if (diagnostic?.state === "ambiguous") {
    const renderedCandidates = diagnostic.candidates
      .map((candidate) => renderAmbiguousCandidate(candidate.label || candidate.agentId))
      .filter((label) => label.length > 0);
    if (renderedCandidates.length > 0) {
      return `target ${renderTargetLabel(result.unresolvedTargets[0] ?? "")} matches multiple agents: ${renderedCandidates.join(", ")}. Re-run with the fully qualified form (e.g. \`scout ask --to ${renderedCandidates[0]} "..."\`).`;
    }
    if (diagnostic.detail) {
      return `${diagnostic.detail} Nothing was sent.`;
    }
    return `target ${renderTargetLabel(result.unresolvedTargets[0] ?? "")} matches multiple agents; nothing was sent. Re-run with a fully qualified @handle to disambiguate.`;
  }
  if (diagnostic?.state === "unavailable") {
    const runtime = diagnostic.transport ? ` (${diagnostic.transport})` : "";
    const wakePolicy = diagnostic.wakePolicy ? ` [wake:${diagnostic.wakePolicy}]` : "";
    return `target ${renderTargetLabel(result.unresolvedTargets[0] ?? diagnostic.agentId)} is known but currently unavailable${runtime}${wakePolicy}; nothing was sent. ${diagnostic.detail}`;
  }
  if (diagnostic?.state === "invalid" || diagnostic?.state === "missing") {
    return `${diagnostic.detail}; nothing was sent.`;
  }

  const rendered = result.unresolvedTargets
    .map(renderTargetLabel)
    .filter((label) => label.length > 0);
  if (rendered.length === 1) {
    return `target ${rendered[0]} is not uniquely routable; nothing was sent.`;
  }
  return `targets ${rendered.join(", ")} are not uniquely routable; nothing was sent.`;
}

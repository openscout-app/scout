import type { WorkVerification } from "@openscout/protocol";

/** The same qualification leads the card and the plain result. Never promote a score to a release verdict. */
export function verificationTitle(view: WorkVerification): string {
  const { selected, basis, laneHeadCommit } = view;
  if (!selected) return "No checks recorded";
  if (selected.status === "invalid") return "Invalid checkpoint";
  if (selected.status === "unchecked") return "No checks on this checkpoint";
  if (basis === "earlier") return "Earlier results";
  if (basis === "different_head") return "Checked a different revision";
  if (basis === "unknown") return "Revision unconfirmed";
  if (basis !== "latest" || !laneHeadCommit) return "Verification unavailable";
  if (selected.failed) return selected.failed + (selected.failed === 1 ? " check failed" : " checks failed");
  if (selected.unbound) return "Checks need a clean revision";
  return selected.total === 1 ? "1 check passed" : selected.total + " checks passed";
}

export function verificationText(view: WorkVerification): string {
  const { selected, history } = view;
  return [
    verificationTitle(view) + " · " + view.workId,
    "Published head " + (view.laneHeadCommit ?? "unknown"),
    ...(selected ? [
      "Checkpoint " + selected.checkpointId + " · recorded revision " + (selected.revision ?? "unknown"),
      ...(selected.dirty ? ["Uncommitted changes at capture."] : []),
      ...selected.checks.map((check, i) =>
        (i + 1) + ". " + (check.exitCode === 0 ? "pass" : "fail") + " · exit " + check.exitCode
        + " · " + check.durationMs + "ms" + (check.bound ? "" : " · unbound") + " · " + check.label),
    ] : []),
    ...(history.length > 1 ? ["History, newest first", ...history.map(p =>
      p.checkpointId + " · " + (p.revision ?? p.headCommit ?? "no revision") + " · " + p.status)] : []),
  ].join("\n");
}

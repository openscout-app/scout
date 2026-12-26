import type { WorkRunSummary } from "@openscout/protocol";

export function formatWorkCoverage(run: Pick<WorkRunSummary, "coverage" | "workers">): string {
  const c = run.coverage;
  if (!c) return "";
  const names = (indices: number[]) => indices.map((i) => {
    const worker = run.workers[i];
    return `#${i + 1} ${worker?.item ?? worker?.label ?? ""}`;
  }).join(", ");
  return [
    `coverage  ${c.completed}/${c.total} completed (minimum ${c.minCompleted})`,
    ...(c.gaps.length ? [`gaps      ${names(c.gaps)}`] : []),
    ...(c.waivers ?? []).map((w) => `waived    ${names([w.index])} by ${w.actorId}: ${w.reason}`),
    ...(c.optionalIndices.length ? [`optional  ${names(c.optionalIndices)}`] : []),
  ].join("\n");
}

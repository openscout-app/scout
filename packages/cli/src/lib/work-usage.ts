import type { WorkRunUsage, WorkUsageTotals } from "@openscout/protocol";

function amounts(t: WorkUsageTotals) {
  const usd = (n: number | null) => n == null ? "unknown" : "$" + n.toFixed(6);
  return `${t.totalTokens} tokens (${t.byBillingMode.subscription.totalTokens} subscription, ${t.byBillingMode.unknown.totalTokens} unknown mode), `
    + `estimated ${usd(t.estimatedUsd)}${t.unpricedEventCount ? " (incomplete)" : ""}, `
    + `billed ${usd(t.billedUsd)}${t.missingBilledEventCount ? " (incomplete)" : ""}`;
}

export function formatWorkUsage(usage: WorkRunUsage) {
  return [
    `${usage.workId} · local receipts only${usage.truncated ? " (truncated)" : ""}`,
    ...usage.participants.map(p => `${p.role} ${p.label} [${p.attempt}] ${p.coverage}`
      + (p.coverage === "observed" ? ": " + amounts(p.totals) : "")),
    "Observed total: " + (usage.totals.eventCount ? amounts(usage.totals) : "unknown"),
  ].join("\n");
}

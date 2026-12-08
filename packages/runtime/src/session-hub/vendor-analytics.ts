// Caller-owned, on-demand reads. No background polling, implicit credentials or Hub writes.
import { readBoundedJson } from "./bounded-json.js";

type Source =
  | { vendor: "anthropic"; apiKey: string }
  | { vendor: "openai"; workspaceId: string; apiKey: string };

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Unexpected analytics response shape");
  return value as Record<string, unknown>;
}

async function readPages(url: URL, headers: Record<string, string>, fetchImpl: typeof fetch, consume: (row: Record<string, unknown>) => void) {
  const seen = new Set<string>();
  const signal = AbortSignal.timeout(30_000);
  for (let n = 0; n < 100; n++) {
    const response = await fetchImpl(url, { method: "GET", headers, redirect: "error", signal });
    const page = record(await readBoundedJson(response, 2 * 1024 * 1024));
    if (!Array.isArray(page.data) || typeof page.has_more !== "boolean") throw new Error("Invalid analytics page");
    for (const row of page.data) consume(record(row));
    if (!page.has_more) return;
    const cursor = page.next_page;
    if (typeof cursor !== "string" || !cursor || cursor.length > 4096 || seen.has(cursor)) throw new Error("Invalid analytics cursor");
    seen.add(cursor);
    url.searchParams.set("page", cursor);
  }
  throw new Error("Analytics page limit exceeded");
}

/** Read one UTC day. Only returned measurements are present; missing is not zero.
 * Values are base-10 strings; USD, USD cents and credits are never combined.
 */
export async function readVendorAnalyticsDay(source: Source, day: string, fetchImpl = fetch) {
  const start = Date.parse(day + "T00:00:00Z");
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== day) {
    throw new Error("Expected UTC day YYYY-MM-DD");
  }
  if (!source.apiKey?.trim()) throw new Error("An explicit customer analytics credential is required");
  const end = start + 86_400_000;
  const totals: Record<string, string> = {};
  // Exact decimal addition for vendor price strings and integer token counts.
  function add(key: string, value: unknown) {
    const s = typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
      ? value.toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: 21 }) : typeof value === "string" ? value : "";
    const decimal = /^(\d{1,24})(?:\.(\d{1,18}))?$/;
    if (!decimal.test(s)) throw new Error("Invalid analytics measurement");
    const [a, af = ""] = (totals[key] ?? "0").split(".");
    const [b, bf = ""] = s.split(".");
    const digits = Math.max(af.length, bf.length);
    const sum = String(BigInt(a + af.padEnd(digits, "0")) + BigInt(b + bf.padEnd(digits, "0"))).padStart(digits + 1, "0");
    totals[key] = digits ? sum.slice(0, -digits) + "." + sum.slice(-digits) : sum;
  }
  if (source.vendor === "anthropic") {
    for (const report of ["usage", "cost"] as const) {
      const url = new URL("https://api.anthropic.com/v1/organizations/analytics/" + report);
      url.search = new URLSearchParams({ starting_at: new Date(start).toISOString(), ending_at: new Date(end).toISOString(), time_bucket_width: "1d" }).toString();
      await readPages(url, { "x-api-key": source.apiKey, "anthropic-version": "2026-10-21", "anthropic-beta": "analytics-usage-cost-2026-08-24" }, fetchImpl, row => {
        if (Date.parse(String(row.starting_at)) !== start || Date.parse(String(row.ending_at)) !== end) throw new Error("Unexpected analytics day");
        const metrics = record(row[report]);
        if (report === "cost") {
          if (metrics.currency !== "USD") throw new Error("Unsupported analytics currency");
          add("costUsdCents", metrics.amount);
        } else {
          add("requests", metrics.requests);
          add("totalTokens", metrics.total_tokens);
        }
      });
    }
  } else if (source.vendor === "openai") {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(source.workspaceId)) throw new Error("Invalid analytics workspace ID");
    const url = new URL(`https://api.chatgpt.com/v1/analytics/workspaces/${source.workspaceId}/usage`);
    url.search = new URLSearchParams({ start_time: String(start / 1000), end_time: String(end / 1000), limit: "100" }).toString();
    await readPages(url, { authorization: `Bearer ${source.apiKey}` }, fetchImpl, row => {
      if (row.object !== "workspace.usage.result" || row.start_time !== start / 1000 || row.end_time !== end / 1000) throw new Error("Unexpected workspace analytics row");
      const metrics = record(row.totals);
      // Only top-level daily totals, never per-client breakdowns, emails, IDs or estimated cost.
      if (metrics.credits != null) add("credits", metrics.credits);
      if (metrics.cost_usd != null) add("costUsd", metrics.cost_usd);
    });
  } else { throw new Error("Unsupported analytics source"); }
  return { vendor: source.vendor, day, totals };
}

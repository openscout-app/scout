import { expect, test } from "bun:test";
import { readVendorAnalyticsDay } from "./vendor-analytics.js";

const day = "2026-12-01", start = Date.parse(day) / 1000;
const bounds = { starting_at: day + "T00:00:00Z", ending_at: "2026-12-02T00:00:00Z" };

test("fixed analytics GETs only; preserve units and discard vendor identities and per-client breakdowns", async () => {
  const paths: string[] = [];
  const fetchImpl = (async (input: URL, init: RequestInit) => {
    expect(init.method).toBe("GET"); expect(init.redirect).toBe("error");
    paths.push(input.origin + input.pathname);
    if (input.hostname === "api.chatgpt.com") {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer workspace-test");
      expect(input.searchParams.get("start_time")).toBe(String(start));
      const second = input.searchParams.has("page");
      return Response.json({ has_more: !second, next_page: second ? null : "cursor", data: [{
        object: "workspace.usage.result", start_time: start, end_time: start + 86400,
        user_id: "private-user", totals: { credits: second ? 0.2 : 0.1, cost_usd: null }, clients: [{ credits: 9000 }],
      }] });
    }
    expect(new Headers(init.headers).get("x-api-key")).toBe("anthropic-test");
    expect(input.searchParams.get("time_bucket_width")).toBe("1d");
    return Response.json({ has_more: false, data: [{ ...bounds, group: { actor: "private-user" },
      usage: { requests: 1, total_tokens: 400 }, cost: { currency: "USD", amount: "1234.500000" } }] });
  }) as typeof fetch;
  expect(await readVendorAnalyticsDay({ vendor: "anthropic", apiKey: "anthropic-test" }, day, fetchImpl)).toEqual({
    vendor: "anthropic", day, totals: { requests: "1", totalTokens: "400", costUsdCents: "1234.500000" },
  });
  expect(await readVendorAnalyticsDay({ vendor: "openai", workspaceId: "ws", apiKey: "workspace-test" }, day, fetchImpl)).toEqual({
    vendor: "openai", day, totals: { credits: "0.3" },
  });
  expect(paths).toEqual(["https://api.anthropic.com/v1/organizations/analytics/usage", "https://api.anthropic.com/v1/organizations/analytics/cost",
    ...Array(2).fill("https://api.chatgpt.com/v1/analytics/workspaces/ws/usage")]);
});

test("never return partial totals or private error bodies", async () => {
  const source = { vendor: "openai" as const, apiKey: "fake", workspaceId: "ws-1" };
  const returns = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as typeof fetch;
  await expect(readVendorAnalyticsDay(source, day, returns({ data: [], has_more: true, next_page: "same" }))).rejects.toThrow("cursor");
  await expect(readVendorAnalyticsDay(source, day, returns({ debug: "private" }, 403))).rejects.toThrow("Unexpected response (HTTP 403)");
  await expect(readVendorAnalyticsDay({ ...source, workspaceId: "../other" }, day)).rejects.toThrow("workspace ID");
});

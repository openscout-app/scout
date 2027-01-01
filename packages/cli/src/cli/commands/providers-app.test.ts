import { required } from "../errors.ts";
import { describe, expect, test } from "bun:test";
import { createScoutCommandContext } from "../context.ts";
import { providerQuotaReadFromApp, readProviderUsage, renderProviderUsageReport } from "./providers.ts";

const NOW = Date.UTC(2026, 11, 6, 12);
const format = { now: NOW, locale: "en-US", timeZone: "UTC" };
const appBody = {
  generatedAt: NOW,
  gauges: [
    { id: "claude", label: "claude", kind: "quota", fill: 0.54, usedLabel: "54%", capLabel: "", unitLabel: "", resetAt: NOW + 3 * 86_400_000,
      windows: [{ label: "5h", fill: 0.2, usedLabel: "", capLabel: "", unitLabel: "", resetAt: NOW + 3_600_000, capturedAt: NOW - 60_000, source: "Claude local status" },
        { label: "7d", fill: 0.54, usedLabel: "", capLabel: "", unitLabel: "", resetAt: NOW + 3 * 86_400_000, capturedAt: NOW - 60_000, source: "Claude local status" }] },
    { id: "codex", label: "codex", kind: "quota", plan: "pro", fill: 0.07, usedLabel: "", capLabel: "", unitLabel: "", resetAt: NOW + 86_400_000, capturedAt: NOW - 1_200_000, source: "Codex local session" },
    { id: "cursor", label: "cursor", kind: "status", statusLabel: "Signed in", detailLabel: "Check the billing dashboard.", tone: "ok" },
  ],
  cloudAccounts: [],
};
const context = () => createScoutCommandContext({ cwd: "/tmp", env: {}, outputMode: "plain", stdout: () => undefined, stderr: () => undefined, isTty: false });

describe("provider usage from the Scout app", () => {
  test("maps each app window with its own reset, capture time and source", () => {
    const mapped = required(providerQuotaReadFromApp(appBody), "providerQuotaReadFromApp");
    expect(mapped.read.windows.map(w => [w.provider, w.label, w.usedPercent, w.observationSource])).toEqual([
      ["claude", "5h", 20, "Claude local status"], ["claude", "7d", 54, "Claude local status"], ["codex", "codex", 7, "Codex local session"],
    ]);
    expect(mapped.read.windows[2].planType).toBe("pro");
    expect(mapped.read.windows[0].ageMs).toBe(60_000);
    expect(mapped.statuses).toEqual([{ provider: "cursor", label: "cursor", status: "Signed in", detail: "Check the billing dashboard." }]);
    expect(providerQuotaReadFromApp({ error: "nope" })).toBeNull();
  });

  test("reads the app first and says so", async () => {
    const paths: string[] = [];
    const report = await readProviderUsage(context(), { ...format, readApp: async () => appBody, readJson: async <T>(_: unknown, path: string) => { paths.push(path); return {} as T; } });
    expect(paths).toEqual([]);
    expect(report.origin).toBe("app");
    const text = renderProviderUsageReport(report);
    expect(text).toContain("Read from the Scout app");
    expect(text).toContain("7d  54% used");
    expect(text).toContain("Cursor · Signed in");
  });

  test("a refresh that does not answer falls back to the app's cached figures", async () => {
    const calls: boolean[] = [];
    const report = await readProviderUsage(context(), { ...format, refresh: true, readApp: async (_, refresh) => { calls.push(refresh); if (refresh) throw new Error("timeout"); return appBody; } });
    expect(calls).toEqual([true, false]);
    expect(report.origin).toBe("app");
  });

  test("uses the runtime only when the app is not answering", async () => {
    const report = await readProviderUsage(context(), { ...format, readApp: async () => null,
      readJson: async <T>() => ({ schema: "scout.provider-quotas/v1", generatedAt: NOW, availability: "unknown", refresh: "not_requested", windows: [], coverage: { endpointsScanned: 0, truncated: false } }) as T });
    expect(report.origin).toBe("runtime");
    expect(report.availability).toBe("unknown");
  });
});

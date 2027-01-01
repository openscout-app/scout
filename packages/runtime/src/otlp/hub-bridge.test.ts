import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveSessionHubConfig, removeSessionHubConfig } from "../session-hub/config.js";
import { createOtlpHubBridge } from "./hub-bridge.js";
import { startOtlpReceiver } from "./receiver.js";

test("local OTLP batches become content-free Hub events only while enrolled; admission survives Hub failure", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "scout-hub-otel-"));
  const env = { OPENSCOUT_STATE_DIR: tmp, OPENSCOUT_OTLP_HUB_ENABLED: "1", OPENSCOUT_HUB_TOKEN: "test-only" };
  type Batch = { meta: { spaceId: string }; events: { eventId: string; payload: { telemetry: Record<string, unknown> } }[] };
  const requests: { url: string; body: Batch; authorized: boolean }[] = [];
  let fail = false;
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as Batch;
    requests.push({ url: new URL(req.url).pathname, body, authorized: req.headers.get("authorization") === "Bearer test-only" });
    return fail ? Response.json({}, { status: 429 }) : Response.json({ eventIds: [body.events[0].eventId] });
  } });
  let receiver: Awaited<ReturnType<typeof startOtlpReceiver>> | undefined;
  try {
    expect(createOtlpHubBridge({ ...env, OPENSCOUT_OTLP_HUB_ENABLED: "0" })).toBeUndefined();
    expect(() => createOtlpHubBridge(env)).toThrow("enrollment");
    saveSessionHubConfig({ hubUrl: hub.url.origin, spaceId: "space", hostId: "host-id", hostLabel: "machine",
      enabled: true, shadowRefs: false, consentAcceptedAt: "2026-12-01", acceptedItems: ["session-events"] }, { env });
    const bridge = createOtlpHubBridge(env);
    if (!bridge) throw new Error("Expected enrolled bridge");
    receiver = await startOtlpReceiver({ databasePath: ":memory:", port: 0, hubBridge: bridge });
    const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
    const url = receiver.url;
    const post = async (path: string, body: unknown) => {
      const res = await fetch(url + "/v1/" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(await res.json()).toEqual({});
    };
    const logs = (service: string, ...attrs: ReturnType<typeof attr>[]) => ({
      resource: { attributes: [attr("service.name", service)] }, scopeLogs: [{ logRecords: [{
        attributes: [...attrs, attr("user.email", "private@example.test")], body: { stringValue: "private@example.test" },
      }] }],
    });
    const claude = logs("claude-code", attr("session.id", "one"), attr("event.name", "claude_code.api_request"), attr("input_tokens", "9007199254740993"));
    await post("logs", { resourceLogs: [claude, claude,
      logs("codex_cli_rs", attr("conversation.id", "two"), attr("event.name", "codex.sse_event"), attr("output_token_count", "42")),
      logs("other", attr("session.id", "unknown")), logs("codex", attr("session.id", "conflict"), attr("conversation.id", "different"))] });
    await post("traces", { resourceSpans: [{ resource: claude.resource, scopeSpans: [{ spans: [{ name: "private@example.test",
      attributes: [attr("session.id", "one"), attr("gen_ai.usage.input_tokens", "9")], status: { code: 2 } }] }] }] });
    await post("metrics", { resourceMetrics: [{ resource: { attributes: [attr("service.name", "codex_exec")] },
      scopeMetrics: [{ metrics: [1, 2].map(t => ({ name: "codex.tool.call", sum: { aggregationTemporality: t, dataPoints: [{ asInt: "12" }] } })) }] }] });
    await receiver.flush();
    expect(requests).toHaveLength(0);
    await bridge.flush();
    expect(requests).toHaveLength(3);
    expect(requests.every(r => r.authorized && r.body.events.length === 1 && r.body.meta.spaceId === "space")).toBe(true);
    const telemetry = (suffix: string) => requests.find(r => r.url.endsWith("/" + suffix + "/events"))?.body.events[0].payload.telemetry;
    expect(telemetry("one")).toMatchObject({ scope: "session", observations: { logs: 2, metrics: 0, traces: 1 }, errorSpans: 1, requestLogTokens: { input: "18014398509481986" } });
    expect(telemetry("two")?.requestLogTokens).toEqual({ output: "42" });
    expect(requests.find(r => r.url.includes("/otel-host-codex-"))?.body.events[0].payload.telemetry).toMatchObject({ scope: "host", deltaCounters: { "codex.tool.call": "12" } });
    expect(JSON.stringify(requests)).not.toContain("private@example.test");
    expect(bridge.status()).toMatchObject({ acknowledgedSummaries: 3, skippedObservations: 2 });
    fail = true;
    await post("logs", { resourceLogs: [claude] }); await receiver.flush(); await bridge.flush();
    expect(bridge.status().failedSummaries).toBe(1);
    removeSessionHubConfig({ env });
    await post("logs", { resourceLogs: [claude] }); await receiver.close();
    expect(requests).toHaveLength(4);
    expect(bridge.status().failedSummaries).toBe(2);
  } finally { await receiver?.close(); await hub.stop(true); rmSync(tmp, { recursive: true, force: true }); }
});

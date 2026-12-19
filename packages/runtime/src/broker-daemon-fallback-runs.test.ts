import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ScoutFallbackRunRecord, ScoutFallbackRunReport } from "@openscout/protocol";

import { fallbackRunInvocationId } from "./broker-fallback-run-service.js";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";
import { readBrokerRows } from "./test-helpers/read-broker-rows.js";

const broker = createBrokerDaemonTestHarness();
const startedAt = 1_700_000_000_000;
const sessionId = "01a00000-0000-7000-8000-000000000001";
const failedRun: ScoutFallbackRunReport = {
  requestId: "overview-shot",
  requesterId: "grok.reviewer",
  body: "Make the overview shot use the vertical space.",
  projectPath: "/work/overview",
  harness: "codex",
  requestedModel: "astra",
  model: "gpt-6-astra",
  nativeSessionId: sessionId,
  startedAt,
  completedAt: startedAt + 4_000,
  ok: false,
  exitCode: 1,
  error: "The 'astra' model is not supported.",
  fallbackReason: "ECONNRESET",
};

describe("direct fallback runs", () => {
  test("a reported run becomes one finished ask that starts and wakes nothing", async () => {
    const harness = await broker.startBroker();
    const report = () => broker.postJson<ScoutFallbackRunRecord>(harness.baseUrl, "/v1/asks/fallback-runs", failedRun);
    const [first, repeat] = [await report(), await report()];
    expect(first).toMatchObject({ invocationId: fallbackRunInvocationId(failedRun), state: "failed", recorded: true });
    expect(repeat).toEqual({ ...first, recorded: false });

    const snapshot = await broker.readSnapshot(harness.baseUrl);
    expect(snapshot.invocations[first.invocationId]).toMatchObject({
      requestId: "overview-shot",
      requesterId: "grok.reviewer",
      targetAgentId: first.targetAgentId,
      task: failedRun.body,
      createdAt: startedAt,
      ensureAwake: false,
      execution: { harness: "codex", model: "gpt-6-astra" },
      executionResolution: { model: { requested: "astra", resolved: "gpt-6-astra" }, sessionId },
      metadata: { source: "direct-fallback", fallbackRun: { reason: "ECONNRESET", exitCode: 1, requestRecorded: true, requesterKnown: true } },
    });
    expect(snapshot.flights[first.flightId]).toMatchObject({
      state: "failed",
      error: failedRun.error,
      startedAt,
      completedAt: failedRun.completedAt,
      metadata: { sessionTrace: [{ sessionId, harness: "codex", endedAt: failedRun.completedAt }] },
    });
    expect(Object.values(snapshot.endpoints).filter((endpoint) => endpoint.agentId === first.targetAgentId)).toEqual([]);
    expect(readBrokerRows(harness.controlHome, "control-plane", "SELECT id FROM deliveries")).toEqual([]);
    expect(readBrokerRows(harness.controlHome, "control-plane", "SELECT id FROM invocation_dispatch_jobs")).toEqual([]);

    // A browser page on this host must not be able to write asks.
    const fromPage = await fetch(`${harness.baseUrl}/v1/asks/fallback-runs`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://example.test" }, body: JSON.stringify(failedRun),
    });
    expect(fromPage.status).toBe(403);
  }, 30_000);

  test("receipts left while the runtime was away are imported once at start", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-fallback-receipts-"));
    const directory = join(controlHome, "state", "fallback-receipts");
    mkdirSync(directory, { recursive: true });
    const write = (name: string, receipt: unknown) => {
      writeFileSync(join(directory, name), JSON.stringify(receipt));
      return join(directory, name);
    };
    const succeeded: ScoutFallbackRunReport = {
      ...failedRun, requestId: "finished", requesterId: "operator", ok: true, exitCode: 0, error: undefined, output: "All checks pass.",
    };
    const finished = write("fallback-1-finished.json", { schemaVersion: 2, mode: "direct_fallback", run: succeeded });
    const old = write("fallback-2-old.json", {
      schemaVersion: 1, mode: "direct_fallback", createdAt: startedAt, requestId: "old", fallbackReason: "ECONNRESET", harness: "codex",
      model: "astra", projectPath: "/work/overview", command: "codex", args: ["exec"], exitCode: 1, ok: false, replyBytes: 0,
      stderrPreview: `model: astra\nsession id: ${sessionId}\n--------\nuser\nMake the`,
    });
    const abandoned = { ...failedRun, requestId: "abandoned", error: undefined, exitCode: undefined };
    write("fallback-3-abandoned.json", { schemaVersion: 2, mode: "direct_fallback", running: true, run: abandoned });
    const running = { ...abandoned, requestId: "running", startedAt: Date.now(), completedAt: Date.now() };
    const runningPath = write("fallback-4-running.json", { schemaVersion: 2, mode: "direct_fallback", running: true, run: running });
    write("fallback-5-broken.json", { schemaVersion: 2, mode: "direct_fallback", run: { harness: "codex" } });

    const harness = await broker.startBroker({ controlHome });
    const snapshot = await broker.waitFor(
      () => broker.readSnapshot(harness.baseUrl),
      (value) => Boolean(value.invocations[fallbackRunInvocationId(abandoned)]),
    );
    const ask = (run: { requestId: string; startedAt: number }) => {
      const invocation = snapshot.invocations[fallbackRunInvocationId(run)]!;
      return { invocation, flight: Object.values(snapshot.flights).find((flight) => flight.invocationId === invocation.id)! };
    };

    // A file cannot prove the operator sent it: the claim is kept, not trusted.
    expect(ask(succeeded)).toMatchObject({
      invocation: { requesterId: "system", metadata: { attribution: { claimedActorId: "operator" }, fallbackRun: { requesterKnown: false } } },
      flight: { state: "completed", output: "All checks pass." },
    });
    const oldAsk = ask({ requestId: "old", startedAt });
    expect(oldAsk).toMatchObject({
      invocation: { task: "The request text was not saved with this fallback run.", metadata: { fallbackRun: { requestRecorded: false } } },
      flight: { state: "failed", metadata: { sessionTrace: [{ sessionId }] } },
    });
    expect(oldAsk.flight.error).toContain("codex exited with code 1");
    expect(ask(abandoned).flight).toMatchObject({ state: "failed", error: "The caller stopped before this run reported a result." });
    expect(Object.values(snapshot.invocations)).toHaveLength(3);

    for (const path of [finished, old]) {
      expect(JSON.parse(readFileSync(path, "utf8")).imported.invocationId).toStartWith("inv.fallback.");
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(runningPath, "utf8")).imported).toBeUndefined();
  }, 30_000);
});

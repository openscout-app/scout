import { afterEach, describe, expect, test } from "bun:test";
import type { ScoutCommandContext } from "../context.ts";
import type { ScoutVersionDriftReport } from "../../lib/host/version-drift.ts";
import {
  planDeliverSteps,
  runDeliverCommand,
  SCOUT_DELIVER_SCHEMA,
  type DeliverResult,
} from "./deliver.ts";

function makeContext(mode: "plain" | "json" = "json") {
  let lastValue: unknown = null;
  let lastText = "";
  const context = {
    cwd: "/tmp",
    env: {},
    outputMode: mode,
    stdout: (line: string) => { lastText += `${line}\n`; },
    stderr: () => {},
    output: {
      mode,
      writeText: (text: string) => { lastText += `${text}\n`; },
      writeValue: (value: unknown, render?: (v: any) => string) => {
        lastValue = value;
        lastText += mode === "json" ? `${JSON.stringify(value)}\n` : `${render ? render(value) : String(value)}\n`;
      },
    },
  } as unknown as ScoutCommandContext;
  return { context, getValue: () => lastValue as DeliverResult, getText: () => lastText };
}

function sampleDrift(overrides: Partial<ScoutVersionDriftReport> = {}): ScoutVersionDriftReport {
  return {
    ok: true,
    schema: "scout.version-drift/v1",
    observedAt: "2026-12-23T00:00:00.000Z",
    status: "stale-processes",
    targetVersion: "0.11.2",
    cliSource: "checkout",
    cliCommit: "abc1234",
    buildStale: false,
    staleCount: 3,
    surfaces: [
      { id: "cli", label: "CLI", status: "up-to-date", targetVersion: "0.11.2", runningVersion: "0.11.2", source: "checkout", path: "/opt/scout", detail: "checkout · 0.11.2" },
      { id: "runtime", label: "Runtime", status: "stale", targetVersion: "0.11.2", runningVersion: "0.11.0", source: "checkout", path: "/opt/scout", detail: "running 0.11.0, target is 0.11.2" },
      { id: "mcp-daemon", label: "Shared MCP", status: "stale", targetVersion: "0.11.2", runningVersion: "0.10.5", source: "checkout", path: null, pid: 90205, profile: "default", connections: 1, detail: ":43115 running 0.10.5" },
      { id: "mcp-stdio", label: "MCP stdio clients", status: "stale", targetVersion: "0.11.2", runningVersion: "superseded", source: null, path: null, connections: 1, detail: "1 stale" },
      { id: "web", label: "Web", status: "stale", targetVersion: "0.11.2", runningVersion: "0.11.0", source: "checkout", path: "http://127.0.0.1:43120", detail: "stale web" },
      { id: "desktop", label: "App", status: "up-to-date", targetVersion: "0.11.2", runningVersion: "0.11.2", source: "release", path: "/Applications/Scout.app", detail: "0.11.2, running" },
      { id: "plugins", label: "Plugins", status: "not-installed", targetVersion: null, runningVersion: null, source: null, path: null, detail: "none" },
    ],
    mcpStdioClients: [
      {
        pid: 36253,
        ppid: 100,
        parentHarness: "antigravity",
        parentCommand: "/Applications/Antigravity.app",
        elapsedSeconds: 7200,
        startedAt: "2026-12-22T22:00:00.000Z",
        bridged: false,
        superseded: true,
        args: "/opt/scout/bin/scout mcp",
      },
    ],
    plugins: [],
    recommendations: [],
    ...overrides,
  };
}

describe("scout deliver", () => {
  afterEach(() => {
    process.exitCode = 0;
  });

  test("defaults to dry-run check mode and protects checkout installs while flagging operator-required IDE reloads", async () => {
    const { context, getValue } = makeContext("json");
    let restarted = false;

    await runDeliverCommand(context, [], {
      collectDrift: async () => sampleDrift(),
      restartRuntime: async () => {
        restarted = true;
        return { ok: true, detail: "ok" };
      },
    });

    expect(restarted).toBe(false);
    const result = getValue();
    expect(result.schema).toBe(SCOUT_DELIVER_SCHEMA);
    expect(result.mode).toBe("check");
    expect(result.after).toBeNull();
    expect(result.steps.find((s) => s.id === "runtime-restart")?.status).toBe("planned");
    expect(result.steps.find((s) => s.id === "mcp-stdio-36253")?.requiresOperator).toBe(true);
    expect(result.steps.find((s) => s.id === "web-refresh")?.requiresOperator).toBe(true);
  });

  test("applies runtime restart with pre/post continuity verification and records receipt", async () => {
    const { context, getValue } = makeContext("json");
    let reads = 0;
    let restarts = 0;

    await runDeliverCommand(context, ["--apply", "--skip-web"], {
      collectDrift: async () => (restarts === 0 ? sampleDrift() : sampleDrift({
        status: "up-to-date",
        staleCount: 0,
        surfaces: sampleDrift().surfaces.map((s) => ({ ...s, status: "up-to-date", runningVersion: "0.11.2" })),
        mcpStdioClients: [],
      })),
      readContinuity: async () => {
        reads += 1;
        return { nodeId: "node-1", keyId: "key-1", storePath: "/state", messageCount: reads === 1 ? 10 : 12 };
      },
      restartRuntime: async () => {
        restarts += 1;
        return { ok: true, detail: "restarted" };
      },
      writeReceipt: () => "/state/delivery-receipts/test.json",
    });

    const result = getValue();
    expect(restarts).toBe(1);
    expect(result.ok).toBe(true);
    expect(result.mode).toBe("apply");
    expect(result.continuity?.ok).toBe(true);
    expect(result.receiptPath).toBe("/state/delivery-receipts/test.json");
    expect(result.steps.find((s) => s.id === "runtime-restart")?.status).toBe("applied");
    expect(result.steps.find((s) => s.id === "mcp-daemon-restart")?.status).toBe("applied");
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("fails --apply when post-restart continuity regresses nodeId or messageCount", async () => {
    const { context, getValue } = makeContext("json");
    let reads = 0;

    await runDeliverCommand(context, ["--apply", "--skip-web"], {
      collectDrift: async () => sampleDrift(),
      readContinuity: async () => {
        reads += 1;
        return { nodeId: reads === 1 ? "node-1" : "node-2", keyId: "key-1", storePath: "/state", messageCount: reads === 1 ? 50 : 12 };
      },
      restartRuntime: async () => ({ ok: true, detail: "restarted" }),
      writeReceipt: () => null,
    });

    const result = getValue();
    expect(result.ok).toBe(false);
    expect(result.continuity?.ok).toBe(false);
    expect(result.steps.find((s) => s.id === "runtime-restart")?.status).toBe("failed");
    expect(process.exitCode).toBe(1);
  });

  test("planDeliverSteps respects skip flags", () => {
    const steps = planDeliverSteps(sampleDrift(), { skipWeb: true, skipDesktop: true, skipPlugins: true });
    expect(steps.some((s) => s.surface === "web")).toBe(false);
    expect(steps.some((s) => s.surface === "desktop")).toBe(false);
  });

  test("--apply --sweep syncs plugins while keeping live MCP stdio clients as requires-operator unless --force recycles them", async () => {
    const { context, getValue } = makeContext("json");
    let sweptDryRun: boolean | undefined;

    await runDeliverCommand(context, ["--apply", "--sweep", "--skip-web"], {
      collectDrift: async () =>
        sampleDrift({
          plugins: [{ id: "scout", harness: "antigravity", version: "0.2.0", path: "/h/.gemini/config/plugins/scout", stale: true }],
        }),
      readContinuity: async () => ({ nodeId: "node-1", keyId: "key-1", storePath: "/state", messageCount: 10 }),
      restartRuntime: async () => ({ ok: true, detail: "restarted" }),
      sweepHost: async (opts) => {
        sweptDryRun = opts.dryRun;
        return {
          ok: true,
          schema: "scout.host.sweep/v1",
          dryRun: Boolean(opts.dryRun),
          observedAt: "2026-12-28T00:00:00.000Z",
          cliVersion: "0.11.2",
          cliSource: "checkout",
          pluginsRoot: "/opt/scout/dist/plugins",
          items: [],
          counts: { pluginsSynced: 1, binariesCleaned: 1, processesRecycled: 0, socketsPruned: 0, tmuxReaped: 1, failed: 0 },
        };
      },
      writeReceipt: () => "/state/delivery-receipts/sweep.json",
    });

    const result = getValue();
    expect(sweptDryRun).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.steps.find((s) => s.id === "mcp-stdio-36253")?.status).toBe("requires-operator");
    expect(result.steps.find((s) => s.id === "plugin-antigravity-scout")?.status).toBe("applied");

    const forced = makeContext("json");
    await runDeliverCommand(forced.context, ["--apply", "--sweep", "--force", "--skip-web"], {
      collectDrift: async () => sampleDrift(),
      readContinuity: async () => ({ nodeId: "node-1", keyId: "key-1", storePath: "/state", messageCount: 10 }),
      restartRuntime: async () => ({ ok: true, detail: "restarted" }),
      sweepHost: async (opts) => ({
        ok: true,
        schema: "scout.host.sweep/v1",
        dryRun: Boolean(opts.dryRun),
        observedAt: "2026-12-28T00:00:00.000Z",
        cliVersion: "0.11.2",
        cliSource: "checkout",
        pluginsRoot: "/opt/scout/dist/plugins",
        items: [
          {
            category: "process",
            target: "mcp-stdio:36253",
            action: "recycle-mcp-stdio",
            status: "applied",
            pid: 36253,
            detail: "Recycled superseded antigravity scout mcp server (pid 36253).",
          },
        ],
        counts: { pluginsSynced: 0, binariesCleaned: 0, processesRecycled: 1, socketsPruned: 0, tmuxReaped: 0, failed: 0 },
      }),
      writeReceipt: () => null,
    });
    expect(forced.getValue().steps.find((s) => s.id === "mcp-stdio-36253")?.status).toBe("applied");

    // Even with --force, protected ancestors or --skip-processes must remain requires-operator rather than claiming applied.
    const protectedUnderForce = makeContext("json");
    await runDeliverCommand(protectedUnderForce.context, ["--apply", "--sweep", "--force", "--skip-processes", "--skip-web"], {
      collectDrift: async () => sampleDrift(),
      readContinuity: async () => ({ nodeId: "node-1", keyId: "key-1", storePath: "/state", messageCount: 10 }),
      restartRuntime: async () => ({ ok: true, detail: "restarted" }),
      sweepHost: async () => ({
        ok: true,
        schema: "scout.host.sweep/v1",
        dryRun: false,
        observedAt: new Date(1_700_005_000_000).toISOString(),
        cliVersion: "0.12.2",
        cliSource: "checkout",
        pluginsRoot: "/repo/plugins",
        items: [],
        counts: { pluginsSynced: 0, binariesCleaned: 0, processesRecycled: 0, socketsPruned: 0, tmuxReaped: 0, failed: 0 },
      }),
      writeReceipt: () => null,
    });
    expect(protectedUnderForce.getValue().steps.find((s) => s.id === "mcp-stdio-36253")?.status).toBe("requires-operator");
  });
});

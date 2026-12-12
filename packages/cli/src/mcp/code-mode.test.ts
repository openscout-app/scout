import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { ProviderUsageReport } from "../cli/commands/providers.ts";
import type { ScoutAskReceipt } from "../lib/core/broker/ask-types.ts";
import { createScoutMcpServer } from "./scout-mcp.ts";

const NOW = Date.UTC(2026, 11, 11, 18, 0, 0);
const tempDirs: string[] = [];

function makeWatchStorePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-mcp-code-mode-"));
  tempDirs.push(dir);
  return join(dir, "watches.json");
}

function makeUsageReport(claudeRemaining: number, codexRemaining: number): ProviderUsageReport {
  return {
    schema: "scout.provider-usage/v1",
    origin: "app",
    availability: "available",
    refresh: "not_requested",
    coverage: { endpointsScanned: 0, truncated: false },
    generatedAt: NOW,
    generatedAtIso: new Date(NOW).toISOString(),
    generatedAtLocal: "Dec 11, 6:00 PM UTC",
    providers: [
      {
        poolId: "app:claude:5h",
        identity: {
          provider: "claude",
          accountId: null,
          userId: null,
          endpointId: null,
          sessionId: null,
          harness: "claude",
          transport: null,
        },
        routingProviderId: "claude",
        id: "claude",
        label: "Claude",
        plan: "Max",
        windows: [{
          facts: {
            id: "app:claude:5h",
            source: "provider_reported",
            provider: "claude",
            label: "5h",
            usedPercent: 100 - claudeRemaining,
            resetAt: NOW + 3 * 3600_000,
            windowMs: 5 * 3600_000,
            capturedAt: NOW - 20_000,
            ageMs: 20_000,
            observationSource: "Scout app",
          },
          label: "5h",
          usedPercent: 100 - claudeRemaining,
          percentRemaining: claudeRemaining,
          windowMs: 5 * 3600_000,
          resetAt: NOW + 3 * 3600_000,
          resetAtIso: new Date(NOW + 3 * 3600_000).toISOString(),
          resetAtLocal: "9:00 PM UTC",
          resetIn: "in 3h",
          source: "Scout app",
          freshness: {
            capturedAt: NOW - 20_000,
            capturedAtIso: new Date(NOW - 20_000).toISOString(),
            ageMs: 20_000,
            label: "20s ago",
            stale: false,
          },
        }],
      },
      {
        poolId: "app:codex:5h",
        identity: {
          provider: "codex",
          accountId: null,
          userId: null,
          endpointId: null,
          sessionId: null,
          harness: "codex",
          transport: null,
        },
        routingProviderId: "codex",
        id: "codex",
        label: "Codex",
        plan: "Pro",
        windows: [{
          facts: {
            id: "app:codex:5h",
            source: "provider_reported",
            provider: "codex",
            label: "5h",
            usedPercent: 100 - codexRemaining,
            resetAt: NOW + 4 * 3600_000,
            windowMs: 5 * 3600_000,
            capturedAt: NOW - 15_000,
            ageMs: 15_000,
            observationSource: "Scout app",
          },
          label: "5h",
          usedPercent: 100 - codexRemaining,
          percentRemaining: codexRemaining,
          windowMs: 5 * 3600_000,
          resetAt: NOW + 4 * 3600_000,
          resetAtIso: new Date(NOW + 4 * 3600_000).toISOString(),
          resetAtLocal: "10:00 PM UTC",
          resetIn: "in 4h",
          source: "Scout app",
          freshness: {
            capturedAt: NOW - 15_000,
            capturedAtIso: new Date(NOW - 15_000).toISOString(),
            ageMs: 15_000,
            label: "15s ago",
            stale: false,
          },
        }],
      },
    ],
  };
}

async function connectTestServer(options: {
  claudeRemaining?: number;
  codexRemaining?: number;
  onAsk?: (body: string, harness?: string, model?: string) => void;
} = {}) {
  const watchStorePath = makeWatchStorePath();
  let claudeRem = options.claudeRemaining ?? 64;
  let codexRem = options.codexRemaining ?? 88;
  const server = createScoutMcpServer({
    defaultCurrentDirectory: process.cwd(),
    env: {
      PATH: process.env.PATH,
      OPENSCOUT_SESSION_ID: "sess-test-1",
      OPENSCOUT_HARNESS: "claude",
      OPENSCOUT_PROVIDER: "claude",
    },
    dependencies: {
      resolveBrokerUrl: () => "http://127.0.0.1:43110",
      resolveSenderId: async () => "test-agent",
      getLocalNode: async () => ({ id: "node-local", name: "local", hostName: "local" }),
      searchAgents: async () => [],
      readProviderUsage: async () => makeUsageReport(claudeRem, codexRem),
      providerQuotaWatchStorePath: watchStorePath,
      providerExecutionIdentity: {
        sessionId: "sess-test-1",
        harness: "claude",
        providerId: "claude",
      },
      providerNow: () => NOW,
      scoutAskHandler: async (input) => {
        options.onAsk?.(input.body, input.harness, input.model);
        return {
          ok: true,
          state: "accepted",
          ids: {
            flightId: "flt-code-mode-1",
            invocationId: "inv-code-mode-1",
            targetAgentId: "codex-reviewer",
            conversationId: "conv-1",
            workId: "work-1",
          },
        } as unknown as ScoutAskReceipt;
      },
    },
  });

  const client = new Client({ name: "code-mode-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return {
    client,
    setBalances: (claude: number, codex: number) => {
      claudeRem = claude;
      codexRem = codex;
    },
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("providers and scout_code MCP tools", () => {
  test("providers tool reports self posture, peer headroom, advice, and watch lifecycle", async () => {
    const harness = await connectTestServer({ claudeRemaining: 12, codexRemaining: 86 });
    try {
      const advised = await harness.client.callTool({
        name: "providers",
        arguments: { role: "code_review", bias: "balanced" },
      });
      const data = advised.structuredContent as {
        status: { self: { resolution: string; posture: string | null }; peers: Array<{ providerId: string }> };
        advice: { recommendation: string; bestAlternative: { route: { providerId: string } } | null };
      };
      expect(data.status.self.resolution).toBe("resolved");
      expect(data.status.self.posture).toBe("conserve");
      expect(data.status.peers.some((peer) => peer.providerId === "codex")).toBe(true);
      expect(data.advice.recommendation).toBe("delegate");
      expect(data.advice.bestAlternative?.route.providerId).toBe("codex");

      // Registering a watch below current balance fires immediately.
      const breached = await harness.client.callTool({
        name: "providers",
        arguments: { watch: { remainingBelow: 20, note: "Switch to concise wrap-up" } },
      });
      const breachData = breached.structuredContent as {
        watch: { registered: boolean; watch: { status: string }; immediateBreach: { observedRemainingPercent: number } | null };
      };
      expect(breachData.watch.registered).toBe(true);
      expect(breachData.watch.watch.status).toBe("fired");
      expect(breachData.watch.immediateBreach?.observedRemainingPercent).toBe(12);

      // Registering a watch below 5% stays active until cancelled.
      const armed = await harness.client.callTool({
        name: "providers",
        arguments: { watch: { remainingBelow: 5, note: "Hard stop" } },
      });
      const armedData = armed.structuredContent as {
        watch: { registered: boolean; watch: { id: string; status: string } };
      };
      expect(armedData.watch.watch.status).toBe("active");

      const cancelled = await harness.client.callTool({
        name: "providers",
        arguments: { unwatch: armedData.watch.watch.id },
      });
      const cancelData = cancelled.structuredContent as { unwatch: { cancelled: boolean } };
      expect(cancelData.unwatch.cancelled).toBe(true);
    } finally {
      await harness.close();
    }
  });

  test("scout_code describes the TypeScript API surface when code is omitted", async () => {
    const harness = await connectTestServer();
    try {
      const described = await harness.client.callTool({
        name: "scout_code",
        arguments: {},
      });
      const data = described.structuredContent as { mode: string; api: string };
      expect(data.mode).toBe("describe");
      expect(data.api).toContain("ScoutProvidersApi");
      expect(data.api).toContain("ScoutAskApi");
      expect(data.api).toContain("providers: ScoutProvidersApi");
    } finally {
      await harness.close();
    }
  });

  test("scout_code composes providers.advise, watch, and ask in one QuickJS WASM run", async () => {
    const asks: Array<{ body: string; harness?: string; model?: string }> = [];
    const harness = await connectTestServer({
      claudeRemaining: 10,
      codexRemaining: 90,
      onAsk: (body, askHarness, model) => asks.push({ body, harness: askHarness, model }),
    });
    try {
      const result = await harness.client.callTool({
        name: "scout_code",
        arguments: {
          code: `
            const status = await scout.providers.status();
            const advice = await scout.providers.advise({ role: "code_review", bias: "balanced" });
            let dispatched = null;
            if (advice.recommendation === "delegate" && advice.bestAlternative) {
              dispatched = await scout.ask({
                projectPath: "/tmp/example-repo",
                harness: advice.bestAlternative.route.harness,
                model: advice.bestAlternative.route.model,
                body: "Review auth changes for edge cases",
                replyMode: "none",
              });
            }
            const armed = await scout.providers.watch({ remainingBelow: 5, note: "Stop and summarize" });
            const unwatched = await scout.providers.unwatch(armed.watch.id);
            return {
              posture: status.self.posture,
              recommendation: advice.recommendation,
              flightId: dispatched?.ids?.flightId ?? null,
              unwatched: unwatched.cancelled,
              hostIsolated: typeof process === "undefined" && typeof fetch === "undefined",
            };
          `,
        },
      });

      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as {
        ok: boolean;
        value: {
          posture: string;
          recommendation: string;
          flightId: string | null;
          unwatched: boolean;
          hostIsolated: boolean;
        };
      };
      expect(data.ok).toBe(true);
      expect(data.value.posture).toBe("conserve");
      expect(data.value.recommendation).toBe("delegate");
      expect(data.value.flightId).toBe("flt-code-mode-1");
      expect(data.value.unwatched).toBe(true);
      expect(data.value.hostIsolated).toBe(true);
      expect(asks).toHaveLength(1);
      expect(asks[0]?.body).toBe("Review auth changes for edge cases");
    } finally {
      await harness.close();
    }
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { ProviderUsageReport } from "../cli/commands/providers.ts";
import type { ScoutAskReceipt } from "../lib/core/broker/ask-types.ts";
import { readA2AExposureStore, upsertA2AExposurePolicy } from "@openscout/runtime";
import type { AddressCodeServiceDeps } from "./address-service.ts";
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
  addressServiceDeps?: Omit<AddressCodeServiceDeps, "env">;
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
      addressServiceDeps: options.addressServiceDeps,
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
      expect(data.api).toContain("ScoutAddressApi");
      expect(data.api).toContain("providers: ScoutProvidersApi");
      expect(data.api).toContain("address: ScoutAddressApi");

      const addressOnly = await harness.client.callTool({
        name: "scout_code",
        arguments: { describe: "address" },
      });
      const addressData = addressOnly.structuredContent as { mode: string; section: string; api: string };
      expect(addressData.section).toBe("address");
      expect(addressData.api).toContain("ScoutAddressApi");
      expect(addressData.api).not.toContain("ScoutProvidersApi");
    } finally {
      await harness.close();
    }
  });

  test("scout_code exposes scout.address read and dry-run preview helpers without adding discrete tools or mutating state", async () => {
    const storeDir = mkdtempSync(join(tmpdir(), "scout-mcp-address-code-"));
    tempDirs.push(storeDir);
    const storeOptions = { supportDirectory: storeDir };
    upsertA2AExposurePolicy(
      "vox",
      {
        workloadId: "wl_11111111111111111111111111111111",
        scope: "team",
        teamId: "core",
        slug: "vox",
        cardVisibility: "members",
        posture: "read-only",
        offlineQueue: "hub",
      },
      { ...storeOptions, now: () => NOW },
    );

    const requestedUrls: string[] = [];
    const harness = await connectTestServer({
      addressServiceDeps: {
        storeOptions,
        hostCredential: async () => ({
          token: "osbr_test_secret_token",
          relayOrigin: "https://mcp.openscout.app",
          hostId: "host-1",
        }),
        fetchImpl: (async (input: string | URL) => {
          const url = String(input);
          requestedUrls.push(url);
          if (url.endsWith("/v1/a2a/admin/targets")) {
            return new Response(JSON.stringify({ targets: [{ workloadId: "wl_11111111111111111111111111111111", scope: "team" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.endsWith("/v1/a2a/admin/teams")) {
            return new Response(JSON.stringify({ teams: [{ teamId: "core", displayName: "Core" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        }) as typeof fetch,
      },
    });

    try {
      const { tools } = await harness.client.listTools();
      expect(tools.some((t) => t.name.startsWith("address"))).toBe(false);

      const result = await harness.client.callTool({
        name: "scout_code",
        arguments: {
          code: `
            const listed = await scout.address.list({ remote: true });
            const teams = await scout.address.teams();
            const setPreview = await scout.address.previewSet({
              agent: "scout-review",
              scope: "team",
              team: "core",
              posture: "read-only",
            });
            const grantPreview = await scout.address.previewGrant({
              target: "vox",
              principal: "usr_alice",
              actions: ["discover", "request"],
            });
            const unlistPreview = await scout.address.previewUnlist("vox");
            return { listed, teams, setPreview, grantPreview, unlistPreview };
          `,
        },
      });

      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as {
        ok: boolean;
        value: {
          listed: { local: Array<{ agentId: string; canonicalUrl: string }>; remote: { targets: unknown[] } };
          teams: { teams: Array<{ teamId: string }> };
          setPreview: { dryRun: boolean; canonicalUrl: string; cliCommand: string };
          grantPreview: { dryRun: boolean; cliCommand: string };
          unlistPreview: { dryRun: boolean; workloadId: string; cliCommand: string };
        };
      };
      expect(data.ok).toBe(true);
      expect(data.value.listed.local).toHaveLength(1);
      expect(data.value.listed.local[0]?.canonicalUrl).toBe("https://a2a.openscout.app/t/core/vox");
      expect(data.value.listed.remote.targets).toHaveLength(1);
      expect(data.value.teams.teams[0]?.teamId).toBe("core");
      expect(data.value.setPreview.dryRun).toBe(true);
      expect(data.value.setPreview.canonicalUrl).toBe("https://a2a.openscout.app/t/core/scout-review");
      expect(data.value.setPreview.cliCommand).toBe("scout address set scout-review --scope team --team core --posture read-only");
      expect(data.value.grantPreview.dryRun).toBe(true);
      expect(data.value.grantPreview.cliCommand).toBe("scout address grant vox --principal usr_alice --actions discover,request");
      expect(data.value.unlistPreview.dryRun).toBe(true);
      expect(data.value.unlistPreview.workloadId).toBe("wl_11111111111111111111111111111111");
      expect(data.value.unlistPreview.cliCommand).toBe("scout address unlist vox");
      expect(requestedUrls).toEqual([
        "https://mcp.openscout.app/v1/a2a/admin/targets",
        "https://mcp.openscout.app/v1/a2a/admin/teams",
      ]);

      // Confirm preview calls never mutated local exposure storage.
      const storedAfter = Object.keys(readA2AExposureStore(storeOptions));
      expect(storedAfter).toEqual(["vox"]);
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

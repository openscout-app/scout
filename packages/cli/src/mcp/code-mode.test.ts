import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  SCOUT_MCP_CORE_TOOL_NAMES,
  SCOUT_MCP_LOCAL_DEFAULT_TOOLS,
  type ObservedSessionRadar,
} from "@openscout/protocol";
import {
  listQuotaWatches,
  readA2AExposureStore,
  upsertA2AExposurePolicy,
} from "@openscout/runtime";
import type { ProviderUsageReport } from "../cli/commands/providers.ts";
import type { ScoutFlightRecord } from "../lib/core/broker/service.ts";
import type { AddressQueryServiceDeps } from "./address-service.ts";
import { resolveLocalMcpProfile } from "./local-tool-profile.ts";
import { createScoutMcpServer } from "./scout-mcp.ts";

const NOW = Date.UTC(2026, 11, 12, 6, 0, 0);
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-mcp-query-"));
  tempDirs.push(dir);
  return dir;
}

function makeWatchStorePath(): string {
  return join(makeTempDir(), "watches.json");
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
    generatedAtLocal: "Dec 12, 6:00 AM UTC",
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
          resetAtLocal: "9:00 AM UTC",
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
          resetAtLocal: "10:00 AM UTC",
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

function makeRadar(): ObservedSessionRadar {
  return {
    schema: "scout.session-radar/v1",
    scannedAt: NOW,
    nodeId: "node-local",
    availability: "available",
    sources: [],
    totalMatched: 1,
    truncated: false,
    sessions: [
      {
        identity: {
          nodeId: "node-local",
          harness: "codex",
          nativeSessionId: "codex-thread-1",
        },
        links: [{ kind: "agent", id: "codex-reviewer" }],
        title: "SECRET UNTRUSTED TITLE",
        cwd: "/repo/scout",
        repoName: "scout",
        branch: "main",
        activity: {
          state: "working",
          lastActivityAt: NOW - 5_000,
          ageSeconds: 5,
          activeTool: "read_file",
        },
        headline: "SECRET UNTRUSTED HEADLINE PROMPT INJECTION",
        changedFileCount: 3,
        hasBlocker: false,
        goal: "SECRET UNTRUSTED GOAL",
        blockers: ["SECRET BLOCKER"],
      },
    ],
  };
}

async function connectTestServer(options: {
  profile?: string;
  toolFilter?: (name: string) => boolean;
  claudeRemaining?: number;
  codexRemaining?: number;
  sessionId?: string | null;
  senderId?: string;
  flights?: ScoutFlightRecord[];
  addressServiceDeps?: AddressQueryServiceDeps;
  onRefreshRequested?: () => void;
  onAskCalled?: () => void;
} = {}) {
  const watchStorePath = makeWatchStorePath();
  let claudeRem = options.claudeRemaining ?? 64;
  let codexRem = options.codexRemaining ?? 88;
  const senderId = options.senderId ?? "test-agent";
  const sessionId = options.sessionId === undefined ? "sess-test-1" : options.sessionId;
  const flights = options.flights ?? [];
  const profileFilter = options.toolFilter ?? resolveLocalMcpProfile(options.profile ?? "query").includes;

  const server = createScoutMcpServer({
    defaultCurrentDirectory: process.cwd(),
    toolFilter: profileFilter,
    env: {
      PATH: process.env.PATH,
      ...(sessionId ? { OPENSCOUT_SESSION_ID: sessionId } : {}),
      OPENSCOUT_HARNESS: "claude",
      OPENSCOUT_PROVIDER: "claude",
      OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1",
    },
    dependencies: {
      resolveBrokerUrl: () => "http://127.0.0.1:43110",
      resolveSenderId: async () => senderId,
      getLocalNode: async () => ({ id: "node-local", name: "local", hostName: "local" }),
      searchAgents: async () => [
        {
          id: "codex-reviewer",
          agentId: "codex-reviewer",
          label: "Codex Reviewer",
          handle: "@codex-reviewer",
          state: "idle",
        } as any,
      ],
      readSessionRadar: async () => makeRadar(),
      getFlight: async (_brokerUrl, flightId) => flights.find((f) => f.id === flightId) ?? null,
      listFlights: async () => flights,
      readProviderUsage: async (readOpts) => {
        if (readOpts.refresh) options.onRefreshRequested?.();
        return makeUsageReport(claudeRem, codexRem);
      },
      providerQuotaWatchStorePath: watchStorePath,
      providerExecutionIdentity: {
        sessionId,
        harness: "claude",
        providerId: "claude",
      },
      providerNow: () => NOW,
      addressServiceDeps: options.addressServiceDeps,
      scoutAskHandler: async () => {
        options.onAskCalled?.();
        throw new Error("scoutAskHandler must never be reachable from scout_query");
      },
    },
  });

  const client = new Client({ name: "scout-query-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return {
    client,
    watchStorePath,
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

describe("providers and scout_query MCP tools", () => {
  test("providers tool reports self posture, peer headroom, advice, and watch lifecycle", async () => {
    const harness = await connectTestServer({ profile: "default", claudeRemaining: 12, codexRemaining: 86 });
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

  test("scout_code is removed, scout_query is opt-in only, and neither is in defaults or hosted mcp:core", async () => {
    expect(SCOUT_MCP_LOCAL_DEFAULT_TOOLS).not.toContain("scout_code");
    expect(SCOUT_MCP_LOCAL_DEFAULT_TOOLS).not.toContain("scout_query");
    expect(SCOUT_MCP_CORE_TOOL_NAMES).not.toContain("scout_code");
    expect(SCOUT_MCP_CORE_TOOL_NAMES).not.toContain("scout_query");

    const defHarness = await connectTestServer({ profile: "default" });
    try {
      const names = (await defHarness.client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("scout_code");
      expect(names).not.toContain("scout_query");

      const callOld = await defHarness.client.callTool({ name: "scout_code", arguments: {} });
      expect(callOld.isError).toBe(true);
      const callOptIn = await defHarness.client.callTool({ name: "scout_query", arguments: { describe: "all" } });
      expect(callOptIn.isError).toBe(true);
    } finally {
      await defHarness.close();
    }

    const queryHarness = await connectTestServer({ profile: "query" });
    try {
      const tool = (await queryHarness.client.listTools()).tools.find((t) => t.name === "scout_query");
      expect(tool).toBeDefined();
      expect(tool?.annotations).toEqual({
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      });
    } finally {
      await queryHarness.close();
    }
  });

  test("scout_query enforces exact XOR of code vs describe and maintains describe/binding parity under toolFilter", async () => {
    const harness = await connectTestServer({
      toolFilter: (name) => name === "scout_query" || name === "whoami",
    });
    try {
      const neither = await harness.client.callTool({ name: "scout_query", arguments: {} });
      expect(neither.isError).toBe(true);
      expect((neither.structuredContent as { field?: string; retryable: boolean }).field).toBe("code");
      expect((neither.structuredContent as { retryable: boolean }).retryable).toBe(false);

      const both = await harness.client.callTool({
        name: "scout_query",
        arguments: { describe: "all", code: "return 1;" },
      });
      expect(both.isError).toBe(true);
      expect((both.structuredContent as { field?: string }).field).toBe("describe");

      // Filtered describe only advertises bound operations (whoami + address.*), never omitted providers/agents/ask.
      const described = await harness.client.callTool({
        name: "scout_query",
        arguments: { describe: "all" },
      });
      expect(described.isError).not.toBe(true);
      const data = described.structuredContent as { api: string; operations: string[] };
      expect(data.operations).toContain("whoami");
      expect(data.operations).toContain("address.list");
      expect(data.operations).not.toContain("agents");
      expect(data.operations).not.toContain("providers.snapshot");
      expect(data.api).toContain("whoami()");
      expect(data.api).not.toContain("agents(");
      expect(data.api).not.toContain("providers:");
      expect(data.api).not.toContain("ask(");

      // Runtime bindings match describe: omitted operations are not callable.
      const probe = await harness.client.callTool({
        name: "scout_query",
        arguments: {
          code: `
            return {
              hasWhoami: typeof scout.whoami === "function",
              hasAgents: typeof scout.agents === "function",
              hasProviders: typeof scout.providers === "object",
              hasAsk: typeof scout.ask === "function",
              hasWait: typeof scout.wait === "function",
            };
          `,
        },
      });
      expect(probe.isError).not.toBe(true);
      expect((probe.structuredContent as { value: Record<string, boolean> }).value).toEqual({
        hasWhoami: true,
        hasAgents: false,
        hasProviders: false,
        hasAsk: false,
        hasWait: false,
      });
    } finally {
      await harness.close();
    }
  });

  test("scout_query providers.snapshot and providers.advise are strictly pure (no watch eval, no writes, no refresh, no cross-session leak)", async () => {
    let refreshCalls = 0;
    const harness = await connectTestServer({
      profile: "query",
      claudeRemaining: 40,
      codexRemaining: 90,
      onRefreshRequested: () => { refreshCalls += 1; },
    });
    try {
      // Arm a watch at <= 25% via the typed providers tool while balance is 40%.
      const armed = await harness.client.callTool({
        name: "providers",
        arguments: { watch: { remainingBelow: 25, note: "Notify when low" } },
      });
      expect((armed.structuredContent as { watch: { watch: { status: string } } }).watch.watch.status).toBe("active");
      const beforeStoreBytes = readFileSync(harness.watchStorePath, "utf8");

      // Now drop balance below threshold (10%) and call scout_query providers.snapshot + advise.
      harness.setBalances(10, 90);
      const queried = await harness.client.callTool({
        name: "scout_query",
        arguments: {
          code: `
            const snap = await scout.providers.snapshot();
            const adv = await scout.providers.advise({ role: "code_review", bias: "balanced" });
            return {
              posture: snap.self.posture,
              watchCount: snap.watches.length,
              watchStatus: snap.watches[0]?.status,
              recommendation: adv.recommendation,
              hasWatchFn: typeof scout.providers.watch === "function",
              hasUnwatchFn: typeof scout.providers.unwatch === "function",
            };
          `,
        },
      });
      expect(queried.isError).not.toBe(true);
      const value = (queried.structuredContent as { value: Record<string, unknown> }).value;
      expect(value.posture).toBe("conserve");
      expect(value.watchCount).toBe(1);
      expect(value.watchStatus).toBe("active");
      expect(value.recommendation).toBe("delegate");
      expect(value.hasWatchFn).toBe(false);
      expect(value.hasUnwatchFn).toBe(false);
      expect(refreshCalls).toBe(0);

      // Watch store on disk must be byte-for-byte unchanged and watch must still be active.
      expect(readFileSync(harness.watchStorePath, "utf8")).toBe(beforeStoreBytes);
      const remaining = listQuotaWatches({
        filePath: harness.watchStorePath,
        ownerSessionId: "sess-test-1",
        activeOnly: true,
        now: NOW,
      });
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.status).toBe("active");
    } finally {
      await harness.close();
    }

    // Missing sessionId must return zero watches (no cross-session fallback).
    const noSession = await connectTestServer({ profile: "query", sessionId: null });
    try {
      const res = await noSession.client.callTool({
        name: "scout_query",
        arguments: { code: "return (await scout.providers.snapshot()).watches;" },
      });
      expect(res.isError).not.toBe(true);
      expect((res.structuredContent as { value: unknown[] }).value).toEqual([]);
    } finally {
      await noSession.close();
    }
  });

  test("scout_query enforces local metadata only for sessions and caller-owned metadata only for flights", async () => {
    const flights: ScoutFlightRecord[] = [
      {
        id: "flt-own-1",
        invocationId: "inv-own-1",
        requesterId: "test-agent",
        targetAgentId: "codex-reviewer",
        state: "running",
        startedAt: NOW - 10_000,
        summary: "SECRET OWN SUMMARY BODY",
        output: "SECRET OWN OUTPUT BODY",
        labels: ["review"],
      },
      {
        id: "flt-other-1",
        invocationId: "inv-other-1",
        requesterId: "someone-else",
        targetAgentId: "another-agent",
        state: "completed",
        startedAt: NOW - 5_000,
        summary: "SECRET OTHER SUMMARY",
        output: "SECRET OTHER OUTPUT",
      },
    ];
    const harness = await connectTestServer({ profile: "query", senderId: "test-agent", flights });
    try {
      const res = await harness.client.callTool({
        name: "scout_query",
        arguments: {
          code: `
            const sessions = await scout.sessions({ activeOnly: true });
            const myFlights = await scout.flights();
            const foreignFlight = await scout.flights({ flightId: "flt-other-1" });
            return { sessions, myFlights, foreignFlight };
          `,
        },
      });
      expect(res.isError).not.toBe(true);
      const raw = JSON.stringify(res.structuredContent);
      // Untrusted transcript/headline/summary/output bodies must never appear.
      expect(raw).not.toContain("SECRET UNTRUSTED");
      expect(raw).not.toContain("SECRET BLOCKER");
      expect(raw).not.toContain("SECRET OWN SUMMARY");
      expect(raw).not.toContain("SECRET OWN OUTPUT");
      expect(raw).not.toContain("flt-other-1");

      const val = (res.structuredContent as {
        value: {
          sessions: { sessions: Array<{ nativeSessionId: string; linkedAgentIds: string[] }> };
          myFlights: { flights: Array<{ id: string; state: string }> };
          foreignFlight: { flights: unknown[] };
        };
      }).value;
      expect(val.sessions.sessions[0]?.nativeSessionId).toBe("codex-thread-1");
      expect(val.sessions.sessions[0]?.linkedAgentIds).toEqual(["codex-reviewer"]);
      expect(val.myFlights.flights.map((f) => f.id)).toEqual(["flt-own-1"]);
      expect(val.foreignFlight.flights).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test("scout_query address helpers are local-only, return structured diffs without cliCommand, and require explicit grant actions", async () => {
    const storeDir = makeTempDir();
    const storeOptions = { supportDirectory: storeDir };
    upsertA2AExposurePolicy(
      "vox",
      {
        workloadId: "wl_01j2k3m4n5p6q7r8s9t0v1w2x3",
        scope: "team",
        teamId: "core",
        slug: "vox",
        cardVisibility: "members",
        posture: "read-only",
        offlineQueue: "hub",
      },
      storeOptions,
    );

    const harness = await connectTestServer({
      profile: "query",
      addressServiceDeps: { storeOptions },
    });
    try {
      const result = await harness.client.callTool({
        name: "scout_query",
        arguments: {
          code: `
            const listed = await scout.address.list();
            const setPreview = await scout.address.previewSet({
              agent: "scout-review",
              scope: "team",
              team: "core",
              posture: "read-only",
            });
            const grantPreview = await scout.address.previewGrant({
              target: "vox",
              principal: "acct_teammate",
              actions: ["discover", "request"],
            });
            const unlistPreview = await scout.address.previewUnlist({ target: "vox" });
            return {
              listed,
              setPreview,
              grantPreview,
              unlistPreview,
              hasTeams: typeof scout.address.teams === "function",
            };
          `,
        },
      });
      expect(result.isError).not.toBe(true);
      const val = (result.structuredContent as {
        value: {
          listed: { local: Array<{ canonicalUrl: string | null }> };
          setPreview: Record<string, unknown>;
          grantPreview: Record<string, unknown>;
          unlistPreview: Record<string, unknown>;
          hasTeams: boolean;
        };
      }).value;

      expect(val.hasTeams).toBe(false);
      expect(val.listed.local[0]?.canonicalUrl).toBe("https://a2a.openscout.app/t/core/vox");
      expect(val.setPreview.dryRun).toBe(true);
      expect(val.setPreview.requiresApproval).toBe(true);
      expect(val.setPreview.cliCommand).toBeUndefined();
      expect(Array.isArray(val.setPreview.changes)).toBe(true);
      expect(val.grantPreview.cliCommand).toBeUndefined();
      expect(val.unlistPreview.cliCommand).toBeUndefined();

      // Store must remain completely unchanged.
      expect(Object.keys(readA2AExposureStore(storeOptions))).toEqual(["vox"]);

      // Omitted grant actions must be rejected (no silent default to all 3 actions).
      const missingActions = await harness.client.callTool({
        name: "scout_query",
        arguments: {
          code: `return await scout.address.previewGrant({ target: "vox", principal: "acct_teammate" });`,
        },
      });
      expect(missingActions.isError).toBe(true);
      const err = missingActions.structuredContent as { operation?: string; field?: string; retryable: boolean };
      expect(err.operation).toBe("address.previewGrant");
      expect(err.field).toBe("actions");
      expect(err.retryable).toBe(false);
    } finally {
      await harness.close();
    }
  });

  test("scout_query rejects unknown and hidden options and distinguishes return truncation from empty results", async () => {
    const harness = await connectTestServer({ profile: "query" });
    try {
      const cases = [
        { code: `return await scout.whoami({ senderId: "other" });`, op: "whoami", field: "senderId" },
        { code: `return await scout.agents({ currentDirectory: "/etc" });`, op: "agents", field: "currentDirectory" },
        { code: `return await scout.sessions({ allHosts: true });`, op: "sessions", field: "allHosts" },
        { code: `return await scout.address.list({ remote: true });`, op: "address.list", field: "remote" },
        { code: `return await scout.providers.snapshot({ refresh: true });`, op: "providers.snapshot", field: "refresh" },
      ];
      for (const c of cases) {
        const res = await harness.client.callTool({ name: "scout_query", arguments: { code: c.code } });
        expect(res.isError).toBe(true);
        const sc = res.structuredContent as { operation?: string; field?: string; retryable: boolean; truncated: boolean };
        expect(sc.operation).toBe(c.op);
        expect(sc.field).toBe(c.field);
        expect(sc.retryable).toBe(false);
        expect(sc.truncated).toBe(false);
      }

      // Empty result: ok=true, truncated=false.
      const empty = await harness.client.callTool({ name: "scout_query", arguments: { code: "return [];" } });
      expect(empty.isError).not.toBe(true);
      expect(empty.structuredContent).toMatchObject({ ok: true, value: [], truncated: false });

      // Oversized return (> 64 KiB): ok=false, truncated=true.
      const huge = await harness.client.callTool({
        name: "scout_query",
        arguments: { code: `return "x".repeat(70000);` },
      });
      expect(huge.isError).toBe(true);
      expect((huge.structuredContent as { truncated: boolean; retryable: boolean }).truncated).toBe(true);
      expect((huge.structuredContent as { retryable: boolean }).retryable).toBe(false);
    } finally {
      await harness.close();
    }
  });
});

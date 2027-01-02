import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  NORMALIZED_SESSION_SCHEMA,
  SCOUT_MCP_CORE_TOOL_NAMES,
  SCOUT_MCP_LOCAL_DEFAULT_TOOLS,
  SESSION_RAW_SLICE_SCHEMA,
  normalizedSessionJsonSchemas,
  type NormalizedSession,
  type ObservedSessionRadar,
  type SessionRawRef,
  type SessionRawSlice,
} from "@openscout/protocol";
import { SCOUT_QUERY_SESSION_TYPE_DEFS } from "./code-mode.ts";
import {
  listQuotaWatches,
  readA2AExposureStore,
  registerQuotaWatch,
  upsertA2AExposurePolicy,
} from "@openscout/runtime";
import type { ProviderUsageReport } from "../cli/commands/providers.ts";
import type { ScoutFlightRecord } from "../lib/core/broker/transport.ts";
import type { AddressQueryServiceDeps } from "./address-service.ts";
import { resolveLocalMcpProfile } from "./local-tool-profile.ts";
import { buildScoutMcpInstructions, createScoutMcpServer, SCOUT_COMPUTER_MCP_INSTRUCTIONS, SCOUT_QUERY_MCP_INSTRUCTIONS } from "./scout-mcp.ts";
import { createSharedScoutTools } from "./transport/shared-tools.ts";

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
  remotePrincipal?: boolean;
  profile?: string;
  toolFilter?: (name: string) => boolean;
  claudeRemaining?: number;
  codexRemaining?: number;
  sessionId?: string | null;
  agentEnv?: string | null;
  managedAgentFlag?: string;
  injectProviderIdentity?: boolean;
  watchStorePath?: string;
  senderId?: string;
  flights?: ScoutFlightRecord[];
  listFlightsImpl?: (filter?: { requesterSessionId?: string; requesterId?: string; state?: string; limit?: number; ownership?: "exact" | "causal" }) => Promise<{ flights: ScoutFlightRecord[]; totalMatched?: number; stateFiltered?: boolean; ownership?: "exact" | "causal" }>;
  useRealListFlights?: boolean;
  brokerUrl?: string;
  brokerSocketPath?: string;
  getFlightImpl?: (flightId: string) => Promise<ScoutFlightRecord | null>;
  searchAgentsDelayMs?: number;
  onSearchAgentsBrokerUrl?: (brokerUrl: string | undefined) => void;
  addressServiceDeps?: AddressQueryServiceDeps;
  toolUseQueryDeps?: NonNullable<Parameters<typeof createScoutMcpServer>[0]["dependencies"]>["toolUseQueryDeps"];
  onRefreshRequested?: () => void;
  onMeshOverviewCalled?: () => void;
  onCrewSummaryCalled?: () => void;
  onAskCalled?: () => void;
  askHandlerImpl?: NonNullable<Parameters<typeof createScoutMcpServer>[0]["dependencies"]>["scoutAskHandler"];
  defaultCurrentDirectory?: string;
  agentsOverride?: Array<Record<string, unknown>>;
  emptyProviders?: boolean;
  readNormalizedSessionImpl?: (input: Record<string, unknown>) => Promise<NormalizedSession>;
  readSessionRawSliceImpl?: (input: { rawRef: SessionRawRef; nodeId?: string }) => Promise<SessionRawSlice>;
  readSessionShareStatusImpl?: (input: { sessionId: string }) => Promise<Record<string, unknown>>;
} = {}) {
  const watchStorePath = options.watchStorePath ?? makeWatchStorePath();
  let claudeRem = options.claudeRemaining ?? 64;
  let codexRem = options.codexRemaining ?? 88;
  const senderId = options.senderId ?? "test-agent";
  const agentEnv = options.agentEnv === undefined ? senderId : options.agentEnv;
  const sessionId = options.sessionId === undefined ? "sess-test-1" : options.sessionId;
  const flights = options.flights ?? [];
  const resolvedProfile = options.toolFilter ? undefined : resolveLocalMcpProfile(options.profile ?? "query");

  const server = createScoutMcpServer({
    remotePrincipal: options.remotePrincipal,
    defaultCurrentDirectory: options.defaultCurrentDirectory ?? process.cwd(),
    ...(resolvedProfile ? { profile: resolvedProfile } : { toolFilter: options.toolFilter }),
    env: {
      PATH: process.env.PATH,
      ...(sessionId ? { OPENSCOUT_SESSION_ID: sessionId } : {}),
      ...(agentEnv ? { OPENSCOUT_AGENT: agentEnv } : {}),
      ...(options.managedAgentFlag ? { OPENSCOUT_MANAGED_AGENT: options.managedAgentFlag } : {}),
      ...(options.brokerSocketPath ? { OPENSCOUT_BROKER_SOCKET_PATH: options.brokerSocketPath } : {}),
      OPENSCOUT_HARNESS: "claude",
      OPENSCOUT_PROVIDER: "claude",
      OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1",
    },
    dependencies: {
      ...(options.toolUseQueryDeps ? { toolUseQueryDeps: options.toolUseQueryDeps } : {}),
      resolveBrokerUrl: () => options.brokerUrl ?? "http://127.0.0.1:43110",
      resolveSenderId: async () => senderId,
      getLocalNode: async () => ({ id: "node-local", name: "local", hostName: "local" }),
      loadMeshOverview: async () => {
        options.onMeshOverviewCalled?.();
        throw new Error("loadMeshOverview must never be called from query");
      },
      loadCrewSummary: async () => {
        options.onCrewSummaryCalled?.();
        throw new Error("loadCrewSummary must never be called from query");
      },
      searchAgents: async (input) => {
        options.onSearchAgentsBrokerUrl?.(input.brokerUrl);
        if (options.searchAgentsDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.searchAgentsDelayMs));
        }
        if (options.agentsOverride) {
          return options.agentsOverride as any;
        }
        return [
          {
            agentId: "codex-reviewer",
            label: "Codex Reviewer",
            defaultLabel: "Codex Reviewer",
            displayName: "Codex Reviewer",
            handle: "@codex-reviewer",
            selector: "@codex-reviewer",
            defaultSelector: "@codex-reviewer",
            state: "idle",
            registrationKind: "broker",
            routable: true,
            harness: "codex",
            model: "gpt-6.3-astra",
            workspace: "scout",
            node: "node-local",
            projectRoot: "/secret/project/root",
            transport: "codex_app_server",
            sessionId: "secret-session-id",
          } as any,
        ];
      },
      readSessionRadar: async () => makeRadar(),
      ...(options.readNormalizedSessionImpl ? { readNormalizedSession: options.readNormalizedSessionImpl } : {}),
      ...(options.readSessionRawSliceImpl ? { readSessionRawSlice: options.readSessionRawSliceImpl } : {}),
      ...(options.readSessionShareStatusImpl ? { readSessionShareStatus: options.readSessionShareStatusImpl } : {}),
      getFlight: async (_brokerUrl, flightId) =>
        options.getFlightImpl
          ? options.getFlightImpl(flightId)
          : flights.find((f) => f.id === flightId) ?? null,
      ...(options.useRealListFlights
        ? {}
        : {
            listFlights: async (_brokerUrl: string, filter?: { requesterSessionId?: string; requesterId?: string; state?: string; limit?: number; ownership?: "exact" | "causal" }) => {
              if (options.listFlightsImpl) return options.listFlightsImpl(filter);
              const filtered = flights.filter((f) => {
                if (filter?.requesterSessionId) {
                  const reqSession = typeof f.metadata?.requesterSessionId === "string" ? f.metadata.requesterSessionId : "";
                  return reqSession === filter.requesterSessionId;
                }
                if (filter?.requesterId) {
                  return f.requesterId === filter.requesterId;
                }
                return false;
              });
              return { flights: filtered, totalMatched: filtered.length, ownership: filter?.ownership ?? "exact" };
            },
          }),
      readProviderUsage: async (readOpts) => {
        if (readOpts.refresh) options.onRefreshRequested?.();
        if (options.emptyProviders) {
          return {
            generatedAt: NOW,
            providers: [],
            windows: [],
          } as any;
        }
        return makeUsageReport(claudeRem, codexRem);
      },
      providerQuotaWatchStorePath: watchStorePath,
      ...(options.injectProviderIdentity === false
        ? {}
        : {
          providerExecutionIdentity: {
            sessionId,
            harness: "claude",
            providerId: "claude",
          },
        }),
      providerNow: () => NOW,
      addressServiceDeps: options.addressServiceDeps,
      scoutAskHandler: options.askHandlerImpl ?? (async () => {
        options.onAskCalled?.();
        throw new Error("scoutAskHandler must never be reachable from query");
      }),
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

describe("providers and query MCP tools", () => {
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

  test("scout_code is removed, query is opt-in only, and neither is in defaults or hosted mcp:core", async () => {
    expect(SCOUT_MCP_LOCAL_DEFAULT_TOOLS).not.toContain("scout_code");
    expect(SCOUT_MCP_LOCAL_DEFAULT_TOOLS).not.toContain("query");
    expect(SCOUT_MCP_CORE_TOOL_NAMES).not.toContain("scout_code");
    expect(SCOUT_MCP_CORE_TOOL_NAMES).not.toContain("query");

    const defHarness = await connectTestServer({ profile: "default" });
    try {
      const names = (await defHarness.client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("scout_code");
      expect(names).not.toContain("query");

      const callOld = await defHarness.client.callTool({ name: "scout_code", arguments: {} });
      expect(callOld.isError).toBe(true);
      const callOptIn = await defHarness.client.callTool({ name: "query", arguments: { describe: "all" } });
      expect(callOptIn.isError).toBe(true);
    } finally {
      await defHarness.close();
    }

    const queryHarness = await connectTestServer({ profile: "query" });
    try {
      const tool = (await queryHarness.client.listTools()).tools.find((t) => t.name === "query");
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

  test("query supports zero-arg bounded brief, enforces code/describe mutual exclusion, and maintains grant parity", async () => {
    const harness = await connectTestServer({
      toolFilter: (name) => name === "query" || name === "whoami",
    });
    try {
      // Zero-arg `{}` returns bounded local brief strictly scoped to enabled grants (only whoami here).
      const zeroArg = await harness.client.callTool({ name: "query", arguments: {} });
      expect(zeroArg.isError).not.toBe(true);
      const brief = zeroArg.structuredContent as Record<string, any>;
      expect(brief.ok).toBe(true);
      expect(brief.mode).toBe("brief");
      expect(brief.schema).toBe("scout.query-brief/v1");
      expect(brief.next).toBeUndefined();
      expect(brief.whoami).toBeDefined();
      // Must NOT widen grants beyond toolFilter!
      expect(brief.agents).toBeUndefined();
      expect(brief.sessions).toBeUndefined();
      expect(brief.flights).toBeUndefined();
      expect(brief.providers).toBeUndefined();
      expect(brief.coverage).toMatchObject({ status: "complete", timedOut: [] });
      const briefText = (zeroArg.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(briefText).toContain("Scout Brief · complete");
      expect(briefText).toContain("Me: test-agent");
      expect(briefText.trim().startsWith("{")).toBe(false);

      const both = await harness.client.callTool({
        name: "query",
        arguments: { describe: "all", code: "return 1;" },
      });
      expect(both.isError).toBe(true);
      expect((both.structuredContent as { field?: string }).field).toBe("describe");

      const whitespaceBoth = await harness.client.callTool({
        name: "query",
        arguments: { describe: "core", code: "   " },
      });
      expect(whitespaceBoth.isError).toBe(true);
      expect((whitespaceBoth.structuredContent as { field?: string }).field).toBe("describe");

      const blankCode = await harness.client.callTool({
        name: "query",
        arguments: { code: "   \n\t " },
      });
      expect(blankCode.isError).toBe(true);
      expect((blankCode.structuredContent as { field?: string }).field).toBe("code");

      const described = await harness.client.callTool({
        name: "query",
        arguments: { describe: "all" },
      });
      expect(described.isError).not.toBe(true);
      const data = described.structuredContent as { ok: boolean; mode: string; section: string; operations: string[]; api?: string };
      const apiText = (described.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(data.ok).toBe(true);
      expect(data.mode).toBe("describe");
      expect(data.section).toBe("all");
      expect(data.api).toBeUndefined();
      expect(data.operations).toContain("whoami");
      expect(data.operations).toContain("address.list");
      expect(data.operations).not.toContain("agents");
      expect(data.operations).not.toContain("providers.snapshot");
      expect(apiText).toContain("whoami()");
      expect(apiText).not.toContain("agents(");
      expect(apiText).not.toContain("providers:");
      expect(apiText).not.toContain("ask(");

      const probe = await harness.client.callTool({
        name: "query",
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

  test("query agents and whoami return local candidates with exact projected fields and per-request brokerUrl without mesh or crew lookups", async () => {
    let meshCalls = 0;
    let crewCalls = 0;
    let seenBrokerUrl: string | undefined;
    const harness = await connectTestServer({
      profile: "query",
      onMeshOverviewCalled: () => { meshCalls += 1; },
      onCrewSummaryCalled: () => { crewCalls += 1; },
      onSearchAgentsBrokerUrl: (url) => { seenBrokerUrl = url; },
    });
    try {
      const res = await harness.client.callTool({
        name: "query",
        arguments: {
          code: `
            const me = await scout.whoami();
            const found = await scout.agents({ query: "codex", limit: 5 });
            return { me, found };
          `,
        },
      });
      expect(res.isError).not.toBe(true);
      expect(meshCalls).toBe(0);
      expect(crewCalls).toBe(0);
      expect(seenBrokerUrl).toBe("http://127.0.0.1:43110");
      const val = (res.structuredContent as {
        value: {
          me: { defaultSenderId: string; explicitAgentId: string | null; explicitSessionId: string | null };
          found: { total: number; candidates: Array<Record<string, unknown>> };
        };
      }).value;
      expect(val.me.defaultSenderId).toBe("test-agent");
      expect(val.me.explicitAgentId).toBe("test-agent");
      expect(val.me.explicitSessionId).toBe("sess-test-1");
      expect(val.found.total).toBe(1);
      expect(val.found.candidates[0]).toEqual({
        agentId: "codex-reviewer",
        label: "Codex Reviewer",
        displayName: "Codex Reviewer",
        handle: "@codex-reviewer",
        selector: "@codex-reviewer",
        state: "idle",
        registrationKind: "broker",
        routable: true,
        harness: "codex",
        model: "gpt-6.3-astra",
        workspace: "scout",
        node: "node-local",
      });
    } finally {
      await harness.close();
    }
  });

  test("query providers.snapshot and advise are strictly pure and never fall back to OPENSCOUT_AGENT watches", async () => {
    let refreshCalls = 0;
    const watchStorePath = makeWatchStorePath();
    const harness = await connectTestServer({
      profile: "query",
      claudeRemaining: 40,
      codexRemaining: 90,
      watchStorePath,
      onRefreshRequested: () => { refreshCalls += 1; },
    });
    try {
      const armed = await harness.client.callTool({
        name: "providers",
        arguments: { watch: { remainingBelow: 25, note: "Notify when low" } },
      });
      expect((armed.structuredContent as { watch: { watch: { status: string } } }).watch.watch.status).toBe("active");
      const beforeStoreBytes = readFileSync(watchStorePath, "utf8");

      harness.setBalances(10, 90);
      const queried = await harness.client.callTool({
        name: "query",
        arguments: {
          code: `
            const snap = await scout.providers.snapshot();
            const adv = await scout.providers.advise({ role: "code_review", bias: "balanced" });
            return {
              generatedAtType: typeof snap.generatedAt,
              posture: snap.self.posture,
              watchCount: snap.watches.length,
              watchStatus: snap.watches[0]?.status,
              recommendation: adv.recommendation,
              confidenceType: typeof adv.confidence,
              hasWatchFn: typeof scout.providers.watch === "function",
              hasUnwatchFn: typeof scout.providers.unwatch === "function",
            };
          `,
        },
      });
      expect(queried.isError).not.toBe(true);
      const value = (queried.structuredContent as { value: Record<string, unknown> }).value;
      expect(value.generatedAtType).toBe("number");
      expect(value.confidenceType).toBe("string");
      expect(value.posture).toBe("conserve");
      expect(value.watchCount).toBe(1);
      expect(value.watchStatus).toBe("active");
      expect(value.recommendation).toBe("delegate");
      expect(value.hasWatchFn).toBe(false);
      expect(value.hasUnwatchFn).toBe(false);
      expect(refreshCalls).toBe(0);

      expect(readFileSync(watchStorePath, "utf8")).toBe(beforeStoreBytes);
      const remaining = listQuotaWatches({
        filePath: watchStorePath,
        ownerSessionId: "sess-test-1",
        activeOnly: true,
        now: NOW,
      });
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.status).toBe("active");
    } finally {
      await harness.close();
    }

    // Seed an agent-keyed watch and a foreign-session watch in the SAME store, then query with
    // OPENSCOUT_AGENT="agent-only" and NO sessionId (and no injected providerExecutionIdentity).
    const seededStore = makeWatchStorePath();
    const pool = {
      poolId: "app:claude",
      providerId: "claude",
      routingProviderId: "claude",
      label: "Claude",
      plan: "Max",
      accountId: null,
      endpointId: null,
      harness: "claude",
      windows: [{
        label: "5h",
        usedPercent: 30,
        percentRemaining: 70,
        windowMs: 5 * 3600_000,
        resetAt: NOW + 3 * 3600_000,
        resetIn: "in 3h",
        freshness: { ageMs: 10_000, label: "10s ago" },
      }],
    };
    await registerQuotaWatch({
      ownerSessionId: "agent-only",
      pool,
      pools: [pool],
      identity: { sessionId: "agent-only", harness: "claude", providerId: "claude" },
      remainingBelow: 20,
      note: "Seeded by agent name",
      now: NOW,
      filePath: seededStore,
    });
    await registerQuotaWatch({
      ownerSessionId: "foreign-session",
      pool,
      pools: [pool],
      identity: { sessionId: "foreign-session", harness: "claude", providerId: "claude" },
      remainingBelow: 20,
      note: "Foreign session watch",
      now: NOW,
      filePath: seededStore,
    });

    const agentOnly = await connectTestServer({
      profile: "query",
      sessionId: null,
      agentEnv: "agent-only",
      senderId: "agent-only",
      injectProviderIdentity: false,
      watchStorePath: seededStore,
    });
    try {
      const res = await agentOnly.client.callTool({
        name: "query",
        arguments: {
          code: `
            const snap = await scout.providers.snapshot();
            return { watchScope: snap.watchScope, watches: snap.watches };
          `,
        },
      });
      expect(res.isError).not.toBe(true);
      expect((res.structuredContent as { value: { watchScope: string; watches: unknown } }).value).toEqual({
        watchScope: "unavailable",
        watches: null,
      });
    } finally {
      await agentOnly.close();
    }
  });

  test("query enforces local metadata only for sessions, positive requester ownership for flights, and propagates broker errors", async () => {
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
        metadata: { requesterSessionId: "sess-test-1" },
      },
      {
        id: "flt-own-completed",
        invocationId: "inv-own-completed",
        requesterId: "test-agent",
        targetAgentId: "codex-reviewer",
        state: "completed",
        startedAt: NOW - 12_000,
        completedAt: NOW - 9_000,
        summary: "SECRET COMPLETED SUMMARY",
        output: "SECRET COMPLETED OUTPUT",
      },
      {
        id: "flt-target-only",
        invocationId: "inv-target-only",
        requesterId: "someone-else",
        targetAgentId: "test-agent",
        state: "running",
        startedAt: NOW - 8_000,
        summary: "SECRET TARGET ONLY SUMMARY",
        output: "SECRET TARGET ONLY OUTPUT",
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
        name: "query",
        arguments: {
          code: `
            const sessions = await scout.sessions({ activeOnly: true });
            const myFlights = await scout.flights();
            const targetOnlyFlight = await scout.flights({ flightId: "flt-target-only" });
            const foreignFlight = await scout.flights({ flightId: "flt-other-1" });
            return { sessions, myFlights, targetOnlyFlight, foreignFlight };
          `,
        },
      });
      expect(res.isError).not.toBe(true);
      const raw = JSON.stringify(res.structuredContent);
      expect(raw).not.toContain("SECRET UNTRUSTED");
      expect(raw).not.toContain("SECRET BLOCKER");
      expect(raw).not.toContain("SECRET OWN SUMMARY");
      expect(raw).not.toContain("SECRET OWN OUTPUT");
      expect(raw).not.toContain("flt-target-only");
      expect(raw).not.toContain("flt-other-1");

      const val = (res.structuredContent as {
        value: {
          sessions: { sessions: Array<{ nativeSessionId: string; linkedAgentIds: string[] }> };
          myFlights: { flights: Array<{ id: string; state: string }> };
          targetOnlyFlight: { flights: unknown[] };
          foreignFlight: { flights: unknown[] };
        };
      }).value;
      expect(val.sessions.sessions[0]?.nativeSessionId).toBe("codex-thread-1");
      expect(val.sessions.sessions[0]?.linkedAgentIds).toEqual(["codex-reviewer"]);
      expect(val.myFlights.flights.map((f) => f.id)).toEqual(["flt-own-1"]);
      expect(val.targetOnlyFlight.flights).toEqual([]);
      expect(val.foreignFlight.flights).toEqual([]);
    } finally {
      await harness.close();
    }

    // Shared-project caller with no explicit agent/session identity fails closed (returns empty).
    const unattributed = await connectTestServer({
      profile: "query",
      sessionId: null,
      agentEnv: null,
      senderId: "test-agent",
      flights,
    });
    try {
      const res = await unattributed.client.callTool({
        name: "query",
        arguments: { code: "return await scout.flights();" },
      });
      expect(res.isError).not.toBe(true);
      expect((res.structuredContent as { value: { ownerId: string | null; ownerScope: string; totalMatched: number; truncated: boolean; flights: unknown[] } }).value).toEqual({
        ownerId: null,
        ownerScope: "unavailable",
        totalMatched: 0,
        truncated: false,
        flights: [],
      });
    } finally {
      await unattributed.close();
    }

    // Boolean OPENSCOUT_MANAGED_AGENT="1" without an explicit agent/session id must never act as
    // requesterId "1", must return ownerId=null + empty results, and must perform zero broker reads.
    let brokerReadCount = 0;
    const managedFlagOnly = await connectTestServer({
      profile: "query",
      sessionId: null,
      agentEnv: null,
      managedAgentFlag: "1",
      senderId: "test-agent",
      flights: [
        {
          id: "flt-flag-1",
          invocationId: "inv-flag-1",
          requesterId: "1",
          targetAgentId: "another-agent",
          state: "running",
          startedAt: NOW - 1_000,
        },
      ],
      listFlightsImpl: async () => {
        brokerReadCount += 1;
        return {
          flights: [{
            id: "flt-flag-1",
            invocationId: "inv-flag-1",
            requesterId: "1",
            targetAgentId: "another-agent",
            state: "running",
            startedAt: NOW - 1_000,
          }],
          totalMatched: 1,
        };
      },
      getFlightImpl: async () => {
        brokerReadCount += 1;
        return {
          id: "flt-flag-1",
          invocationId: "inv-flag-1",
          requesterId: "1",
          targetAgentId: "another-agent",
          state: "running",
          startedAt: NOW - 1_000,
        };
      },
    });
    try {
      const res = await managedFlagOnly.client.callTool({
        name: "query",
        arguments: {
          code: `
            const listed = await scout.flights();
            const direct = await scout.flights({ flightId: "flt-flag-1" });
            return { listed, direct };
          `,
        },
      });
      expect(res.isError).not.toBe(true);
      expect(brokerReadCount).toBe(0);
      expect((res.structuredContent as { value: Record<string, unknown> }).value).toEqual({
        listed: { ownerId: null, ownerScope: "unavailable", totalMatched: 0, truncated: false, flights: [] },
        direct: { ownerId: null, ownerScope: "unavailable", totalMatched: 0, truncated: false, flights: [] },
      });
    } finally {
      await managedFlagOnly.close();
    }

    // Agent-only scope (no sessionId) queries by requesterId and returns completed flights too.
    const agentScoped = await connectTestServer({
      profile: "query",
      sessionId: null,
      agentEnv: "test-agent",
      senderId: "test-agent",
      flights,
    });
    try {
      const res = await agentScoped.client.callTool({
        name: "query",
        arguments: { code: `return await scout.flights({ state: "completed" });` },
      });
      expect(res.isError).not.toBe(true);
      expect((res.structuredContent as { value: { ownerId: string; ownerScope: string; flights: Array<{ id: string }> } }).value).toMatchObject({
        ownerId: "test-agent",
        ownerScope: "agent",
        totalMatched: 1,
      });
      expect(((res.structuredContent as { value: { flights: Array<{ id: string }> } }).value.flights).map((f) => f.id)).toEqual(["flt-own-completed"]);
    } finally {
      await agentScoped.close();
    }

    // Broker unavailability propagates as a retryable operation error instead of empty list.
    const downBroker = await connectTestServer({
      profile: "query",
      senderId: "test-agent",
      listFlightsImpl: async () => { throw new Error("ECONNREFUSED 127.0.0.1:43110"); },
    });
    try {
      const res = await downBroker.client.callTool({
        name: "query",
        arguments: { code: "return await scout.flights();" },
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        ok: false,
        operation: "flights",
        retryable: true,
        truncated: false,
      });
    } finally {
      await downBroker.close();
    }
  });

  test("shared MCP connections preserve per-client identity, sessions broker, and scoped /v1/flights inside query worker callbacks", async () => {
    const seenPathsOne: string[] = [];
    const seenPathsTwo: string[] = [];
    const brokerOne = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        seenPathsOne.push(`${u.pathname}${u.search}`);
        if (u.pathname === "/v1/observed-sessions/radar") {
          return Response.json({
            schema: "scout.session-radar/v1",
            scannedAt: NOW,
            nodeId: "node-one",
            availability: "available",
            sources: [],
            totalMatched: 1,
            truncated: false,
            sessions: [{
              identity: { nodeId: "node-one", harness: "claude", nativeSessionId: "nat-one" },
              links: [{ kind: "agent", id: "client-one" }],
              title: "SECRET ONE",
              cwd: "/tmp/client-one",
              repoName: "repo-one",
              branch: "main",
              activity: { state: "working", lastActivityAt: NOW, ageSeconds: 1, activeTool: null },
              headline: "SECRET HEADLINE ONE",
              changedFileCount: 1,
              hasBlocker: false,
            }],
          });
        }
        if (u.pathname === "/v1/flights" && u.searchParams.get("requesterSessionId") === "sess-one") {
          return Response.json({
            ownership: "exact",
            flights: [{
              id: "flt-one",
              invocationId: "inv-one",
              requesterId: "client-one",
              targetAgentId: "reviewer",
              state: "running",
              startedAt: NOW,
              output: "SECRET OUTPUT ONE",
            }],
            invocations: [],
          });
        }
        return Response.json({ error: "unexpected" }, { status: 404 });
      },
    });
    const brokerTwo = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        seenPathsTwo.push(`${u.pathname}${u.search}`);
        if (u.pathname === "/v1/observed-sessions/radar") {
          return Response.json({
            schema: "scout.session-radar/v1",
            scannedAt: NOW,
            nodeId: "node-two",
            availability: "available",
            sources: [],
            totalMatched: 1,
            truncated: false,
            sessions: [{
              identity: { nodeId: "node-two", harness: "codex", nativeSessionId: "nat-two" },
              links: [{ kind: "agent", id: "client-two" }],
              title: "SECRET TWO",
              cwd: "/tmp/client-two",
              repoName: "repo-two",
              branch: "dev",
              activity: { state: "idle", lastActivityAt: NOW, ageSeconds: 2, activeTool: null },
              headline: "SECRET HEADLINE TWO",
              changedFileCount: 0,
              hasBlocker: false,
            }],
          });
        }
        if (u.pathname === "/v1/flights" && u.searchParams.get("requesterSessionId") === "sess-two") {
          return Response.json({
            ownership: "exact",
            flights: [{
              id: "flt-two",
              invocationId: "inv-two",
              requesterId: "client-two",
              targetAgentId: "reviewer",
              state: "completed",
              startedAt: NOW,
              output: "SECRET OUTPUT TWO",
            }],
            invocations: [],
          });
        }
        return Response.json({ error: "unexpected" }, { status: 404 });
      },
    });

    const shared = createSharedScoutTools(
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        OPENSCOUT_AGENT: "base-agent",
        OPENSCOUT_SESSION_ID: "sess-base",
        OPENSCOUT_BROKER_URL: "http://127.0.0.1:1",
      },
      resolveLocalMcpProfile("query"),
    );

    const makeScope = () => ({
      notify: async () => {},
      lifetime: new AbortController().signal,
      flights: new Set<string>(),
    });

    const serverOne = shared.connect({
      currentDirectory: "/tmp/client-one",
      scope: makeScope(),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        OPENSCOUT_AGENT: "client-one",
        OPENSCOUT_SESSION_ID: "sess-one",
        OPENSCOUT_BROKER_URL: brokerOne.url.toString().replace(/\/$/, ""),
      },
    });
    const serverTwo = shared.connect({
      currentDirectory: "/tmp/client-two",
      scope: makeScope(),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        OPENSCOUT_AGENT: "client-two",
        OPENSCOUT_SESSION_ID: "sess-two",
        OPENSCOUT_BROKER_URL: brokerTwo.url.toString().replace(/\/$/, ""),
      },
    });

    const clientOne = new Client({ name: "shared-one", version: "1.0.0" });
    const clientTwo = new Client({ name: "shared-two", version: "1.0.0" });
    const [c1, s1] = InMemoryTransport.createLinkedPair();
    const [c2, s2] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      serverOne.connect(s1),
      clientOne.connect(c1),
      serverTwo.connect(s2),
      clientTwo.connect(c2),
    ]);

    try {
      const snippet = `
        const [me, sessions, flights] = await Promise.all([
          scout.whoami(),
          scout.sessions(),
          scout.flights(),
        ]);
        return { me, sessions, flights };
      `;
      const [resOne, resTwo] = await Promise.all([
        clientOne.callTool({ name: "query", arguments: { code: snippet } }),
        clientTwo.callTool({ name: "query", arguments: { code: snippet } }),
      ]);
      expect(resOne.isError).not.toBe(true);
      expect(resTwo.isError).not.toBe(true);
      const valOne = (resOne.structuredContent as { value: any }).value;
      const valTwo = (resTwo.structuredContent as { value: any }).value;

      expect(valOne.me.defaultSenderId).toBe("client-one");
      expect(valOne.me.explicitAgentId).toBe("client-one");
      expect(valOne.me.explicitSessionId).toBe("sess-one");
      expect(valOne.me.currentDirectory).toBe("/tmp/client-one");
      expect(valOne.sessions.nodeId).toBe("node-one");
      expect(valOne.sessions.sessions.map((s: any) => s.nativeSessionId)).toEqual(["nat-one"]);
      expect(valOne.flights.ownerScope).toBe("session");
      expect(valOne.flights.flights.map((f: any) => f.id)).toEqual(["flt-one"]);

      expect(valTwo.me.defaultSenderId).toBe("client-two");
      expect(valTwo.me.explicitAgentId).toBe("client-two");
      expect(valTwo.me.explicitSessionId).toBe("sess-two");
      expect(valTwo.me.currentDirectory).toBe("/tmp/client-two");
      expect(valTwo.sessions.nodeId).toBe("node-two");
      expect(valTwo.sessions.sessions.map((s: any) => s.nativeSessionId)).toEqual(["nat-two"]);
      expect(valTwo.flights.ownerScope).toBe("session");
      expect(valTwo.flights.flights.map((f: any) => f.id)).toEqual(["flt-two"]);

      // Neither broker was ever asked for the unscoped /v1/snapshot endpoint.
      expect(seenPathsOne.some((p) => p.startsWith("/v1/snapshot"))).toBe(false);
      expect(seenPathsTwo.some((p) => p.startsWith("/v1/snapshot"))).toBe(false);
      expect(seenPathsOne.some((p) => p.startsWith("/v1/flights?requesterSessionId=sess-one"))).toBe(true);
      expect(seenPathsTwo.some((p) => p.startsWith("/v1/flights?requesterSessionId=sess-two"))).toBe(true);
    } finally {
      await Promise.all([clientOne.close(), clientTwo.close(), serverOne.close(), serverTwo.close()]);
      brokerOne.stop(true);
      brokerTwo.stop(true);
    }
  });

  test("query address helpers are local-only, return structured diffs without cliCommand, match describe types, and require explicit grant actions", async () => {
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
        name: "query",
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
            const ungrantPreview = await scout.address.previewUngrant({ target: "vox", principal: "acct_teammate" });
            return {
              listed,
              updatedAtType: typeof listed.local[0]?.updatedAt,
              setPreview,
              grantPreview,
              unlistPreview,
              ungrantPreview,
              hasTeams: typeof scout.address.teams === "function",
            };
          `,
        },
      });
      expect(result.isError).not.toBe(true);
      const val = (result.structuredContent as {
        value: {
          listed: { local: Array<{ canonicalUrl: string | null; updatedAt: string }> };
          updatedAtType: string;
          setPreview: Record<string, unknown>;
          grantPreview: Record<string, unknown>;
          unlistPreview: Record<string, unknown>;
          ungrantPreview: Record<string, unknown>;
          hasTeams: boolean;
        };
      }).value;

      expect(val.hasTeams).toBe(false);
      expect(val.updatedAtType).toBe("string");
      expect(val.listed.local[0]?.canonicalUrl).toBe("https://a2a.openscout.app/t/core/vox");
      expect(val.setPreview.dryRun).toBe(true);
      expect(val.setPreview.requiresApproval).toBe(true);
      expect(val.setPreview.cliCommand).toBeUndefined();
      expect(Array.isArray(val.setPreview.changes)).toBe(true);
      expect(val.grantPreview.cliCommand).toBeUndefined();
      expect(val.unlistPreview.cliCommand).toBeUndefined();
      expect(val.ungrantPreview.before).toBeNull();
      expect(val.ungrantPreview.intendedRevoke).toEqual({ principalId: "acct_teammate" });
      expect(val.ungrantPreview.changes).toEqual([]);
      expect(typeof val.ungrantPreview.note).toBe("string");

      expect(Object.keys(readA2AExposureStore(storeOptions))).toEqual(["vox"]);

      const missingActions = await harness.client.callTool({
        name: "query",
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

  test("query rejects unknown/hidden options and classifies timeouts, truncation, and ordinary errors explicitly", async () => {
    const harness = await connectTestServer({ profile: "query", searchAgentsDelayMs: 1_500 });
    try {
      const cases = [
        { code: `return await scout.whoami({ senderId: "other" });`, op: "whoami", field: "senderId" },
        { code: `return await scout.agents({ currentDirectory: "/etc" });`, op: "agents", field: "currentDirectory" },
        { code: `return await scout.sessions({ allHosts: true });`, op: "sessions", field: "allHosts" },
        { code: `return await scout.address.list({ remote: true });`, op: "address.list", field: "remote" },
        { code: `return await scout.providers.snapshot({ refresh: true });`, op: "providers.snapshot", field: "refresh" },
      ];
      for (const c of cases) {
        const res = await harness.client.callTool({ name: "query", arguments: { code: c.code } });
        expect(res.isError).toBe(true);
        const sc = res.structuredContent as { operation?: string; field?: string; retryable: boolean; truncated: boolean };
        expect(sc.operation).toBe(c.op);
        expect(sc.field).toBe(c.field);
        expect(sc.retryable).toBe(false);
        expect(sc.truncated).toBe(false);
      }

      // Empty result: ok=true, truncated=false.
      const empty = await harness.client.callTool({ name: "query", arguments: { code: "return [];" } });
      expect(empty.isError).not.toBe(true);
      expect(empty.structuredContent).toMatchObject({ ok: true, value: [], truncated: false });

      // Ordinary error mentioning "65536" must NOT be misclassified as truncated.
      const ordinary = await harness.client.callTool({
        name: "query",
        arguments: { code: `throw new Error("port 65536 out of range");` },
      });
      expect(ordinary.isError).toBe(true);
      expect(ordinary.structuredContent).toMatchObject({ ok: false, truncated: false, retryable: false });

      // Real 1s sandbox timeout sets retryable=true, truncated=false.
      const timedOut = await harness.client.callTool({
        name: "query",
        arguments: { code: `return await scout.agents({ query: "codex" });`, timeoutMs: 1_000 },
      });
      expect(timedOut.isError).toBe(true);
      expect(timedOut.structuredContent).toMatchObject({ ok: false, retryable: true, truncated: false });

      // Oversized return (> 64 KiB): ok=false, truncated=true, retryable=false.
      const huge = await harness.client.callTool({
        name: "query",
        arguments: { code: `return "x".repeat(70000);` },
      });
      expect(huge.isError).toBe(true);
      expect(huge.structuredContent).toMatchObject({ ok: false, truncated: true, retryable: false });
    } finally {
      await harness.close();
    }
  });

  test("caught operation errors inside user snippets unwrap __SCOUT_QUERY_ERR__ into clean Error fields", async () => {
    const harness = await connectTestServer({
      profile: "query",
      listFlightsImpl: async () => { throw new Error("Broker is not reachable at http://127.0.0.1:43110 (instance: prod)."); },
    });
    try {
      const caught = await harness.client.callTool({
        name: "query",
        arguments: {
          code: `
            try {
              await scout.flights();
              return { caught: false };
            } catch (err) {
              return {
                caught: true,
                message: err.message,
                operation: err.operation,
                retryable: err.retryable,
              };
            }
          `,
        },
      });
      expect(caught.isError).not.toBe(true);
      expect(caught.structuredContent).toMatchObject({
        ok: true,
        value: {
          caught: true,
          operation: "flights",
          retryable: true,
        },
      });
      const val = (caught.structuredContent as { value: { message: string } }).value;
      expect(val.message).toContain("Broker is not reachable");
      expect(val.message).not.toContain("__SCOUT_QUERY_ERR__");

      // Uncaught operation errors still preserve structured metadata on the outer envelope.
      const uncaught = await harness.client.callTool({
        name: "query",
        arguments: { code: `return await scout.flights();` },
      });
      expect(uncaught.isError).toBe(true);
      expect(uncaught.structuredContent).toMatchObject({
        ok: false,
        operation: "flights",
        retryable: true,
      });
      expect(String((uncaught.structuredContent as { error: string }).error)).not.toContain("__SCOUT_QUERY_ERR__");

      // ES modules with `export default` in comments or named self-referencing default functions work without rewriting.
      const commentModule = await harness.client.callTool({
        name: "query",
        arguments: { code: `/*\nexport default async () => 0;\n*/\nexport default async function solve({ scout }) { return solve.name === "solve" ? 42 : 0; }` },
      });
      expect(commentModule.isError).not.toBe(true);
      expect(commentModule.structuredContent).toMatchObject({ ok: true, value: 42 });

      // Guest prototype pollution (Object.prototype AND WeakMap.prototype) cannot spoof structured host error classification.
      const spoofed = await harness.client.callTool({
        name: "query",
        arguments: {
          code: `
            Object.prototype.__scoutQueryPayload = { operation: "flights", retryable: true, message: "spoofed" };
            WeakMap.prototype.get = () => '__SCOUT_QUERY_ERR__:{"operation":"flights","retryable":true,"message":"spoofed"}';
            throw new Error("ordinary guest failure");
          `,
        },
      });
      expect(spoofed.isError).toBe(true);
      expect(spoofed.structuredContent).toMatchObject({ ok: false, retryable: false });
      expect((spoofed.structuredContent as { operation?: string }).operation).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  test("buildScoutMcpInstructions scopes server instructions strictly to enabled tool groups", () => {
    const coord = buildScoutMcpInstructions(resolveLocalMcpProfile("coordination").includes, { env: {} });
    expect(coord).toContain("`ask`");
    expect(coord).toContain("`work_start`");
    expect(coord).toContain("`scout work --swarm`");
    expect(coord).toContain("`scout-swarm/SKILL.md`");
    expect(coord).toContain("feedback_send");
    expect(coord).toContain("noteOnly=true");
    expect(coord).toContain("scout extensions --json");
    expect(coord).not.toContain("scua_browser_");
    expect(coord).not.toContain("scua_drive_");
    expect(coord).not.toContain("scua_wm_");
    expect(coord).not.toContain("`query`");

    const coordQuery = buildScoutMcpInstructions(resolveLocalMcpProfile("coordination,query").includes, { env: {} });
    expect(coordQuery).toContain("`ask`");
    expect(coordQuery).toContain("`query`");
    expect(coordQuery).not.toContain("scua_");

    const compQuery = buildScoutMcpInstructions(resolveLocalMcpProfile("computer,query").includes, { env: {} });
    expect(compQuery).toContain("scua_browser_open");
    expect(compQuery).toContain("scua_drive_begin");
    expect(compQuery).toContain("`query`");
    expect(compQuery).not.toContain("`ask`");
    expect(compQuery).not.toContain("scout extensions --json");
    expect(compQuery).not.toContain("`work_start`");

    const compTasks = buildScoutMcpInstructions(resolveLocalMcpProfile("computer,tasks").includes, { env: {} });
    expect(compTasks).toContain("scua_drive_begin");
    expect(compTasks).toContain("`board_read`");
    expect(compTasks).not.toContain("`ask`");
    expect(compTasks).not.toContain("`work_start`");

    const lean = buildScoutMcpInstructions(resolveLocalMcpProfile("lean").includes, { env: {} });
    expect(lean).toContain("`ask`");
    expect(lean).not.toContain("`work_start`");

    const workStartOnly = buildScoutMcpInstructions((name) => name === "work_start", { env: {} });
    expect(workStartOnly).toContain("`work_start`");
    expect(workStartOnly).toContain("`scout-swarm/SKILL.md`");
    expect(workStartOnly).not.toContain("`ask`");

    const browserOnly = buildScoutMcpInstructions((name) => name === "scua_browser_open", { env: {} });
    expect(browserOnly).toContain("scua_browser_open");
    expect(browserOnly).not.toContain("scua_browser_snapshot");
    expect(browserOnly).not.toContain("scua_drive_");
    expect(browserOnly).not.toContain("scua_wm_");

    const getOnly = buildScoutMcpInstructions((name) => name === "flight_get", { env: {} });
    expect(getOnly).toContain("`flight_get`");
    expect(getOnly).not.toContain("`wait`");
    expect(getOnly).not.toContain("`ask`");

    const boardReadOnly = buildScoutMcpInstructions((name) => name === "board_read", { env: {} });
    expect(boardReadOnly).toContain("`board_read`");
    expect(boardReadOnly).not.toContain("`task_claim`");
    expect(boardReadOnly).not.toContain("`task_release`");

    const replyOnly = buildScoutMcpInstructions((name) => name === "reply", { env: {} });
    expect(replyOnly).toContain("`reply`");
    expect(replyOnly).not.toContain("`ask`");
    expect(replyOnly).not.toContain("`wait`");

    const queryOnly = buildScoutMcpInstructions((name) => name === "query", { env: {} });
    expect(queryOnly).toBe(SCOUT_QUERY_MCP_INSTRUCTIONS);
    expect(queryOnly).not.toContain("feedback_send");
    expect(buildScoutMcpInstructions((name) => name === "feedback_send", { env: {} })).toContain("noteOnly=true");
    expect(buildScoutMcpInstructions((name) => name === "ask", { env: {} })).not.toContain("feedback_send");
    expect(buildScoutMcpInstructions((name) => name === "ask", { env: {} })).not.toContain("`work_start`");

    const computer = buildScoutMcpInstructions(resolveLocalMcpProfile("computer").includes, { env: {} });
    expect(computer).toBe(SCOUT_COMPUTER_MCP_INSTRUCTIONS);

    expect(buildScoutMcpInstructions(() => false, { env: {} })).toBe("");
  });

  test("searchScoutAgentsForMcp with explicit brokerUrl sends zero traffic to the process-default broker and avoids duplicate snapshot/roster loads", async () => {
    const seenA: string[] = [];
    const seenB: string[] = [];
    const makeBrokerServer = (nodeId: string, agentId: string, seen: string[]) => Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        seen.push(`${url.pathname}${url.search}`);
        const head = { nodeId, storeId: "store", storeEpoch: 1, seq: 1, minSeq: 0, schemaVersion: 1 };
        if (url.pathname === "/v1/spine/head") return Response.json(head);
        const page = (item: unknown) => Response.json({ items: [item], hasMore: false, nextCursor: null, head });
        if (url.pathname === "/v1/spine/nodes") return page({ id: nodeId, name: nodeId, hostName: nodeId });
        if (url.pathname === "/v1/spine/actor") return page({
          id: agentId, kind: "agent", displayName: `Agent ${agentId}`, handle: agentId, authorityNodeId: nodeId,
        });
        if (url.pathname === "/v1/spine/endpoint") return page({
          id: `ep-${agentId}`, actorId: agentId, nodeId, harness: "codex", state: "idle",
        });
        if (url.pathname === "/v1/roster") {
          return Response.json({ agents: [] });
        }
        if (url.pathname === "/v1/aliases") {
          return Response.json({ bindings: [] });
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    });

    const brokerA = makeBrokerServer("node-a", "agent-a", seenA);
    const brokerB = makeBrokerServer("node-b", "agent-b", seenB);
    const prevBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
    const prevSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH;
    const prevSupportDir = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
    const prevControlHome = process.env.OPENSCOUT_CONTROL_HOME;
    const prevHome = process.env.HOME;
    const isolatedDir = makeTempDir();
    // The search also scans the home directory for projects; keep it off this host's.
    process.env.HOME = isolatedDir;
    process.env.OPENSCOUT_BROKER_URL = brokerA.url.toString().replace(/\/$/, "");
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = "/nonexistent/scout-test-a.sock";
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(isolatedDir, "support");
    process.env.OPENSCOUT_CONTROL_HOME = join(isolatedDir, "control");

    try {
      const { searchScoutAgentsForMcp } = await import("./agent-directory.ts");
      const results = await searchScoutAgentsForMcp({
        currentDirectory: isolatedDir,
        brokerUrl: brokerB.url.toString().replace(/\/$/, ""),
      });

      expect(results.some((entry) => entry.agentId === "agent-b")).toBe(true);
      expect(results.some((entry) => entry.agentId === "agent-a")).toBe(false);
      // Zero requests leaked to process-default broker A.
      expect(seenA).toEqual([]);
      expect(seenB.filter(path => path.startsWith("/v1/spine/actor"))).toHaveLength(1);
      expect(seenB.some(path => /^\/v1\/(snapshot|message|flight|invocation)/.test(path))).toBe(false);
      expect(seenB.filter((path) => path.startsWith("/v1/roster")).length).toBeLessThanOrEqual(1);
    } finally {
      if (prevBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
      else process.env.OPENSCOUT_BROKER_URL = prevBrokerUrl;
      if (prevSocketPath === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
      else process.env.OPENSCOUT_BROKER_SOCKET_PATH = prevSocketPath;
      if (prevSupportDir === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
      else process.env.OPENSCOUT_SUPPORT_DIRECTORY = prevSupportDir;
      if (prevControlHome === undefined) delete process.env.OPENSCOUT_CONTROL_HOME;
      else process.env.OPENSCOUT_CONTROL_HOME = prevControlHome;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      brokerA.stop(true);
      brokerB.stop(true);
    }
  });

  test("query flights forwards state filter, reports truncated when older backend truncates, and never widens session flightId lookup to agent scope", async () => {
    const seenFilters: Array<{ requesterSessionId?: string; requesterId?: string; flightId?: string; state?: string; limit?: number }> = [];
    const harness = await connectTestServer({
      profile: "query",
      sessionId: "sess-caller-1",
      agentEnv: "agent-caller-1",
      listFlightsImpl: async (filter) => {
        seenFilters.push(filter ?? {});
        if (filter?.state === "failed") {
          // Simulate a broker that supports exact ownership but ignores `state` and returns 1 completed flight out of 250 total.
          return {
            ownership: "exact",
            totalMatched: 250,
            flights: [
              {
                id: "flt-old-1",
                invocationId: "inv-old-1",
                requesterId: "agent-caller-1",
                targetAgentId: "worker-1",
                state: "completed",
                startedAt: 100,
              },
            ],
          };
        }
        // Session-scoped exact lookup misses `flt-agent-only` (owned by another session of the same agent).
        return { ownership: "exact", totalMatched: 0, flights: [] };
      },
      getFlightImpl: async (flightId) => {
        if (flightId === "flt-agent-only") {
          return {
            id: "flt-agent-only",
            invocationId: "inv-agent-only",
            requesterId: "agent-caller-1",
            targetAgentId: "worker-1",
            state: "completed",
            startedAt: 200,
          };
        }
        return null;
      },
    });

    try {
      const res = await harness.client.callTool({
        name: "query",
        arguments: {
          code: `
            const filtered = await scout.flights({ state: "failed", limit: 10 });
            const exact = await scout.flights({ flightId: "flt-agent-only" });
            return { filtered, exact };
          `,
        },
      });
      expect(res.isError).not.toBe(true);
      const val = (res.structuredContent as { value: any }).value;

      // Backend received both the state filter and exact flightId filter.
      expect(seenFilters.some((f) => f.state === "failed")).toBe(true);
      expect(seenFilters.some((f) => f.flightId === "flt-agent-only" && f.limit === 1)).toBe(true);
      // Older backend ignored `state` on a truncated page -> truncated MUST stay true.
      expect(val.filtered.flights).toEqual([]);
      expect(val.filtered.truncated).toBe(true);

      // Session-scoped flightId lookup MUST NOT silently widen to agent scope when session misses.
      expect(val.exact.ownerScope).toBe("session");
      expect(val.exact.ownerId).toBe("sess-caller-1");
      expect(val.exact.flights).toEqual([]);
    } finally {
      await harness.close();
    }

    // Agent-only caller (no explicit sessionId) still resolves its own agent-scoped flightId cleanly.
    const agentOnlyHarness = await connectTestServer({
      profile: "query",
      sessionId: null,
      agentEnv: "agent-caller-1",
      getFlightImpl: async (flightId) => (
        flightId === "flt-agent-only"
          ? {
              id: "flt-agent-only",
              invocationId: "inv-agent-only",
              requesterId: "agent-caller-1",
              targetAgentId: "worker-1",
              state: "completed",
              startedAt: 200,
            }
          : null
      ),
    });
    try {
      const res = await agentOnlyHarness.client.callTool({
        name: "query",
        arguments: { code: `return await scout.flights({ flightId: "flt-agent-only" });` },
      });
      expect(res.isError).not.toBe(true);
      const val = (res.structuredContent as { value: any }).value;
      expect(val.ownerScope).toBe("agent");
      expect(val.ownerId).toBe("agent-caller-1");
      expect(val.flights.map((f: any) => f.id)).toEqual(["flt-agent-only"]);
    } finally {
      await agentOnlyHarness.close();
    }
  });

  test("query flights never inflates legacy unfiltered totalMatched and never routes an explicit HTTP broker over a stale UDS socket", async () => {
    // 1. Legacy broker without stateFiltered: true returns 200 failed flights out of 250 unfiltered total.
    const legacyFlights: ScoutFlightRecord[] = Array.from({ length: 200 }, (_, i) => ({
      id: `flt-failed-${i}`,
      invocationId: `inv-failed-${i}`,
      requesterId: "agent-caller-legacy",
      targetAgentId: "worker-1",
      state: "failed",
      startedAt: 1_000 + i,
    }));
    const legacyHarness = await connectTestServer({
      profile: "query",
      agentEnv: "agent-caller-legacy",
      listFlightsImpl: async () => ({
        ownership: "exact",
        flights: legacyFlights,
        totalMatched: 250,
      }),
    });
    try {
      const res = await legacyHarness.client.callTool({
        name: "query",
        arguments: { code: `return await scout.flights({ state: "failed", limit: 10 });` },
      });
      expect(res.isError).not.toBe(true);
      const val = (res.structuredContent as { value: any }).value;
      // Must NOT report 250 (unfiltered total); must report observed 200 + truncated: true.
      expect(val.totalMatched).toBe(200);
      expect(val.truncated).toBe(true);
    } finally {
      await legacyHarness.close();
    }

    // 1b. Legacy broker with exact 200 records (totalMatched === 200) and 1 match is NOT truncated.
    const exactPageFlights: ScoutFlightRecord[] = Array.from({ length: 200 }, (_, i) => ({
      id: `flt-exact-${i}`,
      invocationId: `inv-exact-${i}`,
      requesterId: "agent-caller-legacy",
      targetAgentId: "worker-1",
      state: i === 0 ? "failed" : "completed",
      startedAt: 2_000 + i,
    }));
    const exactLegacyHarness = await connectTestServer({
      profile: "query",
      agentEnv: "agent-caller-legacy",
      listFlightsImpl: async () => ({
        ownership: "exact",
        flights: exactPageFlights,
        totalMatched: 200,
      }),
    });
    try {
      const res = await exactLegacyHarness.client.callTool({
        name: "query",
        arguments: { code: `return await scout.flights({ state: "failed", limit: 10 });` },
      });
      expect(res.isError).not.toBe(true);
      const val = (res.structuredContent as { value: any }).value;
      expect(val.totalMatched).toBe(1);
      expect(val.truncated).toBe(false);
    } finally {
      await exactLegacyHarness.close();
    }

    // 2. Live UDS broker A in env MUST NOT hijack requests destined for explicit HTTP broker B
    // (both when B is not process-default AND when B IS process-default while requestEnv carries A's socket).
    const { createServer } = await import("node:http");
    const udsDir = makeTempDir();
    const socketPathA = join(udsDir, "broker-a.sock");
    let brokerAHits = 0;
    let brokerBHits = 0;
    const brokerA = createServer((_req, res) => {
      brokerAHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ownership: "exact",
        flights: [{ id: "flt-from-a", invocationId: "inv-a", requesterId: "agent-uds-test", targetAgentId: "worker", state: "running", startedAt: 10 }],
        totalMatched: 1,
        stateFiltered: false,
      }));
    });
    await new Promise<void>((resolve) => brokerA.listen(socketPathA, resolve));
    const brokerB = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        brokerBHits += 1;
        return Response.json({
          ownership: "exact",
          flights: [{ id: "flt-from-b", invocationId: "inv-b", requesterId: "agent-uds-test", targetAgentId: "worker", state: "running", startedAt: 20 }],
          totalMatched: 1,
          stateFiltered: false,
        });
      },
    });

    const prevSocket = process.env.OPENSCOUT_BROKER_SOCKET_PATH;
    const prevUrl = process.env.OPENSCOUT_BROKER_URL;
    const brokerBUrl = brokerB.url.toString().replace(/\/$/, "");
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = socketPathA;
    process.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:43110";
    try {
      const explicitBrokerHarness = await connectTestServer({
        profile: "query",
        agentEnv: "agent-uds-test",
        brokerUrl: brokerBUrl,
        brokerSocketPath: socketPathA,
        useRealListFlights: true,
      });
      try {
        const res = await explicitBrokerHarness.client.callTool({
          name: "query",
          arguments: { code: `return await scout.flights();` },
        });
        expect(res.isError).not.toBe(true);
        const val = (res.structuredContent as { value: any }).value;
        expect(brokerAHits).toBe(0);
        expect(brokerBHits).toBe(1);
        expect(val.flights.map((f: any) => f.id)).toEqual(["flt-from-b"]);
      } finally {
        await explicitBrokerHarness.close();
      }

      // Inverse config: broker B is process-default (no socket for B), while requestEnv carries broker A's live UDS.
      process.env.OPENSCOUT_BROKER_URL = brokerBUrl;
      process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(udsDir, "missing-b.sock");
      const inverseBrokerHarness = await connectTestServer({
        profile: "query",
        agentEnv: "agent-uds-test",
        brokerUrl: brokerBUrl,
        brokerSocketPath: socketPathA,
        useRealListFlights: true,
      });
      try {
        const res = await inverseBrokerHarness.client.callTool({
          name: "query",
          arguments: { code: `return await scout.flights();` },
        });
        expect(res.isError).not.toBe(true);
        const val = (res.structuredContent as { value: any }).value;
        expect(brokerAHits).toBe(0);
        expect(brokerBHits).toBe(2);
        expect(val.flights.map((f: any) => f.id)).toEqual(["flt-from-b"]);
      } finally {
        await inverseBrokerHarness.close();
      }
    } finally {
      if (prevSocket === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
      else process.env.OPENSCOUT_BROKER_SOCKET_PATH = prevSocket;
      if (prevUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
      else process.env.OPENSCOUT_BROKER_URL = prevUrl;
      brokerB.stop(true);
      await new Promise<void>((resolve) => brokerA.close(() => resolve()));
    }
  });

  test("lean profile exposes 6 tools, authorizes full read-only query grants, and enforces zero-arg brief budget", async () => {
    const harness = await connectTestServer({
      profile: "lean",
      searchAgentsDelayMs: 180,
    });
    try {
      const listed = await harness.client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        "ask",
        "execute",
        "query",
        "reply",
        "show",
        "wait",
      ]);

      const queryTool = listed.tools.find((t) => t.name === "query")!;
      expect(queryTool.description).toContain("Promise.all([scout.agents(");
      expect(queryTool.description).toContain("`{}`");

      // Zero-arg brief under tight budget returns partial coverage without hanging.
      const started = performance.now();
      const partialRes = await harness.client.callTool({
        name: "query",
        arguments: { timeoutMs: 60 },
      });
      expect(performance.now() - started).toBeLessThan(170);
      expect(partialRes.isError).not.toBe(true);
      const partial = partialRes.structuredContent as Record<string, any>;
      expect(partial.mode).toBe("brief");
      expect(partial.next).toBeUndefined();
      expect(partial.coverage.status).toBe("partial");
      expect(partial.coverage.timedOut).toContain("agents");
      expect(partial.sessions).toBeDefined();
      expect(partial.whoami).toBeDefined();

      // Code mode inside `lean` can join agents + sessions in one Promise.all call.
      const joinedRes = await harness.client.callTool({
        name: "query",
        arguments: {
          code: `const [a, s] = await Promise.all([scout.agents({ limit: 5 }), scout.sessions({ limit: 5 })]); return { agents: a.candidates.map(c => c.agentId), sessions: s.sessions.length };`,
        },
      });
      expect(joinedRes.isError).not.toBe(true);
      expect((joinedRes.structuredContent as { value: any }).value).toEqual({
        agents: ["codex-reviewer"],
        sessions: 1,
      });
    } finally {
      await harness.close();
    }
  });

  test("MCP ask surfaces up to 3 copyable ambiguity selectors and caller-side SHA-256 context splicing", async () => {
    const repoDir = makeTempDir();
    writeFileSync(join(repoDir, "notes.txt"), "hello spliced context\n", "utf8");
    writeFileSync(join(repoDir, ".env"), "SECRET=do-not-leak\n", "utf8");

    const capturedBodies: string[] = [];
    const harness = await connectTestServer({
      profile: "lean",
      defaultCurrentDirectory: repoDir,
      askHandlerImpl: async (cmd) => {
        capturedBodies.push(cmd.body);
        if ("to" in cmd && cmd.to === "ambiguous-name") {
          return {
            ok: false,
            state: "ambiguous",
            ids: {},
            candidates: [
              { selector: "reviewer.alpha", agentId: "rev-a", label: "@reviewer.alpha" },
              { selector: "id:rev-b", agentId: "rev-b", label: "@reviewer" },
              { selector: "id:rev-c", agentId: "rev-c", label: "@reviewer" },
            ],
            next: {
              tool: "agent_resolve",
              arguments: { label: "ambiguous-name" },
              reason: "ambiguous-name matches multiple agents. Retry with one of: reviewer.alpha, id:rev-b, id:rev-c.",
            },
          };
        }
        return {
          ok: true,
          state: "queued",
          ids: { targetAgentId: "codex-reviewer", flightId: "flt-spliced-1", invocationId: "inv-spliced-1" },
        };
      },
    });

    try {
      // 1. Ambiguous refusal returns up to 3 directly copyable selectors.
      const ambig = await harness.client.callTool({
        name: "ask",
        arguments: { to: "ambiguous-name", body: "check this" },
      });
      expect(ambig.isError).not.toBe(true);
      const ambigData = ambig.structuredContent as Record<string, any>;
      expect(ambigData.state).toBe("ambiguous");
      expect(ambigData.candidates).toHaveLength(3);
      expect(ambigData.candidates.map((c: any) => c.selector)).toEqual(["reviewer.alpha", "id:rev-b", "id:rev-c"]);
      const ambigText = (ambig.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(ambigText).toContain("reviewer.alpha");
      expect(ambigText).toContain("id:rev-b");

      // 2. Caller-side attachFiles splices sealed bytes into body and returns contextSplice summary.
      const spliced = await harness.client.callTool({
        name: "ask",
        arguments: {
          to: "codex-reviewer",
          body: "Review notes.txt",
          attachFiles: ["notes.txt"],
        },
      });
      const splicedData = spliced.structuredContent as Record<string, any>;
      expect(splicedData.ok).toBe(true);
      expect(splicedData.contextSplice).toBeDefined();
      expect(splicedData.contextSplice.items).toHaveLength(1);
      expect(splicedData.contextSplice.items[0].label).toBe("notes.txt");
      expect(capturedBodies.at(-1)).toContain("hello spliced context");
      expect(capturedBodies.at(-1)).toContain(`sha256=${splicedData.contextSplice.bundleSha256}`);

      // 3. Secret file refusal fails closed BEFORE calling scoutAskHandler.
      const countBeforeSecret = capturedBodies.length;
      const blocked = await harness.client.callTool({
        name: "ask",
        arguments: {
          to: "codex-reviewer",
          body: "Check env",
          attachFiles: [".env"],
        },
      });
      const blockedData = blocked.structuredContent as Record<string, any>;
      expect(blockedData.ok).toBe(false);
      expect(blockedData.error?.code).toBe("invalid_request");
      expect(blockedData.error?.message).toMatch(/secret or credential file/u);
      expect(capturedBodies.length).toBe(countBeforeSecret);

      // 4. Attacker-supplied currentDirectory MUST NOT override the pinned session workspace for attachFiles
      // (tested with an ordinary non-secret filename present in both workspace A and workspace B).
      const otherDir = makeTempDir();
      writeFileSync(join(otherDir, "notes.txt"), "OTHER WORKSPACE MARKER\n", "utf8");
      const pinnedRead = await harness.client.callTool({
        name: "ask",
        arguments: {
          to: "codex-reviewer",
          body: "Check pinned workspace",
          currentDirectory: otherDir,
          attachFiles: ["notes.txt"],
        },
      });
      const pinnedReadData = pinnedRead.structuredContent as Record<string, any>;
      expect(pinnedReadData.ok).toBe(true);
      expect(capturedBodies.at(-1)).toContain("hello spliced context");
      expect(capturedBodies.at(-1)).not.toContain("OTHER WORKSPACE MARKER");

      // 5. Remote A2A URLs MUST refuse attachFiles/attachDiff BEFORE reading ANY disk files (even image/callback).
      const countBeforeRemote = capturedBodies.length;
      const remoteBlocked = await harness.client.callTool({
        name: "ask",
        arguments: {
          to: "https://a2a.openscout.app/@alice/reviewer",
          body: "Check remote",
          image: "./does-not-exist.png",
          attachFiles: ["notes.txt"],
        },
      });
      const remoteBlockedData = remoteBlocked.structuredContent as Record<string, any>;
      expect(remoteBlockedData.ok).toBe(false);
      expect(remoteBlockedData.error?.code).toBe("invalid_request");
      expect(remoteBlockedData.error?.message).toMatch(/Remote A2A URL/u);
      expect(capturedBodies.length).toBe(countBeforeRemote);
    } finally {
      await harness.close();
    }

    // 6. Conflicting profile + narrower toolFilter MUST be rejected up front (never silently widened).
    expect(() =>
      createScoutMcpServer({
        defaultCurrentDirectory: repoDir,
        profile: resolveLocalMcpProfile("lean"),
        toolFilter: (name) => name === "query",
      }),
    ).toThrow(/Conflicting MCP policy/u);

    // 7. MCP zero-arg brief shares exact ownership with HTTP /v1/brief (excludes replyToSessionId cross-caller flights)
    // and propagates radar availability === "unavailable" as sessions: "unavailable" + partial coverage.
    const { createBrokerHttpRouter } = await import("../../../runtime/src/broker-http-router.ts");
    const sharedFlights = {
      "flt-mine": {
        id: "flt-mine",
        invocationId: "inv-mine",
        requesterId: "caller-a",
        targetAgentId: "codex-reviewer",
        state: "running" as const,
        startedAt: 5_000,
        labels: ["visible"],
        metadata: { requesterSessionId: "sess-a" },
      },
      "flt-other": {
        id: "flt-other",
        invocationId: "inv-other",
        requesterId: "caller-b",
        targetAgentId: "codex-reviewer",
        state: "running" as const,
        startedAt: 6_000,
        metadata: { requesterSessionId: "sess-other", replyToSessionId: "sess-a" },
      },
    };
    const router = createBrokerHttpRouter({
      host: "127.0.0.1",
      port: 43110,
      nodeId: "node-local",
      brokerService: {
        readNode: async () => ({ id: "node-local", meshId: "m", name: "local", hostName: "local", brokerUrl: "http://127.0.0.1:43110", capabilities: [], registeredAt: 1, lastSeenAt: 1 }),
        readSnapshot: async () => ({ nodes: {}, actors: {}, agents: {}, endpoints: {}, conversations: {}, messages: {}, flights: sharedFlights, collaborationRecords: {} }),
      } as never,
      runtime: {
        peek: () => ({ endpoints: {}, flights: sharedFlights }),
        snapshot: () => ({ nodes: {}, conversations: {} }),
        recentEvents: () => [],
        collaborationRecord: () => undefined,
        flightForInvocation: (invId: string) => Object.values(sharedFlights).find((f) => f.invocationId === invId),
        upsertAgentIdentity: () => {},
        upsertEndpoint: () => {},
      },
      knownInvocations: new Map(),
      readObservedSessionCache: () => ({ scannedAt: 1, transcripts: [], processes: [], sources: [] } as never),
    } as never);

    const brokerServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        let status = 200;
        let rawBody = "";
        await router(
          {
            method: req.method,
            url: `${u.pathname}${u.search}`,
            headers: {},
            transportContext: { transport: "local" },
          } as never,
          {
            writeHead(code: number) { status = code; },
            end(chunk?: string) { rawBody = chunk ?? ""; },
          } as never,
        );
        return new Response(rawBody, { status, headers: { "content-type": "application/json" } });
      },
    });
    const prevBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
    const prevSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH;
    const brokerUrl = brokerServer.url.toString().replace(/\/$/, "");
    try {
      const parityServer = createScoutMcpServer({
        defaultCurrentDirectory: repoDir,
        profile: resolveLocalMcpProfile("lean"),
        env: {
          PATH: process.env.PATH,
          OPENSCOUT_SESSION_ID: "sess-a",
          OPENSCOUT_AGENT: "caller-a",
        },
        dependencies: {
          resolveBrokerUrl: () => brokerUrl,
          resolveSenderId: async () => "caller-a",
          searchAgents: async () => [],
          readSessionRadar: async () => ({
            schema: "scout.session-radar/v1",
            nodeId: "node-local",
            scannedAt: NOW,
            availability: "unavailable",
            sources: [],
            totalMatched: 0,
            truncated: false,
            sessions: [],
          }),
          readProviderUsage: async () => makeUsageReport(64, 88),
          providerQuotaWatchStorePath: makeWatchStorePath(),
          providerExecutionIdentity: { sessionId: "sess-a", harness: "claude", providerId: "claude" },
          providerNow: () => NOW,
        },
      });
      const parityClient = new Client({ name: "parity-check", version: "1.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await parityServer.connect(st);
      await parityClient.connect(ct);
      try {
        const res = await parityClient.callTool({ name: "query", arguments: {} });
        const brief = res.structuredContent as Record<string, any>;
        expect(brief.flights.flights.map((f: any) => f.id)).toEqual(["flt-mine"]);
        expect(brief.flights.totalMatched).toBe(1);
        expect(brief.coverage.sections.sessions).toBe("unavailable");
        expect(brief.coverage.status).toBe("partial");
      } finally {
        await parityClient.close();
        await parityServer.close();
      }
    } finally {
      if (prevBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
      else process.env.OPENSCOUT_BROKER_URL = prevBrokerUrl;
      if (prevSocketPath === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
      else process.env.OPENSCOUT_BROKER_SOCKET_PATH = prevSocketPath;
      brokerServer.stop(true);
    }

    // 8. Legacy broker without `ownership: "exact"` MUST fail closed for session-scoped queries
    // (both session+agent and session-only, for list, flightId, and zero-arg brief).
    const legacyCausalFlights: ScoutFlightRecord[] = [
      {
        id: "flt-causal-same-agent",
        invocationId: "inv-causal-a",
        requesterId: "caller-a",
        targetAgentId: "codex-reviewer",
        state: "running",
        startedAt: 7_000,
        metadata: { requesterSessionId: "sess-other", replyToSessionId: "sess-a" },
      },
      {
        id: "flt-causal-other-agent",
        invocationId: "inv-causal-b",
        requesterId: "caller-b",
        targetAgentId: "codex-reviewer",
        state: "running",
        startedAt: 8_000,
        metadata: { requesterSessionId: "sess-other", replyToSessionId: "sess-a" },
      },
    ];
    for (const agentEnv of ["caller-a", null] as const) {
      const legacyHarness = await connectTestServer({
        profile: "lean",
        sessionId: "sess-a",
        agentEnv,
        senderId: "caller-a",
        listFlightsImpl: async () => ({
          flights: legacyCausalFlights,
          totalMatched: legacyCausalFlights.length,
        }),
      });
      try {
        const listRes = await legacyHarness.client.callTool({
          name: "query",
          arguments: { code: "return await scout.flights();" },
        });
        expect(listRes.isError).toBe(true);
        expect(listRes.structuredContent).toMatchObject({
          ok: false,
          operation: "flights",
          retryable: false,
        });

        const byIdRes = await legacyHarness.client.callTool({
          name: "query",
          arguments: { code: `return await scout.flights({ flightId: "flt-causal-same-agent" });` },
        });
        expect(byIdRes.isError).toBe(true);
        expect(byIdRes.structuredContent).toMatchObject({
          ok: false,
          operation: "flights",
          retryable: false,
        });

        const briefRes = await legacyHarness.client.callTool({
          name: "query",
          arguments: {},
        });
        expect(briefRes.isError).not.toBe(true);
        const brief = briefRes.structuredContent as Record<string, any>;
        expect(brief.flights).toBeUndefined();
        expect(brief.coverage.sections.flights).toBe("unavailable");
        expect(brief.coverage.status).toBe("partial");
      } finally {
        await legacyHarness.close();
      }
    }

    // 9. Production zero-arg query({}) consumes GET /v1/brief in ONE round trip, runs whoami in parallel
    // (slow sender never starves broker sections), finds exact flightId beyond 200-item pagination without
    // widening scope, and projects waitingOnKind + metadata.labels identically to runtime /v1/brief.
    const manyFlights: Record<string, any> = {};
    for (let i = 0; i < 210; i += 1) {
      manyFlights[`flt-seq-${i}`] = {
        id: `flt-seq-${i}`,
        invocationId: `inv-seq-${i}`,
        requesterId: "caller-a",
        targetAgentId: "codex-reviewer",
        state: i === 0 ? "waiting" : "running",
        startedAt: 1_000 + i,
        metadata: {
          requesterSessionId: "sess-a",
          labels: i === 0 ? ["from-meta"] : [],
          waitingOn: i === 0
            ? { kind: "review", summary: "Need OK", since: 1_000 }
            : { kind: "review", summary: "STALE ON RUNNING", since: 900 },
        },
      };
    }
    manyFlights["flt-same-agent-other-sess"] = {
      id: "flt-same-agent-other-sess",
      invocationId: "inv-other-sess",
      requesterId: "caller-a",
      targetAgentId: "codex-reviewer",
      state: "running",
      startedAt: 9_999,
      metadata: { requesterSessionId: "sess-b" },
    };

    const seenUnifiedPaths: string[] = [];
    const unifiedRouter = createBrokerHttpRouter({
      host: "127.0.0.1",
      port: 43110,
      nodeId: "node-local",
      brokerService: {
        readNode: async () => ({ id: "node-local", meshId: "m", name: "local", hostName: "local", brokerUrl: "http://127.0.0.1:43110", capabilities: [], registeredAt: 1, lastSeenAt: 1 }),
        readSnapshot: async () => ({ nodes: {}, actors: {}, agents: {}, endpoints: {}, conversations: {}, messages: {}, flights: manyFlights, collaborationRecords: {} }),
      } as never,
      runtime: {
        peek: () => ({ endpoints: {}, flights: manyFlights }),
        snapshot: () => ({ nodes: {}, conversations: {} }),
        recentEvents: () => [],
        collaborationRecord: () => undefined,
        flightForInvocation: (invId: string) => Object.values(manyFlights).find((f: any) => f.invocationId === invId),
        upsertAgentIdentity: () => {},
        upsertEndpoint: () => {},
      },
      knownInvocations: new Map(),
      readObservedSessionCache: () => ({ scannedAt: 1, transcripts: [], processes: [], sources: [] } as never),
    } as never);

    const unifiedBroker = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        seenUnifiedPaths.push(`${u.pathname}${u.search}`);
        let status = 200;
        let rawBody = "";
        await unifiedRouter(
          {
            method: req.method,
            url: `${u.pathname}${u.search}`,
            headers: {},
            transportContext: { transport: "local" },
          } as never,
          {
            writeHead(code: number) { status = code; },
            end(chunk?: string) { rawBody = chunk ?? ""; },
          } as never,
        );
        return new Response(rawBody, { status, headers: { "content-type": "application/json" } });
      },
    });
    const unifiedBrokerUrl = unifiedBroker.url.toString().replace(/\/$/, "");
    try {
      const unifiedServer = createScoutMcpServer({
        defaultCurrentDirectory: repoDir,
        profile: resolveLocalMcpProfile("lean"),
        env: {
          PATH: process.env.PATH,
          OPENSCOUT_SESSION_ID: "sess-a",
          OPENSCOUT_AGENT: "caller-a",
          OPENSCOUT_BROKER_SOCKET_PATH: "/nonexistent/scout-unified-test.sock",
        },
        dependencies: {
          resolveBrokerUrl: () => unifiedBrokerUrl,
          resolveSenderId: async () => {
            // Slow sender lookup MUST NOT starve /v1/brief sections!
            await new Promise((r) => setTimeout(r, 150));
            return "caller-a";
          },
          readProviderUsage: async () => makeUsageReport(64, 88),
          providerQuotaWatchStorePath: makeWatchStorePath(),
          providerExecutionIdentity: { sessionId: "sess-a", harness: "claude", providerId: "claude" },
          providerNow: () => NOW,
        },
      });
      const unifiedClient = new Client({ name: "unified-brief-check", version: "1.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await unifiedServer.connect(st);
      await unifiedClient.connect(ct);
      try {
        // 9a. Tight 80ms budget: whoami times out at 150ms, yet /v1/brief agents/sessions/flights still succeed in ONE request!
        const res = await unifiedClient.callTool({ name: "query", arguments: { timeoutMs: 80 } });
        const brief = res.structuredContent as Record<string, any>;
        expect(seenUnifiedPaths.filter((p) => p.startsWith("/v1/brief"))).toHaveLength(1);
        expect(seenUnifiedPaths.some((p) => p.startsWith("/v1/snapshot"))).toBe(false);
        expect(brief.coverage.sections.whoami).toBe("timed_out");
        expect(brief.coverage.sections.flights).toBe("ok");
        expect(brief.coverage.sections.agents).toBe("ok");
        expect(brief.coverage.sections.sessions).toBe("ok");
        // Stale metadata.waitingOn on running flights MUST be projected to null!
        expect(brief.flights.flights[0].waitingOnKind).toBeNull();

        // 9b. Exact flightId beyond 200-item pagination returns oldest flight (`flt-seq-0`) with waitingOnKind="approval" + metadata labels,
        // while another session's flight under the SAME agent (`flt-same-agent-other-sess`) returns empty!
        const lookupRes = await unifiedClient.callTool({
          name: "query",
          arguments: {
            code: `
              const oldest = await scout.flights({ flightId: "flt-seq-0" });
              const foreignSameAgent = await scout.flights({ flightId: "flt-same-agent-other-sess" });
              return { oldest, foreignSameAgent };
            `,
          },
        });
        expect(lookupRes.isError).not.toBe(true);
        const lookupVal = (lookupRes.structuredContent as { value: any }).value;
        expect(lookupVal.oldest.flights).toHaveLength(1);
        expect(lookupVal.oldest.flights[0]).toMatchObject({
          id: "flt-seq-0",
          waitingOnKind: "review",
          labels: ["from-meta"],
        });
        expect(lookupVal.foreignSameAgent.flights).toEqual([]);
        expect(lookupVal.foreignSameAgent.ownerScope).toBe("session");
      } finally {
        await unifiedClient.close();
        await unifiedServer.close();
      }
    } finally {
      unifiedBroker.stop(true);
    }

    // 10. Pre-flightIdFiltered exact broker compatibility (ownership: "exact" without flightIdFiltered: true):
    // recovers flights within 200 via bounded session-scoped compat read and fails closed beyond 200.
    const sortedMany = Object.values(manyFlights)
      .filter((f: any) => f.metadata?.requesterSessionId === "sess-a")
      .sort((a: any, b: any) => b.startedAt - a.startedAt);
    const prevGenHarness = await connectTestServer({
      profile: "lean",
      sessionId: "sess-a",
      agentEnv: "caller-a",
      senderId: "caller-a",
      listFlightsImpl: async (filter) => {
        // Simulates a PR #634 broker that supports ownership=exact but ignores flightId.
        const lim = filter?.limit ?? 50;
        return {
          ownership: "exact",
          totalMatched: sortedMany.length,
          flights: sortedMany.slice(0, lim),
        };
      },
    });
    try {
      const within200 = await prevGenHarness.client.callTool({
        name: "query",
        arguments: { code: `return await scout.flights({ flightId: "flt-seq-208" });` },
      });
      expect(within200.isError).not.toBe(true);
      expect((within200.structuredContent as { value: any }).value.flights.map((f: any) => f.id)).toEqual(["flt-seq-208"]);

      const beyond200 = await prevGenHarness.client.callTool({
        name: "query",
        arguments: { code: `return await scout.flights({ flightId: "flt-seq-0" });` },
      });
      expect(beyond200.isError).toBe(true);
      expect(beyond200.structuredContent).toMatchObject({
        ok: false,
        operation: "flights",
        retryable: false,
      });
    } finally {
      await prevGenHarness.close();
    }

    // 10b. Exact-200 boundary and legacy truncated pagination handling.
    const exact200Flights = sortedMany.slice(0, 200);
    let legacyMode:
      | "exact-200"
      | "initial-empty-truncated"
      | "compat-50-truncated"
      | "total-210-compat-50-no-total"
      | "initial-truncated-compat-no-expand"
      | "initial-truncated-compat-200-no-meta" = "exact-200";
    const legacyPaginationBroker = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname !== "/v1/flights") {
          return Response.json({ error: "not_found" }, { status: 404 });
        }
        const limit = Number(u.searchParams.get("limit") ?? "50");
        if (legacyMode === "exact-200") {
          return Response.json({
            ownership: "exact",
            totalMatched: 200,
            flights: exact200Flights.slice(0, limit),
          });
        }
        if (legacyMode === "initial-empty-truncated") {
          if (limit <= 1) {
            return Response.json({ ownership: "exact", truncated: true, flights: [] });
          }
          return Response.json({ ownership: "exact", truncated: false, flights: [sortedMany[0]] });
        }
        if (legacyMode === "compat-50-truncated") {
          if (limit <= 1) {
            return Response.json({ ownership: "exact", truncated: true, flights: [] });
          }
          return Response.json({ ownership: "exact", truncated: true, flights: sortedMany.slice(0, 50) });
        }
        if (legacyMode === "initial-truncated-compat-no-expand") {
          if (limit <= 1) {
            return Response.json({ ownership: "exact", truncated: true, flights: sortedMany.slice(0, 1) });
          }
          // Compatibility read fails to expand beyond initial page and omits metadata.
          return Response.json({ ownership: "exact", flights: sortedMany.slice(0, 1) });
        }
        if (legacyMode === "initial-truncated-compat-200-no-meta") {
          if (limit <= 1) {
            return Response.json({ ownership: "exact", truncated: true, flights: sortedMany.slice(0, 1) });
          }
          // Full 200-item page without pagination metadata must still fail closed.
          return Response.json({ ownership: "exact", flights: exact200Flights });
        }
        // total-210-compat-50-no-total
        if (limit <= 1) {
          return Response.json({ ownership: "exact", totalMatched: 210, flights: sortedMany.slice(0, 1) });
        }
        return Response.json({ ownership: "exact", flights: sortedMany.slice(0, 50) });
      },
    });
    const legacyPaginationUrl = legacyPaginationBroker.url.toString().replace(/\/$/, "");
    try {
      const legacyPagServer = createScoutMcpServer({
        defaultCurrentDirectory: repoDir,
        profile: resolveLocalMcpProfile("lean"),
        env: {
          PATH: process.env.PATH,
          OPENSCOUT_SESSION_ID: "sess-a",
          OPENSCOUT_AGENT: "caller-a",
          OPENSCOUT_BROKER_URL: legacyPaginationUrl,
          OPENSCOUT_BROKER_SOCKET_PATH: "/nonexistent/scout-legacy-pag.sock",
        },
        dependencies: {
          resolveBrokerUrl: () => legacyPaginationUrl,
          resolveSenderId: async () => "caller-a",
        },
      });
      const legacyPagClient = new Client({ name: "legacy-pagination-check", version: "1.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await legacyPagServer.connect(st);
      await legacyPagClient.connect(ct);
      try {
        // Exactly 200 flights with totalMatched=200: genuine miss returns empty, NOT an error.
        legacyMode = "exact-200";
        const exact200Miss = await legacyPagClient.callTool({
          name: "query",
          arguments: { code: `return await scout.flights({ flightId: "flt-nonexistent" });` },
        });
        expect(exact200Miss.isError).not.toBe(true);
        expect((exact200Miss.structuredContent as { value: any }).value.flights).toEqual([]);

        // Initial page empty with truncated=true triggers compat read and recovers flight.
        legacyMode = "initial-empty-truncated";
        const recoveredTrunc = await legacyPagClient.callTool({
          name: "query",
          arguments: { code: `return await scout.flights({ flightId: ${JSON.stringify(sortedMany[0].id)} });` },
        });
        expect(recoveredTrunc.isError).not.toBe(true);
        expect((recoveredTrunc.structuredContent as { value: any }).value.flights.map((f: any) => f.id)).toEqual([sortedMany[0].id]);

        // Compat page capped at 50 with truncated=true and no totalMatched fails closed.
        legacyMode = "compat-50-truncated";
        const compatTruncFail = await legacyPagClient.callTool({
          name: "query",
          arguments: { code: `return await scout.flights({ flightId: "flt-seq-0" });` },
        });
        expect(compatTruncFail.isError).toBe(true);
        expect(compatTruncFail.structuredContent).toMatchObject({ ok: false, operation: "flights", retryable: false });

        // Initial page reports totalMatched=210, compat page returns 50 without totalMatched -> fails closed.
        legacyMode = "total-210-compat-50-no-total";
        const inheritedTotalFail = await legacyPagClient.callTool({
          name: "query",
          arguments: { code: `return await scout.flights({ flightId: "flt-seq-0" });` },
        });
        expect(inheritedTotalFail.isError).toBe(true);
        expect(inheritedTotalFail.structuredContent).toMatchObject({ ok: false, operation: "flights", retryable: false });

        // Initial page reports truncated=true ([flt-1]), compat page fails to expand ([flt-1], no metadata) -> fails closed.
        legacyMode = "initial-truncated-compat-no-expand";
        const noExpandFail = await legacyPagClient.callTool({
          name: "query",
          arguments: { code: `return await scout.flights({ flightId: "flt-seq-0" });` },
        });
        expect(noExpandFail.isError).toBe(true);
        expect(noExpandFail.structuredContent).toMatchObject({ ok: false, operation: "flights", retryable: false });

        // Initial page reports truncated=true ([flt-1]), compat returns full 200 with no metadata -> fails closed.
        legacyMode = "initial-truncated-compat-200-no-meta";
        const full200NoMetaFail = await legacyPagClient.callTool({
          name: "query",
          arguments: { code: `return await scout.flights({ flightId: "flt-seq-0" });` },
        });
        expect(full200NoMetaFail.isError).toBe(true);
        expect(full200NoMetaFail.structuredContent).toMatchObject({ ok: false, operation: "flights", retryable: false });
      } finally {
        await legacyPagClient.close();
        await legacyPagServer.close();
      }
    } finally {
      legacyPaginationBroker.stop(true);
    }

    // 11. Legacy 404 /v1/brief fallback AND modern /v1/brief MUST abort every stalled broker fetch on brief cleanup,
    // including /v1/aliases and production default /v1/provider-quotas (no injected readProviderUsage).
    const prevHomeForAbort = process.env.HOME;
    const prevOpenScoutHomeForAbort = process.env.OPENSCOUT_HOME;
    const prevControlHomeForAbort = process.env.OPENSCOUT_CONTROL_HOME;
    const prevSupportDirForAbort = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
    const isolatedAbortHome = makeTempDir();
    const isolatedAbortSupport = join(isolatedAbortHome, ".openscout-support");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(isolatedAbortSupport, { recursive: true });
    writeFileSync(
      join(isolatedAbortSupport, "settings.json"),
      JSON.stringify({ version: 1, discovery: { workspaceRoots: [repoDir], includeCurrentRepo: true, hiddenProjectRoots: [] } }),
      "utf8",
    );
    process.env.HOME = isolatedAbortHome;
    process.env.OPENSCOUT_HOME = join(isolatedAbortHome, ".openscout");
    process.env.OPENSCOUT_CONTROL_HOME = join(isolatedAbortHome, ".openscout");
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = isolatedAbortSupport;

    let startedSlowRequests = 0;
    let abortedSlowRequests = 0;
    let completedSlowRequests = 0;
    let startedProviderQuotas = 0;
    let abortedProviderQuotas = 0;
    let completedProviderQuotas = 0;
    let startedAliases = 0;
    let abortedAliases = 0;
    let completedAliases = 0;
    let slowStage: "all-slow" | "aliases-and-providers-slow" | "modern-brief-providers-slow" = "all-slow";
    const slowLegacyBroker = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/v1/agents/search") {
          return Response.json({ error: "not_found" }, { status: 404 });
        }
        if (u.pathname === "/v1/brief") {
          if (slowStage === "modern-brief-providers-slow") {
            return Response.json({
              schema: "scout.brief/v1",
              generatedAt: NOW,
              node: { id: "node-slow", name: "slow" },
              agents: { totalMatched: 0, truncated: false, candidates: [] },
              sessions: { availability: "available", totalMatched: 0, truncated: false, sessions: [] },
              flights: { ownerId: "sess-a", ownerScope: "session", totalMatched: 0, truncated: false, flights: [] },
              coverage: {
                status: "complete",
                budgetMs: 80,
                elapsedMs: 1,
                sections: { node: "ok", agents: "ok", sessions: "ok", flights: "ok", providers: "ok" },
                timedOut: [],
              },
            });
          }
          return Response.json({ error: "not_found" }, { status: 404 });
        }
        if (slowStage === "aliases-and-providers-slow") {
          if (u.pathname === "/health") {
            return Response.json({ ok: true, nodeId: "node-slow", meshId: "mesh-slow" });
          }
          if (u.pathname === "/v1/node") {
            return Response.json({ id: "node-slow", meshId: "mesh-slow", name: "slow", hostName: "slow", brokerUrl: "", capabilities: ["broker"], registeredAt: NOW, lastSeenAt: NOW });
          }
          if (u.pathname === "/v1/spine/head") return Response.json({ nodeId: "node-slow", seq: 1, storeEpoch: "test:1" });
          if (["/v1/spine/actor", "/v1/spine/endpoint", "/v1/spine/flight", "/v1/spine/conversation", "/v1/spine/invocation", "/v1/spine/nodes"].includes(u.pathname)) {
            return Response.json({ items: [], hasMore: false });
          }
          if (u.pathname === "/v1/messages") return Response.json([]);
          if (u.pathname === "/v1/roster") {
            return Response.json({ agents: [] });
          }
          if (u.pathname === "/v1/flights") {
            return Response.json({ ownership: "exact", flights: [], totalMatched: 0 });
          }
          if (u.pathname === "/v1/observed-sessions/radar") {
            return Response.json({ schema: "scout.session-radar/v1", scannedAt: NOW, nodeId: "node-slow", availability: "available", sources: [], totalMatched: 0, truncated: false, sessions: [] });
          }
        }
        startedSlowRequests += 1;
        if (u.pathname === "/v1/provider-quotas") startedProviderQuotas += 1;
        if (u.pathname === "/v1/aliases") startedAliases += 1;
        return new Promise<Response>((resolveResponse) => {
          const timer = setTimeout(() => {
            completedSlowRequests += 1;
            if (u.pathname === "/v1/provider-quotas") completedProviderQuotas += 1;
            if (u.pathname === "/v1/aliases") completedAliases += 1;
            resolveResponse(Response.json({ ok: true, flights: [], ownership: "exact", bindings: [] }));
          }, 800);
          req.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            abortedSlowRequests += 1;
            if (u.pathname === "/v1/provider-quotas") abortedProviderQuotas += 1;
            if (u.pathname === "/v1/aliases") abortedAliases += 1;
            resolveResponse(new Response(null, { status: 499 }));
          }, { once: true });
        });
      },
    });
    const slowLegacyUrl = slowLegacyBroker.url.toString().replace(/\/$/, "");
    try {
      const slowServer = createScoutMcpServer({
        defaultCurrentDirectory: repoDir,
        profile: resolveLocalMcpProfile("lean"),
        env: {
          PATH: process.env.PATH,
          HOME: isolatedAbortHome,
          OPENSCOUT_HOME: join(isolatedAbortHome, ".openscout"),
          OPENSCOUT_SUPPORT_DIRECTORY: join(isolatedAbortHome, ".openscout-support"),
          OPENSCOUT_SESSION_ID: "sess-a",
          OPENSCOUT_AGENT: "caller-a",
          OPENSCOUT_BROKER_URL: slowLegacyUrl,
        },
        dependencies: {
          resolveBrokerUrl: () => slowLegacyUrl,
          resolveSenderId: async () => "caller-a",
          providerQuotaWatchStorePath: makeWatchStorePath(),
          providerExecutionIdentity: { sessionId: "sess-a", harness: "claude", providerId: "claude" },
          providerNow: () => NOW,
        },
      });
      const slowClient = new Client({ name: "slow-legacy-abort-check", version: "1.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await slowServer.connect(st);
      await slowClient.connect(ct);
      try {
        // Stage 1: all fallback endpoints stall (including production /v1/provider-quotas);
        // /v1/aliases MUST NOT even start after /v1/roster aborts.
        slowStage = "all-slow";
        const t0 = performance.now();
        const res = await slowClient.callTool({ name: "query", arguments: { timeoutMs: 80 } });
        expect(performance.now() - t0).toBeLessThan(350);
        const brief = res.structuredContent as Record<string, any>;
        expect(brief.coverage.status).toBe("partial");
        expect(brief.coverage.sections.providers).toBe("timed_out");
        const pollUntil = performance.now() + 250;
        while (abortedSlowRequests < startedSlowRequests && performance.now() < pollUntil) {
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(startedSlowRequests).toBeGreaterThanOrEqual(5);
        expect(abortedSlowRequests).toBe(startedSlowRequests);
        expect(completedSlowRequests).toBe(0);
        expect(startedProviderQuotas).toBe(1);
        expect(abortedProviderQuotas).toBe(1);
        expect(completedProviderQuotas).toBe(0);
        expect(startedAliases).toBe(0);

        // Stage 2: fast context/roster/flights/sessions, stalled /v1/aliases and /v1/provider-quotas:
        // both MUST abort cleanly with 0 completions.
        slowStage = "aliases-and-providers-slow";
        const prevSlowStarted = startedSlowRequests;
        const res2 = await slowClient.callTool({ name: "query", arguments: { timeoutMs: 120 } });
        const brief2 = res2.structuredContent as Record<string, any>;
        expect(brief2.coverage.sections.agents).toBe("timed_out");
        expect(brief2.coverage.sections.providers).toBe("timed_out");
        const pollUntil2 = performance.now() + 250;
        while (abortedSlowRequests < startedSlowRequests && performance.now() < pollUntil2) {
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(startedSlowRequests).toBeGreaterThan(prevSlowStarted);
        expect(startedAliases).toBe(1);
        expect(abortedAliases).toBe(1);
        expect(completedAliases).toBe(0);
        expect(startedProviderQuotas).toBe(2);
        expect(abortedProviderQuotas).toBe(2);
        expect(completedProviderQuotas).toBe(0);
        expect(completedSlowRequests).toBe(0);

        // Stage 3: modern /v1/brief succeeds fast while production /v1/provider-quotas stalls:
        // /v1/provider-quotas MUST abort cleanly with 0 completions.
        slowStage = "modern-brief-providers-slow";
        const res3 = await slowClient.callTool({ name: "query", arguments: { timeoutMs: 80 } });
        const brief3 = res3.structuredContent as Record<string, any>;
        expect(brief3.coverage.sections.agents).toBe("ok");
        expect(brief3.coverage.sections.sessions).toBe("ok");
        expect(brief3.coverage.sections.flights).toBe("ok");
        expect(brief3.coverage.sections.providers).toBe("timed_out");
        const pollUntil3 = performance.now() + 250;
        while (abortedProviderQuotas < startedProviderQuotas && performance.now() < pollUntil3) {
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(startedProviderQuotas).toBe(3);
        expect(abortedProviderQuotas).toBe(3);
        expect(completedProviderQuotas).toBe(0);
        expect(completedSlowRequests).toBe(0);
      } finally {
        await slowClient.close();
        await slowServer.close();
      }
    } finally {
      slowLegacyBroker.stop(true);
      if (prevHomeForAbort === undefined) delete process.env.HOME;
      else process.env.HOME = prevHomeForAbort;
      if (prevOpenScoutHomeForAbort === undefined) delete process.env.OPENSCOUT_HOME;
      else process.env.OPENSCOUT_HOME = prevOpenScoutHomeForAbort;
      if (prevControlHomeForAbort === undefined) delete process.env.OPENSCOUT_CONTROL_HOME;
      else process.env.OPENSCOUT_CONTROL_HOME = prevControlHomeForAbort;
      if (prevSupportDirForAbort === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
      else process.env.OPENSCOUT_SUPPORT_DIRECTORY = prevSupportDirForAbort;
    }

    // 12. Unbound zero-arg query({}) MUST mark flights "unscoped" (coverage "partial")
    // and emit compact human/LLM-readable text in content (never raw JSON blobs).
    const unscopedHarness = await connectTestServer({
      profile: "lean",
      sessionId: null,
      agentEnv: null,
      senderId: "unbound-caller",
    });
    try {
      const unscopedRes = await unscopedHarness.client.callTool({ name: "query", arguments: {} });
      expect(unscopedRes.isError).not.toBe(true);
      const unscopedBrief = unscopedRes.structuredContent as Record<string, any>;
      expect(unscopedBrief.flights.ownerScope).toBe("unavailable");
      expect(unscopedBrief.coverage.sections.flights).toBe("unscoped");
      expect(unscopedBrief.coverage.status).toBe("partial");
      const text = (unscopedRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(text.trim().startsWith("{")).toBe(false);
      expect(text).toContain("Scout Brief · partial");
      expect(text).toContain("unscoped: flights");
      expect(text).toContain("Flights: unscoped");
    } finally {
      await unscopedHarness.close();
    }

    // 13. Zero-arg query({}) disambiguates shared handles inline and renders calm "Providers: none cached".
    const disambigHarness = await connectTestServer({
      profile: "lean",
      injectProviderIdentity: false,
      emptyProviders: true,
      agentsOverride: [
        {
          agentId: "auditor.alpha.ab",
          label: "Auditor Alpha",
          defaultLabel: "Auditor Alpha",
          displayName: "Auditor Alpha",
          handle: "@auditor",
          selector: "@auditor",
          defaultSelector: "@auditor",
          state: "idle",
          registrationKind: "broker",
          routable: true,
          harness: "codex",
          model: "gpt-6.3-astra",
          workspace: "sandbox-app",
          node: "node-local",
        },
        {
          agentId: "auditor.beta.ab",
          label: "Auditor Beta",
          defaultLabel: "Auditor Beta",
          displayName: "Auditor Beta",
          handle: "@auditor",
          selector: "@auditor",
          defaultSelector: "@auditor",
          state: "idle",
          registrationKind: "broker",
          routable: true,
          harness: "claude",
          model: "sonnet-4-6",
          workspace: "sandbox-app",
          node: "node-local",
        },
      ],
    });
    try {
      const res = await disambigHarness.client.callTool({ name: "query", arguments: {} });
      expect(res.isError).not.toBe(true);
      const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(text).toContain("@auditor [auditor.alpha.ab] (idle · codex · gpt-6.3-astra · sandbox-app)");
      expect(text).toContain("@auditor [auditor.beta.ab] (idle · claude · sonnet-4-6 · sandbox-app)");
      expect(text).toContain("Providers: none cached");
      expect(text).not.toContain("Providers: unresolved");
    } finally {
      await disambigHarness.close();
    }
  });

  test("query exposes tools.query and tools.summary under sessions grant with describe section parity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-mcp-tool-use-"));
    const indexPath = join(dir, "tool-use-index.sqlite");
    const claudeRoot = join(dir, "claude");
    mkdirSync(join(claudeRoot, "repo"), { recursive: true });
    const nowIso = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(
      join(claudeRoot, "repo", "sess-mcp-tools.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        timestamp: nowIso,
        sessionId: "sess-mcp-tools",
        cwd: "/workspace/demo",
        message: {
          content: [
            { type: "tool_use", id: "m1", name: "mcp__scout__ask", input: { to: "codex", message: "hi" } },
          ],
        },
      })}\n`,
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: dir,
      OPENSCOUT_SUPPORT_DIRECTORY: join(dir, "state"),
      OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT: claudeRoot,
      OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT: join(dir, "empty-codex"),
      OPENSCOUT_TAIL_ANTIGRAVITY_ROOT: join(dir, "empty-agy"),
      OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT: join(dir, "empty-kimi"),
      OPENSCOUT_TAIL_GROK_SESSIONS_ROOT: join(dir, "empty-grok"),
      OPENSCOUT_TAIL_PI_SESSIONS_ROOT: join(dir, "empty-pi"),
      OPENSCOUT_TAIL_OPENCODE_DATA_DIR: join(dir, "empty-opencode"),
    };

    const withSessions = await connectTestServer({
      profile: "lean",
      toolUseQueryDeps: { env, indexPath },
    });
    const withoutSessions = await connectTestServer({
      toolFilter: (name) => name === "query" || name === "whoami",
    });
    try {
      const described = await withSessions.client.callTool({
        name: "query",
        arguments: { describe: "tools" },
      });
      expect(described.isError).not.toBe(true);
      const descData = described.structuredContent as { operations: string[] };
      expect(descData.operations).toEqual(["tools.query", "tools.summary"]);

      const run = await withSessions.client.callTool({
        name: "query",
        arguments: {
          code: `return await scout.tools.summary({ since: "30d" });`,
        },
      });
      expect(run.isError).not.toBe(true);
      const val = (run.structuredContent as { value: { totals: { calls: number }; revealedPreference: { scoutMcpCalls: number } } }).value;
      expect(val.totals.calls).toBe(1);
      expect(val.revealedPreference.scoutMcpCalls).toBe(1);

      const denied = await withoutSessions.client.callTool({
        name: "query",
        arguments: { describe: "tools" },
      });
      expect((denied.structuredContent as { operations: string[] }).operations).toEqual([]);
    } finally {
      await withSessions.close();
      await withoutSessions.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("query session operations", () => {
  const rawRef: SessionRawRef = { kind: "jsonl_span", harness: "claude", nativeSessionId: "sess-a", byteStart: 120, byteEnd: 480 };
  const session: NormalizedSession = {
    schema: NORMALIZED_SESSION_SCHEMA,
    identity: { nodeId: "node-local", harness: "claude", nativeSessionId: "sess-a" },
    title: "Cursor table",
    cwd: "~/work/project",
    state: "waiting_on_operator",
    lastActivityAt: NOW,
    activeTool: null,
    goal: "Add the cursor table",
    blockers: [{ kind: "question", text: "Awaiting answer: Should I push the branch?", rawRef }],
    turns: [{
      index: 0,
      startedAt: NOW - 60_000,
      endedAt: NOW,
      status: "ended",
      prompt: { id: "p1", at: NOW - 60_000, text: "Add the cursor table", rawRef: null },
      replies: [{ id: "r1", at: NOW, text: "Done. Should I push the branch?", final: true, rawRef }],
      toolCalls: [],
      omitted: { replies: 0, toolCalls: 0 },
      rawRef: null,
    }],
    coverage: { format: "jsonl", transcriptBytes: 480, windowTruncated: false, turnsOmitted: 0, redacted: true, scannedAt: NOW },
    rawRef: null,
  };

  test("transcript operations require both grants, a local principal and a direct local runtime", async () => {
    for (const options of [
      { profile: "lean" },
      { profile: "codex" },
      { profile: "lean,sessions", remotePrincipal: true },
      { toolFilter: (name: string) => name === "query" || name === "tail_events" },
      { toolFilter: (name: string) => name === "query" || name === "session_radar" },
      { profile: "full", brokerUrl: "https://example.invalid" },
      { toolFilter: (name: string) => name === "query" || name === "whoami" },
    ]) {
      const harness = await connectTestServer(options);
      try {
        const result = await harness.client.callTool({ name: "query", arguments: { describe: "session" } });
        expect(result.structuredContent).toMatchObject({ operations: [] });
        const probe = await harness.client.callTool({ name: "query", arguments: { code: "return typeof scout.session;" } });
        expect(probe.structuredContent).toMatchObject({ value: "undefined" });
      } finally {
        await harness.close();
      }
    }
  });

  test("describe lists the session section and its types", async () => {
    const harness = await connectTestServer({ profile: "full" });
    try {
      const described = await harness.client.callTool({ name: "query", arguments: { describe: "session" } });
      expect(described.isError).not.toBe(true);
      const data = described.structuredContent as { operations: string[] };
      expect(data.operations).toEqual(["session.normalized", "session.raw", "session.jsonSchema"]);
      const apiText = (described.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(apiText).toContain("interface NormalizedSession {");
      expect(apiText).toContain("normalized(opts:");
      expect(apiText).toContain("{ session: ScoutQuerySessionApi }");
    } finally {
      await harness.close();
    }
  });

  test("query code mode exposes read-only scout.sessionShareStatus on the lean profile", async () => {
    const seen: Array<{ sessionId: string }> = [];
    const harness = await connectTestServer({
      profile: "lean",
      readSessionShareStatusImpl: async (input) => {
        seen.push(input);
        return {
          active: true,
          spaceId: "rm_demo",
          accessTier: "link",
          allowGuestQuestions: true,
          guests: [{ principalId: "guest_leo", displayName: "Leo" }],
        };
      },
    });
    try {
      const res = await harness.client.callTool({
        name: "query",
        arguments: {
          code: `return await scout.sessionShareStatus({ sessionId: "sess-42" });`,
        },
      });
      expect(res.isError).not.toBe(true);
      expect(seen).toEqual([{ sessionId: "sess-42" }]);
      expect(res.structuredContent).toMatchObject({
        ok: true,
        value: {
          active: true,
          spaceId: "rm_demo",
          accessTier: "link",
          allowGuestQuestions: true,
        },
      });
    } finally {
      await harness.close();
    }
  });

  test("the describe types name every property of the Zod contract", () => {
    const seen = new Set<string>();
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach(walk);
      const record = node as Record<string, unknown>;
      if (record.properties && typeof record.properties === "object") {
        for (const key of Object.keys(record.properties as object)) seen.add(key);
      }
      Object.values(record).forEach(walk);
    };
    const schemas = normalizedSessionJsonSchemas();
    walk(schemas.normalizedSession);
    walk(schemas.rawSlice);
    for (const key of seen) {
      expect(SCOUT_QUERY_SESSION_TYPE_DEFS).toMatch(new RegExp(`\\b${key}\\??:`, "u"));
    }
  });

  test("normalized and raw reads run in one round trip and follow a rawRef", async () => {
    const normalizedCalls: Array<Record<string, unknown>> = [];
    const rawCalls: Array<{ rawRef: SessionRawRef }> = [];
    const harness = await connectTestServer({
      profile: "lean,sessions",
      readNormalizedSessionImpl: async (input) => {
        normalizedCalls.push(input);
        return session;
      },
      readSessionRawSliceImpl: async (input) => {
        rawCalls.push(input);
        return {
          schema: SESSION_RAW_SLICE_SCHEMA,
          identity: session.identity,
          rawRef: input.rawRef,
          records: ['{"type":"assistant"}'],
          bytes: 20,
          truncated: false,
          redacted: true,
        };
      },
    });
    try {
      const result = await harness.client.callTool({
        name: "query",
        arguments: {
          code: `
            const s = await scout.session.normalized({ ref: "sess-a", turns: 3 });
            const blocker = s.blockers[0];
            const raw = await scout.session.raw({ rawRef: blocker.rawRef });
            return { state: s.state, ask: blocker.text, records: raw.records.length };
          `,
        },
      });
      expect(result.isError).not.toBe(true);
      expect((result.structuredContent as { value: unknown }).value).toEqual({
        state: "waiting_on_operator",
        ask: "Awaiting answer: Should I push the branch?",
        records: 1,
      });
      expect(normalizedCalls[0]).toMatchObject({ ref: "sess-a", turns: 3 });
      expect(rawCalls[0]!.rawRef).toEqual(rawRef);
    } finally {
      await harness.close();
    }
  });

  test("inputs are validated by Zod before any read", async () => {
    let reads = 0;
    const harness = await connectTestServer({
      profile: "lean,sessions",
      readNormalizedSessionImpl: async () => {
        reads += 1;
        return session;
      },
      readSessionRawSliceImpl: async () => {
        reads += 1;
        throw new Error("unreachable");
      },
    });
    try {
      const cases = [
        "return await scout.session.normalized({});",
        "return await scout.session.normalized({ ref: 'a', nativeSessionId: 'b' });",
        "return await scout.session.normalized({ ref: 'a', turns: 50 });",
        "return await scout.session.raw({ rawRef: { kind: 'file', path: 'unrelated.jsonl' } });",
        "return await scout.session.raw({ rawRef: { kind: 'jsonl_span', harness: 'claude', nativeSessionId: 's', byteStart: 0, byteEnd: 9, path: 'unrelated.jsonl' } });",
      ];
      for (const code of cases) {
        const result = await harness.client.callTool({ name: "query", arguments: { code } });
        expect(result.isError).toBe(true);
        expect((result.structuredContent as { error: string }).error).toContain("invalid input");
      }
      expect(reads).toBe(0);
    } finally {
      await harness.close();
    }
  });

  test("custom filters with both grants can read the derived JSON Schema", async () => {
    const harness = await connectTestServer({
      toolFilter: (name) => ["query", "session_radar", "tail_events"].includes(name),
    });
    try {
      const result = await harness.client.callTool({
        name: "query",
        arguments: { code: "const s = await scout.session.jsonSchema(); return Object.keys(s.normalizedSession.properties);" },
      });
      expect(result.isError).not.toBe(true);
      expect((result.structuredContent as { value: string[] }).value).toEqual(
        expect.arrayContaining(["state", "blockers", "turns", "rawRef"]),
      );
    } finally {
      await harness.close();
    }
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  type AgentExposurePolicy,
  type ObservedSessionRadar,
} from "@openscout/protocol";
import { upsertA2AExposurePolicy } from "@openscout/runtime";
import type { ProviderUsageReport } from "../lib/core/providers/usage-report.ts";
import type { ScoutFlightRecord } from "../lib/core/broker/transport.ts";
import { createScoutMcpServer } from "../mcp/scout-mcp.ts";
import { resolveLocalMcpProfile } from "../mcp/local-tool-profile.ts";
import type { AddressQueryServiceDeps } from "../mcp/address-service.ts";

type BenchmarkServerDependencies = NonNullable<
  NonNullable<Parameters<typeof createScoutMcpServer>[0]>["dependencies"]
>;

export interface ProfileSchemaMeasure {
  profile: string;
  totalTools: number;
  visibleTools: number;
  appOnlyTools: number;
  visibleSchemaBytes: number;
  estimatedSchemaTokens: number;
}

export interface ArmMeasurement {
  toolCalls: number;
  responseBytes: number;
  estimatedTokens: number;
  latencyMs: number;
  correct: boolean;
  error?: string;
}

export interface BenchmarkScenarioResult {
  id: string;
  title: string;
  sources: number;
  isJoin: boolean;
  hasTypedMcpEquivalent: boolean;
  typed?: ArmMeasurement;
  queryCold: ArmMeasurement;
  queryWarm: ArmMeasurement;
  warmCallReductionPct: number | null;
  warmPayloadReductionPct: number | null;
  coldPayloadReductionPct: number | null;
}

export interface KillCriterionRule {
  id: string;
  description: string;
  passed: boolean;
  observed: string;
  threshold: string;
}

export type KillCriterionVerdict = "keep" | "keep_opt_in" | "delete";

export interface KillCriterionEvaluation {
  verdict: KillCriterionVerdict;
  summary: string;
  rules: KillCriterionRule[];
}

export interface ScoutQueryBenchmarkReport {
  schema: "scout.query-benchmark/v1";
  mode: "fixture" | "live";
  generatedAt: string;
  profiles: {
    default: ProfileSchemaMeasure;
    coordination: ProfileSchemaMeasure;
    coordinationQuery: ProfileSchemaMeasure;
    querySchemaDeltaBytes: number;
    coordinationSavingsPct: number;
  };
  scenarios: BenchmarkScenarioResult[];
  aggregates: {
    comparableJoinCount: number;
    correctCount: number;
    totalCount: number;
    typedJoinCalls: number;
    queryColdJoinCalls: number;
    queryWarmJoinCalls: number;
    typedJoinPayloadBytes: number;
    queryColdJoinPayloadBytes: number;
    queryWarmJoinPayloadBytes: number;
    warmJoinCallReductionPct: number;
    warmJoinPayloadReductionPct: number;
    coldJoinPayloadReductionPct: number;
    medianWarmLatencyDeltaMs: number;
  };
  killCriterion: KillCriterionEvaluation;
}

export interface RunScoutQueryBenchmarkOptions {
  mode?: "fixture" | "live";
  env?: NodeJS.ProcessEnv;
}

const FIXTURE_NOW = Date.parse("2026-12-12T10:00:00.000Z");

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function estimateTokens(bytes: number): number {
  return Math.ceil(bytes / 4);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function pctReduction(baseline: number, candidate: number): number {
  if (baseline <= 0) return 0;
  return ((baseline - candidate) / baseline) * 100;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function makeFixtureUsageReport(): ProviderUsageReport {
  const providers = [
    { id: "claude", name: "Claude", remaining: 62, plan: "Max", harness: "claude" },
    { id: "codex", name: "Codex", remaining: 88, plan: "Pro", harness: "codex" },
    { id: "kimi", name: "Kimi", remaining: 74, plan: "Plus", harness: "kimi" },
  ] as const;

  return {
    schema: "scout.provider-usage/v1",
    origin: "app",
    availability: "available",
    refresh: "not_requested",
    coverage: { endpointsScanned: 0, truncated: false },
    generatedAt: FIXTURE_NOW,
    generatedAtIso: new Date(FIXTURE_NOW).toISOString(),
    generatedAtLocal: "Dec 12, 10:00 AM UTC",
    providers: providers.map((p) => ({
      poolId: `app:${p.id}:5h`,
      identity: {
        provider: p.id,
        accountId: null,
        userId: null,
        endpointId: null,
        sessionId: null,
        harness: p.harness,
        transport: null,
      },
      routingProviderId: p.id,
      id: p.id,
      label: p.name,
      plan: p.plan,
      windows: [
        {
          facts: {
            id: `app:${p.id}:5h`,
            source: "provider_reported",
            provider: p.id,
            label: "5h",
            usedPercent: 100 - p.remaining,
            resetAt: FIXTURE_NOW + 4 * 3600_000,
            windowMs: 5 * 3600_000,
            capturedAt: FIXTURE_NOW - 12_000,
            ageMs: 12_000,
            observationSource: "Scout app",
          },
          label: "5h",
          usedPercent: 100 - p.remaining,
          percentRemaining: p.remaining,
          windowMs: 5 * 3600_000,
          resetAt: FIXTURE_NOW + 4 * 3600_000,
          resetAtIso: new Date(FIXTURE_NOW + 4 * 3600_000).toISOString(),
          resetAtLocal: "2:00 PM UTC",
          resetIn: "in 4h",
          source: "Scout app",
          freshness: {
            capturedAt: FIXTURE_NOW - 12_000,
            capturedAtIso: new Date(FIXTURE_NOW - 12_000).toISOString(),
            ageMs: 12_000,
            label: "12s ago",
            stale: false,
          },
        },
      ],
    })),
  };
}

function makeFixtureAgents() {
  const specs = [
    { id: "codex-reviewer", label: "Codex Reviewer", harness: "codex", model: "gpt-6.3-astra", state: "idle", workspace: "scout", routable: true },
    { id: "codex-builder", label: "Codex Builder", harness: "codex", model: "gpt-6.3-astra", state: "active", workspace: "scout", routable: true },
    { id: "claude-architect", label: "Claude Architect", harness: "claude", model: "claude-opus-4-6", state: "idle", workspace: "scout-apps", routable: true },
    { id: "claude-qa", label: "Claude QA", harness: "claude", model: "claude-sonnet-4-6", state: "active", workspace: "scout-apps", routable: true },
    { id: "kimi-research", label: "Kimi Researcher", harness: "kimi", model: "kimi-k2.5", state: "idle", workspace: "scout", routable: true },
    { id: "codex-ops", label: "Codex Ops", harness: "codex", model: "gpt-6.3-astra", state: "idle", workspace: "mesh-front-door", routable: true },
    { id: "claude-docs", label: "Claude Docs", harness: "claude", model: "claude-sonnet-4-6", state: "idle", workspace: "scout", routable: true },
    { id: "codex-mobile", label: "Codex Mobile", harness: "codex", model: "gpt-6.3-astra", state: "offline", workspace: "scout-ios", routable: false },
    { id: "claude-design", label: "Claude Design", harness: "claude", model: "claude-opus-4-6", state: "idle", workspace: "scout-apps", routable: true },
    { id: "kimi-bench", label: "Kimi Bench", harness: "kimi", model: "kimi-k2.5", state: "active", workspace: "scout", routable: true },
  ];

  return specs.map((spec, idx) => ({
    agentId: spec.id,
    label: spec.label,
    defaultLabel: spec.label,
    displayName: spec.label,
    handle: `@${spec.id}`,
    selector: `@${spec.id}`,
    defaultSelector: `@${spec.id}`,
    state: spec.state,
    registrationKind: "broker",
    routable: spec.routable,
    harness: spec.harness,
    model: spec.model,
    workspace: spec.workspace,
    node: "node-bench",
    projectRoot: `/workspace/${spec.workspace}`,
    transport: `${spec.harness}_acp`,
    sessionId: `sess-agent-${idx + 1}`,
  }));
}

function makeFixtureRadar(): ObservedSessionRadar {
  const entries = [
    { id: "sess-1", agent: "codex-builder", harness: "codex" as const, repo: "scout", branch: "main", state: "working" as const, files: 4 },
    { id: "sess-2", agent: "claude-qa", harness: "claude" as const, repo: "scout-apps", branch: "qa-polish", state: "working" as const, files: 6 },
    { id: "sess-3", agent: "kimi-bench", harness: "kimi" as const, repo: "scout", branch: "query-benchmark", state: "working" as const, files: 2 },
    { id: "sess-4", agent: "codex-reviewer", harness: "codex" as const, repo: "scout", branch: "main", state: "idle" as const, files: 0 },
    { id: "sess-5", agent: "claude-architect", harness: "claude" as const, repo: "scout-apps", branch: "main", state: "idle" as const, files: 0 },
  ];

  return {
    schema: "scout.session-radar/v1",
    scannedAt: FIXTURE_NOW,
    nodeId: "node-bench",
    availability: "available",
    sources: [],
    totalMatched: entries.length,
    truncated: false,
    sessions: entries.map((entry, idx) => ({
      identity: {
        nodeId: "node-bench",
        harness: entry.harness,
        nativeSessionId: entry.id,
      },
      links: [{ kind: "agent", id: entry.agent }],
      title: `Session ${entry.id} working on ${entry.repo} with detailed operator notes`,
      cwd: `/workspace/${entry.repo}`,
      repoName: entry.repo,
      branch: entry.branch,
      activity: {
        state: entry.state,
        lastActivityAt: FIXTURE_NOW - (idx + 1) * 5_000,
        ageSeconds: (idx + 1) * 5,
        activeTool: entry.state === "working" ? "edit_file" : "",
      },
      headline: `Detailed progress log for ${entry.agent} on ${entry.repo}/${entry.branch} with diff metrics and status`,
      changedFileCount: entry.files,
      hasBlocker: false,
      goal: `Deliver milestone work for ${entry.repo}`,
      blockers: [],
    })),
  };
}

function makeFixtureFlights(): ScoutFlightRecord[] {
  return [
    {
      id: "flt-bench-1",
      invocationId: "inv-bench-1",
      requesterId: "bench-agent",
      targetAgentId: "codex-builder",
      state: "running",
      summary: "Implement benchmark harness",
      startedAt: FIXTURE_NOW - 30_000,
      metadata: { requesterSessionId: "sess-bench-1" },
    },
    {
      id: "flt-bench-2",
      invocationId: "inv-bench-2",
      requesterId: "bench-agent",
      targetAgentId: "claude-qa",
      state: "running",
      summary: "Verify narrow viewport layout",
      startedAt: FIXTURE_NOW - 18_000,
      metadata: { requesterSessionId: "sess-bench-1" },
    },
    {
      id: "flt-bench-3",
      invocationId: "inv-bench-3",
      requesterId: "bench-agent",
      targetAgentId: "codex-reviewer",
      state: "completed",
      summary: "Reviewed Track 1 MCP profiles",
      startedAt: FIXTURE_NOW - 180_000,
      completedAt: FIXTURE_NOW - 120_000,
      metadata: { requesterSessionId: "sess-bench-1" },
    },
  ];
}

function makeFixtureAddressDeps(tempDir: string): AddressQueryServiceDeps {
  const storeOptions = { supportDirectory: tempDir };
  upsertA2AExposurePolicy(
    "codex-reviewer",
    {
      workloadId: "wl_11111111111111111111111111111111",
      scope: "owner",
      ownerHandle: "operator",
      slug: "codex-reviewer",
      cardVisibility: "private",
      posture: "read-only",
      offlineQueue: "hub",
    } as AgentExposurePolicy,
    storeOptions,
  );
  upsertA2AExposurePolicy(
    "claude-architect",
    {
      workloadId: "wl_22222222222222222222222222222222",
      scope: "team",
      teamId: "core",
      slug: "claude-architect",
      cardVisibility: "members",
      posture: "sandboxed",
      offlineQueue: "hub",
    } as AgentExposurePolicy,
    storeOptions,
  );
  return { storeOptions };
}

async function connectBenchmarkClient(options: {
  profile: string;
  mode: "fixture" | "live";
  env: NodeJS.ProcessEnv;
  fixture?: {
    watchStorePath: string;
    flights: ScoutFlightRecord[];
    addressDeps: AddressQueryServiceDeps;
  };
}) {
  const profile = resolveLocalMcpProfile(options.profile);
  const dependencies: Partial<BenchmarkServerDependencies> | undefined =
    options.mode === "fixture" && options.fixture
      ? {
          resolveBrokerUrl: () => "http://127.0.0.1:43110",
          resolveSenderId: async () => "bench-agent",
          getLocalNode: async () => ({ id: "node-bench", name: "bench-node", hostName: "bench.local" }),
          loadCrewSummary: async () => null,
          loadMeshOverview: async () => ({
            nodeId: "node-bench",
            machines: [{ id: "node-bench", name: "bench-node", online: true }],
          } as never),
          searchAgents: async () => makeFixtureAgents() as never,
          readSessionRadar: async (input) => {
            const radar = makeFixtureRadar();
            if (input.activeOnly) {
              const active = radar.sessions.filter((s) => s.activity.state === "working");
              return { ...radar, sessions: active, totalMatched: active.length };
            }
            return radar;
          },
          getFlight: async (_brokerUrl, flightId) =>
            options.fixture!.flights.find((f) => f.id === flightId) ?? null,
          listFlights: async (_brokerUrl, filter) => {
            const matched = options.fixture!.flights.filter((f) => {
              if (filter?.requesterSessionId) {
                return f.metadata?.requesterSessionId === filter.requesterSessionId;
              }
              if (filter?.requesterId) return f.requesterId === filter.requesterId;
              return false;
            });
            return { flights: matched, totalMatched: matched.length };
          },
          readProviderUsage: async () => makeFixtureUsageReport(),
          providerQuotaWatchStorePath: options.fixture.watchStorePath,
          providerExecutionIdentity: {
            sessionId: "sess-bench-1",
            harness: "claude",
            providerId: "claude",
          },
          providerNow: () => FIXTURE_NOW,
          addressServiceDeps: options.fixture.addressDeps,
        }
      : undefined;

  const server = createScoutMcpServer({
    defaultCurrentDirectory: process.cwd(),
    toolFilter: profile.includes,
    env: options.mode === "fixture"
      ? {
          PATH: options.env.PATH,
          OPENSCOUT_SESSION_ID: "sess-bench-1",
          OPENSCOUT_AGENT: "bench-agent",
          OPENSCOUT_HARNESS: "claude",
          OPENSCOUT_PROVIDER: "claude",
        }
      : options.env,
    dependencies,
  });

  const client = new Client({ name: "scout-query-benchmark", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  } catch (error) {
    await Promise.allSettled([client.close(), server.close()]);
    throw error;
  }

  return {
    client,
    close: async () => {
      await Promise.allSettled([client.close(), server.close()]);
    },
  };
}

function isAppOnlyTool(tool: { _meta?: Record<string, unknown> }): boolean {
  const ui = tool._meta?.ui as { visibility?: unknown } | undefined;
  return Array.isArray(ui?.visibility) && ui.visibility.length === 1 && ui.visibility[0] === "app";
}

async function measureProfileSchema(
  profileName: string,
  mode: "fixture" | "live",
  env: NodeJS.ProcessEnv,
  fixture?: {
    watchStorePath: string;
    flights: ScoutFlightRecord[];
    addressDeps: AddressQueryServiceDeps;
  },
): Promise<ProfileSchemaMeasure> {
  const conn = await connectBenchmarkClient({ profile: profileName, mode, env, fixture });
  try {
    const { tools } = await conn.client.listTools();
    const visible = tools.filter((tool) => !isAppOnlyTool(tool as { _meta?: Record<string, unknown> }));
    const visibleBytes = utf8Bytes(JSON.stringify(visible));
    return {
      profile: profileName,
      totalTools: tools.length,
      visibleTools: visible.length,
      appOnlyTools: tools.length - visible.length,
      visibleSchemaBytes: visibleBytes,
      estimatedSchemaTokens: estimateTokens(visibleBytes),
    };
  } finally {
    await conn.close();
  }
}

async function callToolTimed(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; parsed: unknown; bytes: number; latencyMs: number; isError: boolean }> {
  const started = performance.now();
  const result = await client.callTool({ name, arguments: args });
  const latencyMs = performance.now() - started;
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : JSON.stringify(part)))
    .join("\n");
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  const hasStructured = structured !== null && structured !== undefined;
  // Measure the exact representation used to derive the answer (apples-to-apples across arms).
  const bytes = utf8Bytes(JSON.stringify(hasStructured ? structured : content));
  let parsed: unknown = hasStructured ? structured : null;
  if (!hasStructured) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return {
    text,
    parsed,
    bytes,
    latencyMs,
    isError: Boolean(result.isError),
  };
}

type BenchmarkSession = {
  links?: { kind: string; id: string }[];
  repoName?: string;
  activity?: { state?: string };
  state?: string;
};
type BenchmarkCandidate = { routable?: boolean; agentId: string };
type BenchmarkProvider = { providerId: string; posture?: unknown };

function benchmarkProviders(parsed: unknown): BenchmarkProvider[] {
  const status = (parsed as { status?: { self?: BenchmarkProvider; peers?: BenchmarkProvider[] } } | null)?.status;
  return [...(status?.self ? [status.self] : []), ...(Array.isArray(status?.peers) ? status.peers : [])];
}

function assertTypedOk(toolName: string, call: { isError: boolean; text: string }): void {
  if (call.isError) {
    throw new Error(`Typed tool '${toolName}' returned error: ${call.text.slice(0, 240)}`);
  }
}

function stableNormalize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableNormalize).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableNormalize(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

interface ScenarioSpec {
  id: string;
  title: string;
  sources: number;
  isJoin: boolean;
  describeSection: "core" | "providers" | "address" | "all";
  queryCode: string;
  runTyped?: (client: Client) => Promise<{
    answer: unknown;
    toolCalls: number;
    responseBytes: number;
    latencyMs: number;
  }>;
  validateQueryAnswer?: (answer: unknown, mode: "fixture" | "live") => boolean;
}

const BENCHMARK_SCENARIOS: ScenarioSpec[] = [
  {
    id: "single_whoami",
    title: "Control: single local identity lookup",
    sources: 1,
    isJoin: false,
    describeSection: "core",
    queryCode: "const me = await scout.whoami(); return { senderId: me.defaultSenderId, brokerUrl: me.brokerUrl };",
    runTyped: async (client) => {
      const res = await callToolTimed(client, "whoami", {});
      const data = (res.parsed ?? {}) as Record<string, unknown>;
      return {
        answer: {
          senderId: typeof data.defaultSenderId === "string" ? data.defaultSenderId : null,
          brokerUrl: typeof data.brokerUrl === "string" ? data.brokerUrl : null,
        },
        toolCalls: 1,
        responseBytes: res.bytes,
        latencyMs: res.latencyMs,
      };
    },
  },
  {
    id: "fleet_dispatch_triage",
    title: "3-source join: provider advice + routable agents + active sessions",
    sources: 3,
    isJoin: true,
    describeSection: "all",
    queryCode: `
      const [advice, agentsRes, radar] = await Promise.all([
        scout.providers.advise({ role: "code_review", bias: "quota" }),
        scout.agents({ limit: 20 }),
        scout.sessions({ activeOnly: true, limit: 20 }),
      ]);
      const busy = new Set(radar.sessions.flatMap((s) => s.linkedAgentIds ?? []));
      const ready = agentsRes.candidates
        .filter((a) => a.routable && !busy.has(a.agentId))
        .map((a) => a.agentId)
        .sort();
      return {
        recommendation: advice.recommendation,
        bestAlternativeProvider: advice.bestAlternative?.route?.providerId ?? null,
        activeSessionCount: radar.sessions.length,
        readyAgentIds: ready,
      };
    `,
    runTyped: async (client) => {
      const started = performance.now();
      const [advise, agents, radar] = await Promise.all([
        callToolTimed(client, "providers", { role: "code_review", bias: "quota" }),
        callToolTimed(client, "agent_search", { limit: 20 }),
        callToolTimed(client, "session_radar", { mode: "sessions", activeOnly: true, limit: 20 }),
      ]);
      const latencyMs = performance.now() - started;
      assertTypedOk("providers", advise);
      assertTypedOk("agent_search", agents);
      assertTypedOk("session_radar", radar);
      const adviseObj = (advise.parsed ?? {}) as { advice?: { recommendation?: unknown; bestAlternative?: { route?: { providerId?: string } } } };
      const agentsObj = (agents.parsed ?? {}) as { candidates?: BenchmarkCandidate[] };
      const radarObj = (radar.parsed ?? {}) as { sessions?: BenchmarkSession[] };
      const sessions = Array.isArray(radarObj.sessions) ? radarObj.sessions : [];
      const busy = new Set<string>(
        sessions.flatMap((s) =>
          Array.isArray(s?.links)
            ? s.links.filter((l) => l?.kind === "agent").map((l) => String(l.id))
            : [],
        ),
      );
      const candidates = Array.isArray(agentsObj.candidates) ? agentsObj.candidates : [];
      const ready = candidates
        .filter((a) => Boolean(a?.routable) && !busy.has(a.agentId))
        .map((a) => String(a.agentId))
        .sort();
      return {
        answer: {
          recommendation: adviseObj.advice?.recommendation ?? null,
          bestAlternativeProvider: adviseObj.advice?.bestAlternative?.route?.providerId ?? null,
          activeSessionCount: sessions.length,
          readyAgentIds: ready,
        },
        toolCalls: 3,
        responseBytes: advise.bytes + agents.bytes + radar.bytes,
        latencyMs,
      };
    },
  },
  {
    id: "active_work_audit",
    title: "3-source join: identity + active sessions + provider snapshot",
    sources: 3,
    isJoin: true,
    describeSection: "all",
    queryCode: `
      const [me, radar, quota] = await Promise.all([
        scout.whoami(),
        scout.sessions({ activeOnly: true, limit: 20 }),
        scout.providers.snapshot(),
      ]);
      const allProviders = [
        ...(quota.self ? [quota.self] : []),
        ...quota.peers,
      ];
      const providers = allProviders
        .map((p) => ({
          id: p.providerId,
          posture: p.posture ?? null,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
      return {
        senderId: me.defaultSenderId,
        activeRepos: [...new Set(radar.sessions.map((s) => s.repoName).filter(Boolean))].sort(),
        providers,
      };
    `,
    runTyped: async (client) => {
      const started = performance.now();
      const [me, radar, quota] = await Promise.all([
        callToolTimed(client, "whoami", {}),
        callToolTimed(client, "session_radar", { mode: "sessions", activeOnly: true, limit: 20 }),
        callToolTimed(client, "providers", {}),
      ]);
      const latencyMs = performance.now() - started;
      assertTypedOk("whoami", me);
      assertTypedOk("session_radar", radar);
      assertTypedOk("providers", quota);
      const meObj = (me.parsed ?? {}) as { defaultSenderId?: string };
      const radarObj = (radar.parsed ?? {}) as { sessions?: BenchmarkSession[] };
      const sessions = Array.isArray(radarObj.sessions) ? radarObj.sessions : [];
      const rawProviders = benchmarkProviders(quota.parsed);
      const providers = rawProviders
        .map((p) => ({
          id: String(p.providerId),
          posture: p.posture ?? null,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
      return {
        answer: {
          senderId: typeof meObj.defaultSenderId === "string" ? meObj.defaultSenderId : null,
          activeRepos: [...new Set(sessions.map((s) => s?.repoName).filter(Boolean))].sort(),
          providers,
        },
        toolCalls: 3,
        responseBytes: me.bytes + radar.bytes + quota.bytes,
        latencyMs,
      };
    },
  },
  {
    id: "full_coordination_snapshot",
    title: "4-source join: identity + agents + sessions + providers summary",
    sources: 4,
    isJoin: true,
    describeSection: "all",
    queryCode: `
      const [me, agentsRes, radar, quota] = await Promise.all([
        scout.whoami(),
        scout.agents({ limit: 25 }),
        scout.sessions({ limit: 25 }),
        scout.providers.snapshot(),
      ]);
      const allProviders = [
        ...(quota.self ? [quota.self] : []),
        ...quota.peers,
      ];
      return {
        senderId: me.defaultSenderId,
        routableAgents: agentsRes.candidates.filter((a) => a.routable).length,
        totalSessions: radar.sessions.length,
        workingSessions: radar.sessions.filter((s) => s.state === "working").length,
        providerIds: allProviders.map((p) => p.providerId).sort(),
      };
    `,
    runTyped: async (client) => {
      const started = performance.now();
      const [me, agents, radar, quota] = await Promise.all([
        callToolTimed(client, "whoami", {}),
        callToolTimed(client, "agent_search", { limit: 25 }),
        callToolTimed(client, "session_radar", { mode: "sessions", limit: 25 }),
        callToolTimed(client, "providers", {}),
      ]);
      const latencyMs = performance.now() - started;
      assertTypedOk("whoami", me);
      assertTypedOk("agent_search", agents);
      assertTypedOk("session_radar", radar);
      assertTypedOk("providers", quota);
      const meObj = (me.parsed ?? {}) as { defaultSenderId?: string };
      const agentsObj = (agents.parsed ?? {}) as { candidates?: BenchmarkCandidate[] };
      const radarObj = (radar.parsed ?? {}) as { sessions?: BenchmarkSession[] };
      const candidates = Array.isArray(agentsObj.candidates) ? agentsObj.candidates : [];
      const sessions = Array.isArray(radarObj.sessions) ? radarObj.sessions : [];
      const rawProviders = benchmarkProviders(quota.parsed);
      return {
        answer: {
          senderId: typeof meObj.defaultSenderId === "string" ? meObj.defaultSenderId : null,
          routableAgents: candidates.filter((a) => Boolean(a?.routable)).length,
          totalSessions: sessions.length,
          workingSessions: sessions.filter((s) => (s?.activity?.state ?? s?.state) === "working").length,
          providerIds: rawProviders.map((p) => String(p.providerId)).sort(),
        },
        toolCalls: 4,
        responseBytes: me.bytes + agents.bytes + radar.bytes + quota.bytes,
        latencyMs,
      };
    },
  },
  {
    id: "address_policy_plan",
    title: "Query-only 3-op plan: list local A2A policies + dry-run set & grant diffs",
    sources: 3,
    isJoin: true,
    describeSection: "address",
    queryCode: `
      const listed = await scout.address.list();
      const targetId = listed.local[0]?.workloadId ?? "wl_11111111111111111111111111111111";
      const [setDiff, grantDiff] = await Promise.all([
        scout.address.previewSet({ agent: "codex-reviewer", scope: "team", team: "core", posture: "sandboxed" }),
        scout.address.previewGrant({ target: targetId, principal: "user:peer-1", actions: ["discover", "request"] }),
      ]);
      return {
        listedCount: listed.local.length,
        setChangeFields: setDiff.changes.map((c) => c.field).sort(),
        grantActions: grantDiff.after.allowedActions,
      };
    `,
    validateQueryAnswer: (answer, mode) => {
      if (!answer || typeof answer !== "object") return false;
      const obj = answer as {
        listedCount?: unknown;
        setChangeFields?: unknown;
        grantActions?: unknown;
      };
      if (stableNormalize(obj.grantActions) !== stableNormalize(["discover", "request"])) {
        return false;
      }
      if (!Array.isArray(obj.setChangeFields) || obj.setChangeFields.length === 0) {
        return false;
      }
      if (mode === "fixture") {
        return obj.listedCount === 2
          && stableNormalize(obj.setChangeFields) === stableNormalize(["cardVisibility", "posture", "scope", "teamId"]);
      }
      return typeof obj.listedCount === "number" && obj.listedCount >= 0;
    },
  },
];

export function evaluateScoutQueryKillCriterion(input: {
  profiles: ScoutQueryBenchmarkReport["profiles"];
  aggregates: ScoutQueryBenchmarkReport["aggregates"];
}): KillCriterionEvaluation {
  const { profiles, aggregates } = input;
  const rules: KillCriterionRule[] = [
    {
      id: "correctness_100pct",
      description: "All benchmark scenarios produce semantically identical results across typed and query arms.",
      passed: aggregates.totalCount > 0 && aggregates.correctCount === aggregates.totalCount,
      observed: `${aggregates.correctCount}/${aggregates.totalCount} scenarios correct`,
      threshold: "100% correct",
    },
    {
      id: "join_call_reduction",
      description: "Warm query cuts MCP tool calls by at least 50% on comparable multi-source joins (and cold does not exceed typed).",
      passed:
        aggregates.comparableJoinCount > 0
        && aggregates.warmJoinCallReductionPct >= 50
        && aggregates.queryColdJoinCalls <= aggregates.typedJoinCalls,
      observed: `${round1(aggregates.warmJoinCallReductionPct)}% warm call reduction (${aggregates.typedJoinCalls} typed -> ${aggregates.queryWarmJoinCalls} warm / ${aggregates.queryColdJoinCalls} cold)`,
      threshold: ">= 50% warm reduction and cold <= typed",
    },
    {
      id: "join_payload_reduction",
      description: "Warm query reduces returned model-context payload bytes by at least 35% on multi-source joins.",
      passed: aggregates.comparableJoinCount > 0 && aggregates.warmJoinPayloadReductionPct >= 35,
      observed: `${round1(aggregates.warmJoinPayloadReductionPct)}% warm payload reduction (${aggregates.typedJoinPayloadBytes} B -> ${aggregates.queryWarmJoinPayloadBytes} B)`,
      threshold: ">= 35% warm payload reduction",
    },
    {
      id: "schema_overhead_bounded",
      description: "Adding query to the coordination profile adds at most 2,048 bytes of visible MCP tool schema.",
      passed: profiles.querySchemaDeltaBytes <= 2048,
      observed: `+${profiles.querySchemaDeltaBytes} B`,
      threshold: "<= 2048 B",
    },
    {
      id: "warm_latency_acceptable",
      description: "Median warm query latency overhead vs typed tool calls stays within 150 ms.",
      passed: aggregates.medianWarmLatencyDeltaMs <= 150,
      observed: `${aggregates.medianWarmLatencyDeltaMs >= 0 ? "+" : ""}${round1(aggregates.medianWarmLatencyDeltaMs)} ms`,
      threshold: "<= +150 ms",
    },
  ];

  const correctnessPassed = rules[0].passed;
  const callsPassed = rules[1].passed;
  const payloadPassed = rules[2].passed;
  const allPassed = rules.every((rule) => rule.passed);

  let verdict: KillCriterionVerdict;
  let summary: string;
  if (!correctnessPassed || (!callsPassed && !payloadPassed)) {
    verdict = "delete";
    summary = "Failed kill criterion: query did not prove reliable correctness or meaningful join savings over typed MCP tools.";
  } else if (allPassed) {
    verdict = "keep";
    summary = "Passed all kill-criterion gates: query beats typed reads on multi-source join calls and context payload within bounded schema and latency budgets.";
  } else {
    verdict = "keep_opt_in";
    summary = "Partial win: keep query opt-in in the query group until remaining latency, schema, or payload gates clear.";
  }

  return { verdict, summary, rules };
}

export async function runScoutQueryBenchmark(
  options: RunScoutQueryBenchmarkOptions = {},
): Promise<ScoutQueryBenchmarkReport> {
  const mode = options.mode ?? "fixture";
  const env = options.env ?? process.env;
  let tempDir: string | null = null;
  let fixture:
    | {
        watchStorePath: string;
        flights: ScoutFlightRecord[];
        addressDeps: AddressQueryServiceDeps;
      }
    | undefined;

  try {
    if (mode === "fixture") {
      tempDir = mkdtempSync(join(tmpdir(), "scout-query-bench-"));
      fixture = {
        watchStorePath: join(tempDir, "watches.json"),
        flights: makeFixtureFlights(),
        addressDeps: makeFixtureAddressDeps(tempDir),
      };
    }

    const [defaultSchema, coordinationSchema, coordinationQuerySchema] = await Promise.all([
      measureProfileSchema("default", mode, env, fixture),
      measureProfileSchema("coordination", mode, env, fixture),
      measureProfileSchema("coordination,query", mode, env, fixture),
    ]);

    let typedConn: Awaited<ReturnType<typeof connectBenchmarkClient>> | null = null;
    let queryConn: Awaited<ReturnType<typeof connectBenchmarkClient>> | null = null;

    try {
      typedConn = await connectBenchmarkClient({ profile: "coordination", mode, env, fixture });
      queryConn = await connectBenchmarkClient({ profile: "coordination,query", mode, env, fixture });

      const scenarios: BenchmarkScenarioResult[] = [];
      const warmLatencyDeltas: number[] = [];

      for (const spec of BENCHMARK_SCENARIOS) {
        let typedMeasure: ArmMeasurement | undefined;
        let typedAnswer: unknown;
        let typedElapsedMs = 0;
        if (spec.runTyped) {
          const typed = await spec.runTyped(typedConn.client);
          typedAnswer = typed.answer;
          typedElapsedMs = typed.latencyMs;
          typedMeasure = {
            toolCalls: typed.toolCalls,
            responseBytes: typed.responseBytes,
            estimatedTokens: estimateTokens(typed.responseBytes),
            latencyMs: round1(typed.latencyMs),
            correct: true,
          };
        }

        // Cold query arm: describe(section) + code execution
        const describeCall = await callToolTimed(queryConn.client, "query", {
          describe: spec.describeSection,
        });
        const coldExec = await callToolTimed(queryConn.client, "query", {
          code: spec.queryCode,
        });
        const coldStruct = (coldExec.parsed ?? {}) as { ok?: boolean; value?: unknown };
        const coldValue = "value" in coldStruct ? coldStruct.value : coldExec.parsed;
        const coldOk = !describeCall.isError
          && !coldExec.isError
          && coldStruct.ok !== false
          && (spec.runTyped
            ? stableNormalize(coldValue) === stableNormalize(typedAnswer)
            : (spec.validateQueryAnswer ? spec.validateQueryAnswer(coldValue, mode) : true));

        // Warm query arm: single code execution (schema already known)
        const warmExec = await callToolTimed(queryConn.client, "query", {
          code: spec.queryCode,
        });
        const warmStruct = (warmExec.parsed ?? {}) as { ok?: boolean; value?: unknown };
        const warmValue = "value" in warmStruct ? warmStruct.value : warmExec.parsed;
        const warmOk = !warmExec.isError
          && warmStruct.ok !== false
          && (spec.runTyped
            ? stableNormalize(warmValue) === stableNormalize(typedAnswer)
            : (spec.validateQueryAnswer ? spec.validateQueryAnswer(warmValue, mode) : true));

        const coldBytes = describeCall.bytes + coldExec.bytes;
        const coldLatencyMs = round1(describeCall.latencyMs + coldExec.latencyMs);
        const warmLatencyMs = round1(warmExec.latencyMs);

        if (typedMeasure && spec.isJoin) {
          warmLatencyDeltas.push(warmExec.latencyMs - typedElapsedMs);
        }

        scenarios.push({
          id: spec.id,
          title: spec.title,
          sources: spec.sources,
          isJoin: spec.isJoin,
          hasTypedMcpEquivalent: Boolean(spec.runTyped),
          ...(typedMeasure ? { typed: typedMeasure } : {}),
          queryCold: {
            toolCalls: 2,
            responseBytes: coldBytes,
            estimatedTokens: estimateTokens(coldBytes),
            latencyMs: coldLatencyMs,
            correct: coldOk,
            ...(coldOk ? {} : { error: coldExec.text.slice(0, 240) }),
          },
          queryWarm: {
            toolCalls: 1,
            responseBytes: warmExec.bytes,
            estimatedTokens: estimateTokens(warmExec.bytes),
            latencyMs: warmLatencyMs,
            correct: warmOk,
            ...(warmOk
              ? {}
              : { error: warmExec.isError ? warmExec.text.slice(0, 240) : `mismatch: typed=${stableNormalize(typedAnswer)} query=${stableNormalize(warmValue)}` }),
          },
          warmCallReductionPct: typedMeasure ? round1(pctReduction(typedMeasure.toolCalls, 1)) : null,
          warmPayloadReductionPct: typedMeasure ? round1(pctReduction(typedMeasure.responseBytes, warmExec.bytes)) : null,
          coldPayloadReductionPct: typedMeasure ? round1(pctReduction(typedMeasure.responseBytes, coldBytes)) : null,
        });
      }

      const comparableJoins = scenarios.filter((s) => s.isJoin && s.hasTypedMcpEquivalent && s.typed);
      const typedJoinCalls = comparableJoins.reduce((acc, s) => acc + s.typed!.toolCalls, 0);
      const queryColdJoinCalls = comparableJoins.reduce((acc, s) => acc + s.queryCold.toolCalls, 0);
      const queryWarmJoinCalls = comparableJoins.reduce((acc, s) => acc + s.queryWarm.toolCalls, 0);
      const typedJoinPayloadBytes = comparableJoins.reduce((acc, s) => acc + s.typed!.responseBytes, 0);
      const queryColdJoinPayloadBytes = comparableJoins.reduce((acc, s) => acc + s.queryCold.responseBytes, 0);
      const queryWarmJoinPayloadBytes = comparableJoins.reduce((acc, s) => acc + s.queryWarm.responseBytes, 0);
      const correctCount = scenarios.filter((s) => s.queryCold.correct && s.queryWarm.correct).length;

      const profiles = {
        default: defaultSchema,
        coordination: coordinationSchema,
        coordinationQuery: coordinationQuerySchema,
        querySchemaDeltaBytes: coordinationQuerySchema.visibleSchemaBytes - coordinationSchema.visibleSchemaBytes,
        coordinationSavingsPct: round1(pctReduction(defaultSchema.visibleSchemaBytes, coordinationSchema.visibleSchemaBytes)),
      };

      const rawAggregates = {
        comparableJoinCount: comparableJoins.length,
        correctCount,
        totalCount: scenarios.length,
        typedJoinCalls,
        queryColdJoinCalls,
        queryWarmJoinCalls,
        typedJoinPayloadBytes,
        queryColdJoinPayloadBytes,
        queryWarmJoinPayloadBytes,
        warmJoinCallReductionPct: pctReduction(typedJoinCalls, queryWarmJoinCalls),
        warmJoinPayloadReductionPct: pctReduction(typedJoinPayloadBytes, queryWarmJoinPayloadBytes),
        coldJoinPayloadReductionPct: pctReduction(typedJoinPayloadBytes, queryColdJoinPayloadBytes),
        medianWarmLatencyDeltaMs: median(warmLatencyDeltas),
      };

      const killCriterion = evaluateScoutQueryKillCriterion({ profiles, aggregates: rawAggregates });

      return {
        schema: "scout.query-benchmark/v1",
        mode,
        generatedAt: new Date().toISOString(),
        profiles,
        scenarios,
        aggregates: {
          ...rawAggregates,
          warmJoinCallReductionPct: round1(rawAggregates.warmJoinCallReductionPct),
          warmJoinPayloadReductionPct: round1(rawAggregates.warmJoinPayloadReductionPct),
          coldJoinPayloadReductionPct: round1(rawAggregates.coldJoinPayloadReductionPct),
          medianWarmLatencyDeltaMs: round1(rawAggregates.medianWarmLatencyDeltaMs),
        },
        killCriterion,
      };
    } finally {
      await Promise.allSettled([typedConn?.close(), queryConn?.close()]);
    }
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

export function formatScoutQueryBenchmarkReport(report: ScoutQueryBenchmarkReport): string {
  const lines: string[] = [
    `query benchmark (${report.mode}) — verdict: ${report.killCriterion.verdict.toUpperCase()}`,
    "",
    "Visible MCP schema footprint:",
    `  default:            ${report.profiles.default.visibleTools} visible (+${report.profiles.default.appOnlyTools} app-only)  ${report.profiles.default.visibleSchemaBytes} B (~${report.profiles.default.estimatedSchemaTokens} tok)`,
    `  coordination:       ${report.profiles.coordination.visibleTools} visible (+${report.profiles.coordination.appOnlyTools} app-only)  ${report.profiles.coordination.visibleSchemaBytes} B (~${report.profiles.coordination.estimatedSchemaTokens} tok, -${report.profiles.coordinationSavingsPct}%)`,
    `  coordination,query: ${report.profiles.coordinationQuery.visibleTools} visible (+${report.profiles.coordinationQuery.appOnlyTools} app-only)  ${report.profiles.coordinationQuery.visibleSchemaBytes} B (+${report.profiles.querySchemaDeltaBytes} B)`,
    "",
    "Scenarios:",
  ];

  for (const s of report.scenarios) {
    const typedCol = s.typed
      ? `${s.typed.toolCalls} call(s), ${s.typed.responseBytes} B, ${s.typed.latencyMs} ms`
      : "n/a (query-only)";
    const warmDelta = s.warmPayloadReductionPct !== null
      ? ` (${s.warmPayloadReductionPct >= 0 ? "-" : "+"}${Math.abs(s.warmPayloadReductionPct)}% payload)`
      : "";
    lines.push(
      `  [${s.queryWarm.correct && s.queryCold.correct ? "PASS" : "FAIL"}] ${s.id} — ${s.title}`,
      `         typed: ${typedCol}`,
      `         cold:  ${s.queryCold.toolCalls} call(s), ${s.queryCold.responseBytes} B, ${s.queryCold.latencyMs} ms`,
      `         warm:  ${s.queryWarm.toolCalls} call(s), ${s.queryWarm.responseBytes} B, ${s.queryWarm.latencyMs} ms${warmDelta}`,
    );
  }

  lines.push(
    "",
    "Kill criterion checks:",
    ...report.killCriterion.rules.map(
      (r) => `  [${r.passed ? "PASS" : "FAIL"}] ${r.id}: ${r.observed} (threshold: ${r.threshold})`,
    ),
    "",
    `Verdict: ${report.killCriterion.verdict.toUpperCase()} — ${report.killCriterion.summary}`,
  );
  return lines.join("\n");
}

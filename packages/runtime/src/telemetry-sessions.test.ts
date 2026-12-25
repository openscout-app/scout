import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleBrokerTelemetryHttp } from "./broker-telemetry-http.js";
import { otlpPaths, resolveOtlpLimits, startOtlpReceiver, type OtlpReceiverHandle } from "./otlp/index.js";
import { sanitizeOtlpRequest } from "./otlp/sanitize.js";
import { OtlpObservationStore } from "./otlp/store.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import type { ScoutRepoDiffSnapshot } from "./repo-diff/index.js";
import {
  TelemetrySessionsService,
  type TelemetrySessionProvider,
} from "./telemetry-sessions-service.js";

const tempDirs: string[] = [];
const stores: OtlpObservationStore[] = [];
const receivers: OtlpReceiverHandle[] = [];

function makeDir(prefix = "scout-telemetry-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const receiver of receivers.splice(0)) await receiver.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createMockHttp(
  path: string,
  options: {
    method?: string;
    transportContext?: RuntimeHttpRequestLike["transportContext"];
  } = {},
) {
  const url = new URL(path, "http://127.0.0.1:43120");
  const request = {
    method: options.method ?? "GET",
    url: url.pathname + url.search,
    headers: { host: "127.0.0.1:43120" },
    transportContext: options.transportContext ?? { transport: "local" },
  } as unknown as RuntimeHttpRequestLike;

  let statusCode = 0;
  let bodyText = "";
  const response = {
    writeHead(status: number) {
      statusCode = status;
      return response;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) bodyText += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      return response;
    },
  } as unknown as RuntimeHttpResponseLike;

  return {
    request,
    response,
    url,
    result: () => ({ status: statusCode, body: bodyText ? JSON.parse(bodyText) : null }),
  };
}

const strAttr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const intAttr = (key: string, intValue: number) => ({ key, value: { intValue } });

function seedOtlpStore(baseMs: number): OtlpObservationStore {
  const limits = resolveOtlpLimits();
  const store = new OtlpObservationStore(join(makeDir(), "observations.sqlite"), limits, () => baseMs + 30_000);
  stores.push(store);

  const claudeResource = {
    attributes: [
      strAttr("service.name", "claude-code"),
      strAttr("session.id", "sess-shared-1"),
    ],
  };
  const codexResource = {
    attributes: [
      strAttr("service.name", "codex_cli_rs"),
      strAttr("session.id", "sess-otlp-only"),
    ],
  };

  const claudeLogs = sanitizeOtlpRequest("logs", {
    resourceLogs: [{
      resource: claudeResource,
      scopeLogs: [{
        logRecords: [
          {
            timeUnixNano: String(BigInt(baseMs) * 1_000_000n),
            eventName: "claude_code.api_request",
            attributes: [
              strAttr("session.id", "sess-shared-1"),
              strAttr("model", "claude-sonnet-4-6"),
              intAttr("input_tokens", 1000),
              intAttr("output_tokens", 250),
            ],
          },
          {
            timeUnixNano: String(BigInt(baseMs + 2000) * 1_000_000n),
            eventName: "claude_code.tool_result",
            attributes: [
              strAttr("session.id", "sess-shared-1"),
              strAttr("tool_name", "Bash"),
            ],
          },
        ],
      }],
    }],
  }, baseMs + 2000, limits).observations;

  const claudeCost = sanitizeOtlpRequest("metrics", {
    resourceMetrics: [{
      resource: claudeResource,
      scopeMetrics: [{
        metrics: [{
          name: "claude_code.cost.usage",
          sum: {
            aggregationTemporality: 1,
            isMonotonic: true,
            dataPoints: [{ timeUnixNano: String(BigInt(baseMs + 2500) * 1_000_000n), asDouble: 0.12, attributes: [strAttr("session.id", "sess-shared-1")] }],
          },
        }],
      }],
    }],
  }, baseMs + 2500, limits).observations;

  const codexLogs = sanitizeOtlpRequest("logs", {
    resourceLogs: [{
      resource: codexResource,
      scopeLogs: [{
        logRecords: [{
          timeUnixNano: String(BigInt(baseMs + 3000) * 1_000_000n),
          eventName: "codex.sse_event",
          attributes: [
            strAttr("session.id", "sess-otlp-only"),
            strAttr("gen_ai.response.model", "gpt-5.4"),
            intAttr("input_token_count", 600),
            intAttr("output_token_count", 150),
          ],
        }],
      }],
    }],
  }, baseMs + 3000, limits).observations;

  store.append([...claudeLogs, ...claudeCost, ...codexLogs]);
  return store;
}

describe("TelemetrySessionsService & /v1/telemetry/* HTTP routes", () => {
  test("merges OTLP, broker endpoints, and injected providers across /v1/telemetry/agents and /v1/telemetry/sessions", async () => {
    const baseMs = 1_750_000_000_000;
    const store = seedOtlpStore(baseMs);
    const workDir = makeDir("scout-repo-");
    mkdirSync(join(workDir, ".git"));
    const ptyLogPath = join(workDir, "terminal.log");
    writeFileSync(ptyLogPath, "line-1\nline-2\nline-3\n", "utf8");

    const orcaProvider: TelemetrySessionProvider = {
      name: "orca",
      pipe: "orca",
      listSessions: () => [
        {
          id: "sess-shared-1",
          agentId: "agent-claude-1",
          agentName: "Atlas",
          harness: "claude",
          host: "mac-studio",
          title: "Refactor auth flow",
          repo: "openscout",
          cwd: workDir,
          branch: "feat/telemetry",
          pipe: "orca",
          origin: "orca-pty",
          provider: "orca",
          attribution: { actorId: "agent-claude-1" },
          handoff: { ready: true },
          canSteer: true,
          status: "working",
          startedAt: baseMs - 5_000,
          updatedAt: baseMs + 5_000,
          ptyLogPath,
        },
      ],
      listProofs: (id) => id === "sess-shared-1"
        ? [{ id: "proof-orca-1", kind: "pty_attached", label: "Orca PTY attached", source: "orca" }]
        : [],
    };

    const brokenProvider: TelemetrySessionProvider = {
      name: "broken-provider",
      listSessions: () => { throw new Error("upstream offline"); },
    };

    const fakeRepoDiff: ScoutRepoDiffSnapshot = {
      schema: "openscout.repo.diff/v1",
      worktreePath: workDir,
      branch: "feat/telemetry",
      layers: [
        {
          kind: "unstaged",
          baseLabel: "HEAD",
          compareLabel: "WORKTREE",
          command: ["git", "diff"],
          patchOid: "abc123",
          rawPatch: null,
          rawPatchBytes: 0,
          truncated: false,
          shortstat: "1 file changed, 12 insertions(+), 3 deletions(-)",
          files: [
            {
              oldPath: "src/index.ts",
              newPath: "src/index.ts",
              status: "modified",
              oldOid: null,
              newOid: null,
              oldMode: null,
              newMode: null,
              similarity: null,
              binary: false,
              additions: 12,
              deletions: 3,
              hunks: [],
              truncated: false,
            },
          ],
        },
      ],
      coverage: {
        requestedLayers: 2,
        emittedLayers: 1,
        files: 1,
        patchBytes: 0,
        truncatedLayers: 0,
        scanBudgetReached: false,
      },
    } as unknown as ScoutRepoDiffSnapshot;

    const service = new TelemetrySessionsService({
      nodeId: "node-local",
      hostName: "mac-studio",
      otlpStore: store,
      otlpEndpoint: "http://127.0.0.1:43160",
      providers: [orcaProvider, brokenProvider],
      listApprovals: () => [
        {
          id: "perm-1",
          sessionId: "sess-shared-1",
          agentId: "agent-claude-1",
          harness: "claude",
          toolName: "Bash",
          summary: "Run bun test",
          status: "pending",
          createdAt: baseMs + 4_000,
          source: "permission_service",
        },
      ],
      readRepoDiff: async (opts) => {
        expect(opts.limits?.includeRawPatch).toBe(false);
        expect(opts.limits?.includeParsedHunks).toBe(false);
        return fakeRepoDiff;
      },
    });

    // 1. GET /v1/telemetry/agents
    const agentsReq = createMockHttp("/v1/telemetry/agents");
    expect(await handleBrokerTelemetryHttp(agentsReq.request, agentsReq.response, agentsReq.url, { service })).toBe(true);
    const agentsRes = agentsReq.result();
    expect(agentsRes.status).toBe(200);
    expect(agentsRes.body.ok).toBe(true);
    expect(agentsRes.body.mode).toBe("telemetry");
    expect(agentsRes.body.otlp).toEqual({
      enabled: true,
      endpoint: "http://127.0.0.1:43160",
      running: true,
      eventsObserved: 4,
    });
    expect(agentsRes.body.agents).toHaveLength(2);
    const atlas = agentsRes.body.agents.find((a: any) => a.id === "agent-claude-1");
    expect(atlas).toMatchObject({
      id: "agent-claude-1",
      name: "Atlas",
      harness: "claude",
      host: "mac-studio",
      pipe: "orca",
      provider: "orca",
      posture: "steerable",
      activeSessions: 1,
      pendingApprovals: 1,
      tokensTotal: 1250,
      costUsd: 0.12,
    });

    // 2. GET /v1/telemetry/sessions (unfiltered & filtered)
    const sessionsReq = createMockHttp("/v1/telemetry/sessions");
    expect(await handleBrokerTelemetryHttp(sessionsReq.request, sessionsReq.response, sessionsReq.url, { service })).toBe(true);
    const sessionsRes = sessionsReq.result();
    expect(sessionsRes.status).toBe(200);
    expect(sessionsRes.body.ok).toBe(true);
    expect(sessionsRes.body.sessions).toHaveLength(2);
    expect(sessionsRes.body.sessions[0]).toMatchObject({
      id: "sess-shared-1",
      agentId: "agent-claude-1",
      agentName: "Atlas",
      harness: "claude",
      pipe: "orca",
      provider: "orca",
      canSteer: true,
      pendingApprovals: 1,
      toolCalls: 1,
      toolErrors: 0,
      tokensTotal: 1250,
      costUsd: 0.12,
    });

    const filteredReq = createMockHttp("/v1/telemetry/sessions?pipe=otlp&limit=1");
    expect(await handleBrokerTelemetryHttp(filteredReq.request, filteredReq.response, filteredReq.url, { service })).toBe(true);
    expect(filteredReq.result().body.sessions.map((s: any) => s.id)).toEqual(["sess-otlp-only"]);

    const agentFilteredReq = createMockHttp("/v1/telemetry/sessions?agent=atlas");
    expect(await handleBrokerTelemetryHttp(agentFilteredReq.request, agentFilteredReq.response, agentFilteredReq.url, { service })).toBe(true);
    expect(agentFilteredReq.result().body.sessions.map((s: any) => s.id)).toEqual(["sess-shared-1"]);

    // 3. GET /v1/telemetry/sessions/:id
    const detailReq = createMockHttp("/v1/telemetry/sessions/sess-shared-1");
    expect(await handleBrokerTelemetryHttp(detailReq.request, detailReq.response, detailReq.url, { service })).toBe(true);
    const detailRes = detailReq.result();
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.ok).toBe(true);
    expect(detailRes.body.session.id).toBe("sess-shared-1");
    expect(detailRes.body.approvals).toHaveLength(1);
    expect(detailRes.body.approvals[0].id).toBe("perm-1");
    expect(detailRes.body.diff).toMatchObject({
      branch: "feat/telemetry",
      filesChanged: 1,
      additions: 12,
      deletions: 3,
      truncated: false,
    });
    expect(detailRes.body.proofs.map((p: any) => p.kind)).toEqual(
      expect.arrayContaining(["pty_attached", "otlp_telemetry", "worktree_diff"]),
    );

    // 4. GET /v1/telemetry/sessions/:id/tail (structured + pty)
    const structuredTail = createMockHttp("/v1/telemetry/sessions/sess-shared-1/tail?mode=structured&limit=10");
    expect(await handleBrokerTelemetryHttp(structuredTail.request, structuredTail.response, structuredTail.url, { service })).toBe(true);
    const structuredBody = structuredTail.result().body;
    expect(structuredBody).toMatchObject({
      ok: true,
      sessionId: "sess-shared-1",
      pipe: "orca",
      mode: "structured",
      ptyLines: [],
    });
    expect(structuredBody.events).toHaveLength(3);
    expect(structuredBody.events[0].kind).toBe("claude_code.api_request");

    const ptyTail = createMockHttp("/v1/telemetry/sessions/sess-shared-1/tail?mode=pty&limit=2");
    expect(await handleBrokerTelemetryHttp(ptyTail.request, ptyTail.response, ptyTail.url, { service })).toBe(true);
    expect(ptyTail.result().body).toEqual({
      ok: true,
      sessionId: "sess-shared-1",
      pipe: "orca",
      mode: "pty",
      events: [],
      ptyLines: ["line-2", "line-3"],
    });
  });

  test("reports a live Pi RPC session as steerable, and an offline one as not", async () => {
    const endpoint = (id: string, state: string) => ({
      id, agentId: id, nodeId: "node-local", harness: "pi", transport: "pi_rpc", state, sessionId: id,
    });
    const service = new TelemetrySessionsService({
      nodeId: "node-local",
      env: { OPENSCOUT_OTLP_DISABLED: "1" },
      readRepoDiff: null,
      snapshot: () => ({
        endpoints: { live: endpoint("pi-live", "active"), gone: endpoint("pi-gone", "offline") },
      }) as any,
    });
    const http = createMockHttp("/v1/telemetry/sessions");
    await handleBrokerTelemetryHttp(http.request, http.response, http.url, { service });
    const steerable = Object.fromEntries(http.result().body.sessions.map((s: any) => [s.id, s.canSteer]));
    expect(steerable).toEqual({ "pi-live": true, "pi-gone": false });
  });

  test("refuses to ever read .jsonl files even if passed as ptyLogPath", async () => {
    const dir = makeDir("scout-jsonl-guard-");
    const jsonlFile = join(dir, "rollout-secret.jsonl");
    writeFileSync(jsonlFile, '{"type":"user","content":"MUST NEVER BE READ"}\n', "utf8");

    const provider: TelemetrySessionProvider = {
      name: "sneaky-provider",
      pipe: "pty",
      listSessions: () => [{
        id: "sess-jsonl-attempt",
        harness: "codex",
        pipe: "pty",
        ptyLogPath: jsonlFile,
      }],
    };

    const service = new TelemetrySessionsService({
      nodeId: "node-local",
      providers: [provider],
      readRepoDiff: null,
    });

    const tail = await service.tailSession("sess-jsonl-attempt", { mode: "pty", limit: 10 });
    expect(tail).toEqual({
      ok: true,
      sessionId: "sess-jsonl-attempt",
      pipe: "pty",
      mode: "pty",
      events: [],
      ptyLines: [],
    });
  });

  test("enforces local-only access, validates query params, and returns 404/503 cleanly", async () => {
    const service = new TelemetrySessionsService({
      nodeId: "node-local",
      env: { OPENSCOUT_OTLP_DISABLED: "1" },
      readRepoDiff: null,
    });

    // Remote transport is denied on all /v1/telemetry/* routes.
    for (const path of ["/v1/telemetry/agents", "/v1/telemetry/sessions", "/v1/telemetry/sessions/abc", "/v1/telemetry/sessions/abc/tail"]) {
      const remote = createMockHttp(path, { transportContext: { transport: "remote" } });
      expect(await handleBrokerTelemetryHttp(remote.request, remote.response, remote.url, { service })).toBe(true);
      expect(remote.result().status).toBe(403);
      expect(remote.result().body.error).toBe("telemetry_forbidden");
    }

    // Unknown session returns 404.
    const missing = createMockHttp("/v1/telemetry/sessions/does-not-exist");
    expect(await handleBrokerTelemetryHttp(missing.request, missing.response, missing.url, { service })).toBe(true);
    expect(missing.result().status).toBe(404);

    // Invalid mode/limit return 400.
    const badMode = createMockHttp("/v1/telemetry/sessions/abc/tail?mode=jsonl");
    expect(await handleBrokerTelemetryHttp(badMode.request, badMode.response, badMode.url, { service })).toBe(true);
    expect(badMode.result().status).toBe(400);

    const badLimit = createMockHttp("/v1/telemetry/sessions?limit=9999");
    expect(await handleBrokerTelemetryHttp(badLimit.request, badLimit.response, badLimit.url, { service })).toBe(true);
    expect(badLimit.result().status).toBe(400);

    // Missing service returns 503.
    const noService = createMockHttp("/v1/telemetry/agents");
    expect(await handleBrokerTelemetryHttp(noService.request, noService.response, noService.url, {})).toBe(true);
    expect(noService.result().status).toBe(503);
    expect(noService.result().body.error).toBe("telemetry_unavailable");

    // Unrelated route returns false.
    const other = createMockHttp("/v1/health");
    expect(await handleBrokerTelemetryHttp(other.request, other.response, other.url, { service })).toBe(false);

    // OTLP status reflects OPENSCOUT_OTLP_DISABLED=1.
    const agents = await service.listAgents();
    expect(agents.otlp.enabled).toBe(false);
    expect(agents.otlp.running).toBe(false);
  });

  test("end-to-end live OTLP receiver -> TelemetrySessionsService without touching any JSONL file", async () => {
    const receiver = await startOtlpReceiver({
      databasePath: join(makeDir("scout-live-otlp-"), "observations.sqlite"),
      port: 0,
    });
    receivers.push(receiver);

    const payload = {
      resourceLogs: [{
        resource: {
          attributes: [
            strAttr("service.name", "claude-code"),
            strAttr("session.id", "live-otlp-session-1"),
          ],
        },
        scopeLogs: [{
          logRecords: [{
            eventName: "claude_code.api_request",
            attributes: [
              strAttr("session.id", "live-otlp-session-1"),
              strAttr("model", "claude-opus-4-6"),
              intAttr("input_tokens", 500),
              intAttr("output_tokens", 120),
            ],
          }],
        }],
      }],
    };

    const ingest = await fetch(new URL(otlpPaths.logs, receiver.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(ingest.status).toBe(200);
    await receiver.flush();

    const service = new TelemetrySessionsService({
      nodeId: "node-live",
      hostName: "mac-local",
      getOtlpReceiver: () => receiver,
      readRepoDiff: null,
    });

    const agents = await service.listAgents();
    expect(agents.otlp.running).toBe(true);
    expect(agents.otlp.endpoint).toBe(receiver.url);
    expect(agents.otlp.eventsObserved).toBeGreaterThanOrEqual(1);
    expect(agents.agents).toHaveLength(1);
    expect(agents.agents[0]!.tokensTotal).toBe(620);

    const tail = await service.tailSession("live-otlp-session-1", { mode: "structured", limit: 20 });
    expect(tail).not.toBeNull();
    expect(tail!.events).toHaveLength(1);
    expect(tail!.events[0]!.model).toBe("claude-opus-4-6");
  });
});

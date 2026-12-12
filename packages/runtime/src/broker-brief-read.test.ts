import { describe, expect, test } from "bun:test";
import type { AgentDefinition, AgentEndpoint, FlightRecord, InvocationRequest, NodeDefinition } from "@openscout/protocol";
import { BROKER_BRIEF_SCHEMA, createBrokerBriefRead, type BrokerBriefPayload } from "./broker-brief-read.js";
import { createBrokerHttpRouter } from "./broker-http-router.js";
import type { BrokerHttpRouterDeps } from "./broker-http-router.js";

function makeLocalDeps(overrides: Partial<Parameters<typeof createBrokerBriefRead>[0]> = {}) {
  const node: NodeDefinition = {
    id: "node-local",
    meshId: "mesh-1",
    name: "local-box",
    hostName: "local-box.local",
    brokerUrl: "http://127.0.0.1:43110",
    capabilities: [],
    registeredAt: 1_000,
    lastSeenAt: 2_000,
  };
  const agents: Record<string, AgentDefinition> = {
    "agent-local-active": {
      id: "agent-local-active",
      kind: "agent",
      displayName: "Codex Reviewer",
      handle: "codex-reviewer",
      selector: "@codex-reviewer",
      authorityNodeId: "node-local",
      workspaceQualifier: "scout",
      agentClass: "general",
      capabilities: [],
      wakePolicy: "on_demand",
      homeNodeId: "node-local",
      advertisedScope: "local",
      ownerId: "operator",
      definitionId: "agent-local-active",
      defaultSelector: "@codex-reviewer",
    },
    "agent-remote": {
      id: "agent-remote",
      kind: "agent",
      displayName: "Remote Builder",
      handle: "remote-builder",
      selector: "@remote-builder",
      authorityNodeId: "node-remote",
      workspaceQualifier: "infra",
      agentClass: "general",
      capabilities: [],
      wakePolicy: "on_demand",
      homeNodeId: "node-remote",
      advertisedScope: "mesh",
      ownerId: "operator",
      definitionId: "agent-remote",
      defaultSelector: "@remote-builder",
    },
  };
  const endpoints: Record<string, AgentEndpoint> = {
    "ep-local-1": {
      id: "ep-local-1",
      agentId: "agent-local-active",
      nodeId: "node-local",
      harness: "codex",
      transport: "codex_app_server",
      state: "active",
      projectRoot: "/repo/scout",
      metadata: { model: "gpt-6.3-astra" },
    },
    "ep-remote-1": {
      id: "ep-remote-1",
      agentId: "agent-remote",
      nodeId: "node-remote",
      harness: "claude",
      transport: "claude_stream_json",
      state: "active",
    },
  };
  const flights: Record<string, FlightRecord> = {
    "flt-mine": {
      id: "flt-mine",
      invocationId: "inv-mine",
      requesterId: "caller-a",
      targetAgentId: "agent-local-active",
      state: "running",
      startedAt: 5_000,
      output: "SECRET OUTPUT MUST NOT LEAK",
      summary: "SECRET SUMMARY MUST NOT LEAK",
    },
    "flt-other": {
      id: "flt-other",
      invocationId: "inv-other",
      requesterId: "caller-b",
      targetAgentId: "agent-local-active",
      state: "running",
      startedAt: 6_000,
      output: "OTHER CALLER SECRET",
    },
  };
  const knownInvocations = new Map<string, InvocationRequest>([
    [
      "inv-mine",
      {
        id: "inv-mine",
        requesterId: "caller-a",
        requesterNodeId: "node-local",
        targetAgentId: "agent-local-active",
        action: "consult",
        task: "check",
        ensureAwake: true,
        stream: true,
        createdAt: 5_000,
        metadata: { requesterSessionId: "sess-a", replyToSessionId: "sess-a" },
      },
    ],
  ]);

  return {
    nodeId: "node-local",
    now: () => 10_000,
    readNode: () => node,
    readAgentsSnapshot: () => ({ agents, endpoints }),
    readEndpoints: () => endpoints,
    readFlights: () => flights,
    knownInvocations,
    flightForInvocation: (invId: string) => Object.values(flights).find((f) => f.invocationId === invId),
    readSessionRadar: async () => ({
      status: 200,
      body: {
        schema: "scout.session-radar/v1",
        nodeId: "node-local",
        scannedAt: 9_900,
        availability: "available",
        sources: [],
        totalMatched: 1,
        truncated: false,
        sessions: [
          {
            identity: { nodeId: "node-local", harness: "claude", nativeSessionId: "nat-1" },
            links: [{ kind: "agent", id: "agent-local-active" }],
            title: "SECRET TRANSCRIPT TITLE",
            cwd: "/private/cwd/path",
            repoName: "scout",
            branch: "main",
            activity: { state: "working", lastActivityAt: 9_800, ageSeconds: 1, activeTool: "Edit" },
            headline: "SECRET HEADLINE BODY",
            changedFileCount: 3,
            hasBlocker: false,
          },
        ],
      },
    }),
    ...overrides,
  };
}

describe("createBrokerBriefRead", () => {
  test("returns bounded machine-local brief without next field, remote agents, raw bodies, or other callers' flights", async () => {
    const readBrief = createBrokerBriefRead(makeLocalDeps());

    // Without explicit requester scope, flights must remain unavailable (no cross-caller leakage).
    const unscoped = await readBrief(new URL("http://local/v1/brief"));
    expect(unscoped.status).toBe(200);
    const body = unscoped.body as BrokerBriefPayload & { next?: unknown };
    expect(body.schema).toBe(BROKER_BRIEF_SCHEMA);
    expect(body.next).toBeUndefined();
    expect(body.node).toEqual({ id: "node-local", name: "local-box", hostName: "local-box.local" });
    expect(body.agents.candidates.map((a) => a.agentId)).toEqual(["agent-local-active"]);
    expect(body.flights.ownerScope).toBe("unavailable");
    expect(body.flights.flights).toEqual([]);
    expect(body.coverage.status).toBe("complete");
    expect(body.coverage.timedOut).toEqual([]);

    // Metadata-only sessions: never leak title, headline, or cwd.
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("SECRET TRANSCRIPT TITLE");
    expect(serialized).not.toContain("SECRET HEADLINE BODY");
    expect(serialized).not.toContain("/private/cwd/path");
    expect(serialized).not.toContain("SECRET OUTPUT");
    expect(serialized).not.toContain("OTHER CALLER SECRET");

    // With explicit requesterSessionId, returns ONLY caller's own flight metadata (no output/summary).
    const scoped = await readBrief(new URL("http://local/v1/brief?requesterSessionId=sess-a"));
    expect(scoped.status).toBe(200);
    const scopedBody = scoped.body as BrokerBriefPayload;
    expect(scopedBody.flights.ownerScope).toBe("session");
    expect(scopedBody.flights.ownerId).toBe("sess-a");
    expect(scopedBody.flights.flights.map((f) => f.id)).toEqual(["flt-mine"]);
    expect(JSON.stringify(scopedBody.flights)).not.toContain("SECRET OUTPUT");
    expect(JSON.stringify(scopedBody.flights)).not.toContain("SECRET SUMMARY");
  });

  test("enforces hard wall-clock budgetMs and returns explicit partial coverage on slow section", async () => {
    const readBrief = createBrokerBriefRead(makeLocalDeps({
      readSessionRadar: () => new Promise((resolve) => {
        setTimeout(() => resolve({ status: 200, body: { sessions: [] } }), 400);
      }),
    }));

    const started = performance.now();
    const res = await readBrief(new URL("http://local/v1/brief?budgetMs=60&requesterId=caller-a"));
    const elapsed = performance.now() - started;

    expect(res.status).toBe(200);
    expect(elapsed).toBeLessThan(250);
    const body = res.body as BrokerBriefPayload;
    expect(body.coverage.status).toBe("partial");
    expect(body.coverage.budgetMs).toBe(60);
    expect(body.coverage.sections.sessions).toBe("timed_out");
    expect(body.coverage.sections.agents).toBe("ok");
    expect(body.coverage.sections.flights).toBe("ok");
    expect(body.coverage.timedOut).toEqual(["sessions"]);
    expect(body.agents.candidates).toHaveLength(1);
    expect(body.flights.flights.map((f) => f.id)).toEqual(["flt-mine"]);
  });

  test("rejects unknown, duplicate, or out-of-range query params with 400", async () => {
    const readBrief = createBrokerBriefRead(makeLocalDeps());
    expect((await readBrief(new URL("http://local/v1/brief?bogus=1"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?budgetMs=10"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?budgetMs=99999"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?agentLimit=0"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?agentLimit=1&agentLimit=2"))).status).toBe(400);
  });

  test("HTTP router enforces machine-local guard on GET /v1/brief (403 for remote/guest/scoped/forwarded)", async () => {
    const router = createBrokerHttpRouter({
      host: "127.0.0.1",
      port: 43110,
      nodeId: "node-local",
      brokerService: {
        readNode: async () => ({ id: "node-local", meshId: "m", name: "local", hostName: "local", brokerUrl: "http://127.0.0.1:43110", capabilities: [], registeredAt: 1, lastSeenAt: 1 }),
        readSnapshot: async () => ({ nodes: {}, actors: {}, agents: {}, endpoints: {}, conversations: {}, messages: {}, flights: {}, collaborationRecords: {} }),
      } as unknown as BrokerHttpRouterDeps["brokerService"],
      runtime: {
        peek: () => ({ endpoints: {}, flights: {} }),
        snapshot: () => ({ nodes: {}, conversations: {} }),
        recentEvents: () => [],
        collaborationRecord: () => undefined,
        flightForInvocation: () => undefined,
        upsertAgentIdentity: () => {},
        upsertEndpoint: () => {},
      },
      knownInvocations: new Map(),
      readObservedSessionCache: () => ({ scannedAt: 1, transcripts: [], processes: [], sources: [] } as never),
    } as unknown as BrokerHttpRouterDeps);

    const invoke = async (headers: Record<string, string>, transportContext: Record<string, unknown>) => {
      let status = 0;
      let rawBody = "";
      await router(
        {
          method: "GET",
          url: "/v1/brief",
          headers,
          transportContext,
        } as never,
        {
          writeHead(code: number) { status = code; },
          end(chunk?: string) { rawBody = chunk ?? ""; },
        } as never,
      );
      return { status, body: rawBody ? JSON.parse(rawBody) : null };
    };

    expect((await invoke({}, { transport: "remote" })).status).toBe(403);
    expect((await invoke({}, { transport: "local", guest: true })).status).toBe(403);
    expect((await invoke({}, { transport: "local", scoped: true })).status).toBe(403);
    expect((await invoke({ "x-openscout-forwarded-node-id": "node-peer" }, { transport: "local" })).status).toBe(403);

    const local = await invoke({}, { transport: "local" });
    expect(local.status).toBe(200);
    expect(local.body.schema).toBe(BROKER_BRIEF_SCHEMA);
  });
});

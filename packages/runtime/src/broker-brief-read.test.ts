import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { AgentDefinition, AgentEndpoint, FlightRecord, InvocationRequest, NodeDefinition } from "@openscout/protocol";
import { BROKER_BRIEF_SCHEMA, createBrokerBriefRead, type BrokerBriefPayload } from "./broker-brief-read.js";
import { resolveLocalBrokerSocketPathForBaseUrl } from "./broker-api.js";
import { resolveBrokerUrl } from "./broker-process-manager.js";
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
      labels: ["visible"],
      output: "SECRET OUTPUT MUST NOT LEAK",
      summary: "SECRET SUMMARY MUST NOT LEAK",
    } as FlightRecord,
    "flt-other": {
      id: "flt-other",
      invocationId: "inv-other",
      requesterId: "caller-b",
      targetAgentId: "agent-local-active",
      state: "running",
      startedAt: 6_000,
      output: "OTHER CALLER SECRET",
      metadata: { requesterSessionId: "sess-other", replyToSessionId: "sess-a" },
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
    expect(body.coverage.sections.flights).toBe("unscoped");
    expect(body.coverage.status).toBe("partial");
    expect(body.coverage.timedOut).toEqual([]);

    // Metadata-only sessions: never leak title, headline, or cwd.
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("SECRET TRANSCRIPT TITLE");
    expect(serialized).not.toContain("SECRET HEADLINE BODY");
    expect(serialized).not.toContain("/private/cwd/path");
    expect(serialized).not.toContain("SECRET OUTPUT");
    expect(serialized).not.toContain("OTHER CALLER SECRET");

    // With explicit requesterSessionId + requesterId, returns ONLY exact caller-owned flight
    // (must NOT match another caller's flight whose replyToSessionId happens to point to sess-a).
    const scoped = await readBrief(new URL("http://local/v1/brief?requesterSessionId=sess-a&requesterId=caller-a"));
    expect(scoped.status).toBe(200);
    const scopedBody = scoped.body as BrokerBriefPayload;
    expect(scopedBody.flights.ownerScope).toBe("session");
    expect(scopedBody.flights.ownerId).toBe("sess-a");
    expect(scopedBody.coverage.sections.flights).toBe("ok");
    expect(scopedBody.coverage.status).toBe("complete");
    expect(scopedBody.flights.flights.map((f) => f.id)).toEqual(["flt-mine"]);
    expect(scopedBody.flights.flights[0]!.labels).toEqual(["visible"]);
    expect(JSON.stringify(scopedBody.flights)).not.toContain("SECRET OUTPUT");
    expect(JSON.stringify(scopedBody.flights)).not.toContain("SECRET SUMMARY");
  });

  test("excludes operator and built-in agent definitions (scout, reviewer, builder, research) to match who/ask", async () => {
    const readBrief = createBrokerBriefRead(makeLocalDeps({
      readAgentsSnapshot: async () => ({
        agents: {
          "agent-real.local": {
            id: "agent-real.local",
            kind: "agent",
            definitionId: "auditor",
            displayName: "Auditor",
            handle: "auditor",
            selector: "@auditor",
            defaultSelector: "@auditor",
            agentClass: "general",
            capabilities: ["chat", "invoke"],
            wakePolicy: "on_demand",
            authorityNodeId: "node-local",
          },
          "reviewer.builtin": {
            id: "reviewer.builtin",
            kind: "agent",
            definitionId: "reviewer",
            displayName: "Built-in Reviewer",
            handle: "reviewer",
            selector: "@reviewer",
            defaultSelector: "@reviewer",
            agentClass: "general",
            capabilities: ["chat", "invoke"],
            wakePolicy: "on_demand",
            authorityNodeId: "node-local",
          },
          operator: {
            id: "operator",
            kind: "agent",
            definitionId: "operator",
            displayName: "Operator",
            handle: "operator",
            selector: "@operator",
            defaultSelector: "@operator",
            agentClass: "general",
            capabilities: ["chat"],
            wakePolicy: "manual",
            authorityNodeId: "node-local",
          },
        },
        endpoints: {
          "ep-real": {
            id: "ep-real",
            agentId: "agent-real.local",
            nodeId: "node-local",
            harness: "codex",
            transport: "local_socket",
            state: "idle",
          },
          "ep-rev": {
            id: "ep-rev",
            agentId: "reviewer.builtin",
            nodeId: "node-local",
            harness: "claude",
            transport: "local_socket",
            state: "active",
          },
        },
      }),
    }));
    const res = await readBrief(new URL("http://local/v1/brief"));
    expect(res.status).toBe(200);
    const body = res.body as BrokerBriefPayload;
    expect(body.agents.candidates.map((c) => c.agentId)).toEqual(["agent-real.local"]);
    expect(body.agents.candidates[0]?.routable).toBe(true);
  });

  test("marks partial coverage on synchronous budget overrun, stalled node read, and unavailable radar", async () => {
    // 1. Synchronous blocking readAgentsSnapshot exceeding budgetMs must NOT claim complete.
    const syncOverrun = createBrokerBriefRead(makeLocalDeps({
      readAgentsSnapshot: () => {
        const until = performance.now() + 80;
        while (performance.now() < until) { /* busy spin */ }
        return { agents: {}, endpoints: {} };
      },
    }));
    const syncRes = await syncOverrun(new URL("http://local/v1/brief?budgetMs=50"));
    expect(syncRes.status).toBe(200);
    const syncBody = syncRes.body as BrokerBriefPayload;
    expect(syncBody.coverage.status).toBe("partial");
    expect(syncBody.coverage.timedOut).toContain("agents");

    // 2. Stalled readNode is tracked in coverage and marks status partial.
    const stalledNode = createBrokerBriefRead(makeLocalDeps({
      readNode: () => new Promise(() => {}),
    }));
    const nodeRes = await stalledNode(new URL("http://local/v1/brief?budgetMs=55"));
    expect(nodeRes.status).toBe(200);
    const nodeBody = nodeRes.body as BrokerBriefPayload;
    expect(nodeBody.coverage.status).toBe("partial");
    expect(nodeBody.coverage.sections.node).toBe("timed_out");
    expect(nodeBody.coverage.timedOut).toContain("node");

    // 3. Unavailable radar propagates sessions: "unavailable" and partial coverage.
    const unavailRadar = createBrokerBriefRead(makeLocalDeps({
      readSessionRadar: async () => ({
        status: 200,
        body: { schema: "scout.session-radar/v1", nodeId: "node-local", availability: "unavailable", sessions: [] },
      }),
    }));
    const unavailRes = await unavailRadar(new URL("http://local/v1/brief"));
    expect(unavailRes.status).toBe(200);
    const unavailBody = unavailRes.body as BrokerBriefPayload;
    expect(unavailBody.coverage.status).toBe("partial");
    expect(unavailBody.coverage.sections.sessions).toBe("unavailable");
  });

  test("does not mark a local-authority agent routable from a remote-node endpoint", async () => {
    const readBrief = createBrokerBriefRead(makeLocalDeps({
      readAgentsSnapshot: () => ({
        agents: {
          "agent-local-only-remote-ep": {
            id: "agent-local-only-remote-ep",
            kind: "agent",
            displayName: "Remote Ep Agent",
            handle: "remote-ep",
            selector: "@remote-ep",
            authorityNodeId: "node-local",
            agentClass: "general",
            capabilities: [],
            wakePolicy: "on_demand",
            homeNodeId: "node-local",
            advertisedScope: "local",
            ownerId: "operator",
            definitionId: "agent-local-only-remote-ep",
            defaultSelector: "@remote-ep",
          },
        },
        endpoints: {
          "ep-on-remote": {
            id: "ep-on-remote",
            agentId: "agent-local-only-remote-ep",
            nodeId: "node-remote",
            harness: "codex",
            transport: "codex_app_server",
            state: "active",
            projectRoot: "/remote/repo",
          },
        },
      }),
    }));
    const res = await readBrief(new URL("http://local/v1/brief"));
    const body = res.body as BrokerBriefPayload;
    expect(body.agents.candidates[0]).toMatchObject({
      agentId: "agent-local-only-remote-ep",
      routable: false,
      state: "offline",
      workspace: null,
    });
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

  test("uses live runtime endpoints when scope=agents snapshot omits endpoints", async () => {
    const localAgent: AgentDefinition = {
      id: "codex-live.local",
      kind: "agent",
      definitionId: "codex-live",
      displayName: "Codex Live",
      handle: "codex-live",
      selector: "@codex-live",
      defaultSelector: "@codex-live",
      agentClass: "general",
      capabilities: ["chat", "invoke"],
      wakePolicy: "on_demand",
      authorityNodeId: "node-local",
    };
    const liveEndpoint: AgentEndpoint = {
      id: "ep-codex-live",
      agentId: "codex-live.local",
      nodeId: "node-local",
      harness: "codex",
      transport: "local_socket",
      state: "active",
      cwd: "/workspace/app",
      projectRoot: "/workspace/app",
      metadata: { model: "gpt-6.3-astra" },
    };

    // 1. Direct createBrokerBriefRead: readAgentsSnapshot returns endpoints: {} (like scope=agents)
    const readBrief = createBrokerBriefRead(makeLocalDeps({
      readAgentsSnapshot: async () => ({
        agents: { [localAgent.id]: localAgent },
        endpoints: {},
      }),
      readEndpoints: () => ({ [liveEndpoint.id]: liveEndpoint }),
    }));
    const directRes = await readBrief(new URL("http://local/v1/brief"));
    expect(directRes.status).toBe(200);
    const directBody = directRes.body as BrokerBriefPayload;
    expect(directBody.agents.candidates).toEqual([
      expect.objectContaining({
        agentId: "codex-live.local",
        state: "active",
        routable: true,
        harness: "codex",
        model: "gpt-6.3-astra",
        workspace: "app",
      }),
    ]);

    // 2. End-to-end through createBrokerHttpRouter where brokerService.readSnapshot({ scope: "agents" }) omits endpoints
    const router = createBrokerHttpRouter({
      host: "127.0.0.1",
      port: 43110,
      nodeId: "node-local",
      brokerService: {
        readNode: async () => ({ id: "node-local", meshId: "m", name: "local", hostName: "local", brokerUrl: "http://127.0.0.1:43110", capabilities: [], registeredAt: 1, lastSeenAt: 1 }),
        readSnapshot: async () => ({
          nodes: {},
          actors: {},
          agents: { [localAgent.id]: localAgent },
          endpoints: {},
          conversations: {},
          messages: {},
          flights: {},
          collaborationRecords: {},
        }),
      } as unknown as BrokerHttpRouterDeps["brokerService"],
      runtime: {
        peek: () => ({ endpoints: { [liveEndpoint.id]: liveEndpoint }, flights: {} }),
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

    let status = 0;
    let rawBody = "";
    await router(
      {
        method: "GET",
        url: "/v1/brief",
        headers: { host: "127.0.0.1:43110" },
        transportContext: { transport: "unix", remoteAddress: "unix" },
      } as never,
      {
        writeHead(code: number) { status = code; },
        end(chunk?: string) { rawBody = chunk ?? ""; },
      } as never,
    );
    expect(status).toBe(200);
    const routerBody = JSON.parse(rawBody) as BrokerBriefPayload;
    expect(routerBody.agents.candidates).toEqual([
      expect.objectContaining({
        agentId: "codex-live.local",
        state: "active",
        routable: true,
        harness: "codex",
        model: "gpt-6.3-astra",
        workspace: "app",
      }),
    ]);
  });

  test("rejects unknown, duplicate, or out-of-range query params with 400", async () => {
    const readBrief = createBrokerBriefRead(makeLocalDeps());
    expect((await readBrief(new URL("http://local/v1/brief?bogus=1"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?budgetMs=10"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?budgetMs=99999"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?agentLimit=0"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?agentLimit=1&agentLimit=2"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?budgetMs=%2050%0A"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?project=%FF"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?project=%ZZ"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?requesterId=a%20b"))).status).toBe(400);
    expect((await readBrief(new URL("http://local/v1/brief?requesterId=a%C2%85b"))).status).toBe(400);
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
    expect((await invoke({ "x-forwarded-for": "10.0.0.1" }, { transport: "local" })).status).toBe(403);
    expect((await invoke({ forwarded: "for=10.0.0.1" }, { transport: "local" })).status).toBe(403);
    expect((await invoke({ origin: "https://evil.example" }, { transport: "local" })).status).toBe(403);
    expect((await invoke({}, undefined as unknown as Record<string, unknown>)).status).toBe(403);

    const local = await invoke({}, { transport: "local" });
    expect(local.status).toBe(200);
    expect(local.body.schema).toBe(BROKER_BRIEF_SCHEMA);

    const invokeUrl = async (url: string) => {
      let status = 0;
      let rawBody = "";
      await router(
        {
          method: "GET",
          url,
          headers: {},
          transportContext: { transport: "local" },
        } as never,
        {
          writeHead(code: number) { status = code; },
          end(chunk?: string) { rawBody = chunk ?? ""; },
        } as never,
      );
      return { status, body: rawBody ? JSON.parse(rawBody) : null };
    };

    const dupOwnership = await invokeUrl("/v1/flights?requesterSessionId=sess-a&ownership=causal&ownership=exact");
    expect(dupOwnership.status).toBe(400);
    expect(dupOwnership.body.error).toBe("invalid_flight_ownership");

    const paddedOwnership = await invokeUrl("/v1/flights?requesterSessionId=sess-a&ownership=%20exact%20");
    expect(paddedOwnership.status).toBe(400);
    expect(paddedOwnership.body.error).toBe("invalid_flight_ownership");

    const validExact = await invokeUrl("/v1/flights?requesterSessionId=sess-a&ownership=exact");
    expect(validExact.status).toBe(200);
    expect(validExact.body.ownership).toBe("exact");

    const dupFlightId = await invokeUrl("/v1/flights?requesterSessionId=sess-a&ownership=exact&flightId=a&flightId=b");
    expect(dupFlightId.status).toBe(400);
    expect(dupFlightId.body.error).toBe("invalid_flight_id");

    const blankFlightId = await invokeUrl("/v1/flights?requesterSessionId=sess-a&ownership=exact&flightId=%20");
    expect(blankFlightId.status).toBe(400);
    expect(blankFlightId.body.error).toBe("invalid_flight_id");

    const validFlightId = await invokeUrl("/v1/flights?requesterSessionId=sess-a&ownership=exact&flightId=flt-missing&limit=1");
    expect(validFlightId.status).toBe(200);
    expect(validFlightId.body.flightIdFiltered).toBe(true);
    expect(validFlightId.body.flights).toEqual([]);

    // Causal query and active=1 MUST filter by flightId BEFORE pagination and keep invocations aligned.
    const causalFlights: Record<string, any> = {};
    const causalInvocations = new Map<string, any>();
    for (let i = 0; i < 210; i += 1) {
      causalInvocations.set(`inv-c-${i}`, {
        id: `inv-c-${i}`,
        requesterId: "caller-a",
        targetAgentId: "worker",
        action: "consult",
        task: "check",
        createdAt: 1_000 + i,
        trace: { traceId: "trace-210", spanId: `span-${i}` },
      });
      causalFlights[`flt-c-${i}`] = {
        id: `flt-c-${i}`,
        invocationId: `inv-c-${i}`,
        requesterId: "caller-a",
        targetAgentId: "worker",
        state: "running",
        startedAt: 1_000 + i,
      };
    }
    const causalRouter = createBrokerHttpRouter({
      host: "127.0.0.1",
      port: 43110,
      nodeId: "node-local",
      brokerService: {
        readNode: async () => ({ id: "node-local", meshId: "m", name: "local", hostName: "local", brokerUrl: "http://127.0.0.1:43110", capabilities: [], registeredAt: 1, lastSeenAt: 1 }),
        readSnapshot: async () => ({ nodes: {}, actors: {}, agents: {}, endpoints: {}, conversations: {}, messages: {}, flights: causalFlights, collaborationRecords: {} }),
      } as unknown as BrokerHttpRouterDeps["brokerService"],
      runtime: {
        peek: () => ({ endpoints: {}, flights: causalFlights }),
        snapshot: () => ({ nodes: {}, conversations: {} }),
        recentEvents: () => [],
        collaborationRecord: () => undefined,
        flightForInvocation: (invId: string) => Object.values(causalFlights).find((f: any) => f.invocationId === invId),
        upsertAgentIdentity: () => {},
        upsertEndpoint: () => {},
      },
      knownInvocations: causalInvocations,
      readObservedSessionCache: () => ({ scannedAt: 1, transcripts: [], processes: [], sources: [] } as never),
    } as unknown as BrokerHttpRouterDeps);

    const invokeCausal = async (url: string) => {
      let status = 0;
      let rawBody = "";
      await causalRouter(
        { method: "GET", url, headers: {}, transportContext: { transport: "local" } } as never,
        { writeHead(code: number) { status = code; }, end(chunk?: string) { rawBody = chunk ?? ""; } } as never,
      );
      return { status, body: rawBody ? JSON.parse(rawBody) : null };
    };

    const causalOldest = await invokeCausal("/v1/flights?traceId=trace-210&limit=1&flightId=flt-c-0");
    expect(causalOldest.status).toBe(200);
    expect(causalOldest.body.flightIdFiltered).toBe(true);
    expect(causalOldest.body.totalMatched).toBe(1);
    expect(causalOldest.body.flights.map((f: any) => f.id)).toEqual(["flt-c-0"]);
    expect(causalOldest.body.invocations.map((inv: any) => inv.id)).toEqual(["inv-c-0"]);

    const causalMissing = await invokeCausal("/v1/flights?traceId=trace-210&limit=1&flightId=flt-missing");
    expect(causalMissing.status).toBe(200);
    expect(causalMissing.body.totalMatched).toBe(0);
    expect(causalMissing.body.flights).toEqual([]);
    expect(causalMissing.body.invocations).toEqual([]);

    const activeMissing = await invokeCausal("/v1/flights?active=1&flightId=flt-missing");
    expect(activeMissing.status).toBe(200);
    expect(activeMissing.body.flightIdFiltered).toBe(true);
    expect(activeMissing.body.flights).toEqual([]);
  });

  test("resolveLocalBrokerSocketPathForBaseUrl matches custom broker URL, explicit socket, /tmp support dir, and rejects unrelated URLs", () => {
    expect(
      resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:32109", {
        OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
        OPENSCOUT_SUPPORT_DIRECTORY: "/tmp/scout-test-sup",
      }),
    ).toBe("/tmp/scout-test-sup/runtime/broker.sock");

    expect(
      resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:32109", {
        OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
        OPENSCOUT_SUPPORT_DIRECTORY: "/tmp/scout-test-sup",
        OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/custom.sock",
      }),
    ).toBe("/tmp/custom.sock");

    expect(
      resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:39999", {
        OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
        OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/custom.sock",
      }),
    ).toBeNull();

    expect(
      resolveLocalBrokerSocketPathForBaseUrl("http://peer.example.test:43110", {
        OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
        OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/custom.sock",
      }),
    ).toBeNull();

    // OPENSCOUT_STATE_DIR takes precedence over OPENSCOUT_SUPPORT_DIRECTORY.
    expect(
      resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:32109", {
        OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
        OPENSCOUT_STATE_DIR: "/tmp/primary-state",
        OPENSCOUT_SUPPORT_DIRECTORY: "/tmp/alias-support",
      }),
    ).toBe("/tmp/primary-state/runtime/broker.sock");

    // Distinct OPENSCOUT_BROKER_PORT must NOT match when OPENSCOUT_BROKER_URL overrides it.
    expect(
      resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:32222", {
        OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
        OPENSCOUT_BROKER_PORT: "32222",
        OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/custom.sock",
      }),
    ).toBeNull();

    // Mesh advertise scope ignores loopback OPENSCOUT_BROKER_URL advertisements (matches broker-process-manager).
    const isolatedDir = mkdtempSync(join(tmpdir(), "scout-sock-mesh-"));
    try {
      expect(
        resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:32109", {
          OPENSCOUT_SUPPORT_DIRECTORY: isolatedDir,
          OPENSCOUT_ADVERTISE_SCOPE: "mesh",
          OPENSCOUT_BROKER_PORT: "32222",
          OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
          OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/explicit.sock",
        }),
      ).toBeNull();

      // Discovery env flags (OPENSCOUT_NETWORK_DISCOVERY_ENABLED / OPENSCOUT_OSN_DISCOVERY_ENABLED) trigger mesh scope.
      expect(
        resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:32109", {
          OPENSCOUT_SUPPORT_DIRECTORY: isolatedDir,
          OPENSCOUT_NETWORK_DISCOVERY_ENABLED: "true",
          OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
          OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/explicit.sock",
        }),
      ).toBeNull();
      expect(
        resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:32109", {
          OPENSCOUT_SUPPORT_DIRECTORY: isolatedDir,
          OPENSCOUT_OSN_DISCOVERY_ENABLED: "1",
          OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
          OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/explicit.sock",
        }),
      ).toBeNull();

      // IPv6 loopback URL matches canonical resolveBrokerUrl mesh refusal.
      const ipv6MeshEnv = {
        OPENSCOUT_SUPPORT_DIRECTORY: isolatedDir,
        OPENSCOUT_ADVERTISE_SCOPE: "mesh",
        OPENSCOUT_BROKER_URL: "http://[::1]:32109",
        OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/explicit.sock",
      };
      expect(resolveBrokerUrl("127.0.0.1", 43110, "mesh", ipv6MeshEnv, "192.168.1.50")).toBe("https://192.168.1.50:43110");
      expect(resolveLocalBrokerSocketPathForBaseUrl("http://[::1]:32109", ipv6MeshEnv)).toBeNull();

      // Persisted mesh-bind.json requires version === 1; unversioned files are ignored.
      writeFileSync(join(isolatedDir, "mesh-bind.json"), JSON.stringify({ advertiseScope: "mesh" }));
      expect(
        resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:32109", {
          OPENSCOUT_SUPPORT_DIRECTORY: isolatedDir,
          OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
          OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/explicit.sock",
        }),
      ).toBe("/tmp/explicit.sock");

      writeFileSync(join(isolatedDir, "mesh-bind.json"), JSON.stringify({ version: 1, advertiseScope: "mesh" }));
      expect(
        resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:32109", {
          OPENSCOUT_SUPPORT_DIRECTORY: isolatedDir,
          OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
          OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/explicit.sock",
        }),
      ).toBeNull();

      // Persisted settings.json network.openScoutNetwork.discoveryEnabled triggers mesh scope when mesh-bind.json is absent.
      rmSync(join(isolatedDir, "mesh-bind.json"));
      writeFileSync(
        join(isolatedDir, "settings.json"),
        JSON.stringify({ network: { openScoutNetwork: { discoveryEnabled: true } } }),
      );
      expect(
        resolveLocalBrokerSocketPathForBaseUrl("http://127.0.0.1:32109", {
          OPENSCOUT_SUPPORT_DIRECTORY: isolatedDir,
          OPENSCOUT_BROKER_URL: "http://127.0.0.1:32109",
          OPENSCOUT_BROKER_SOCKET_PATH: "/tmp/explicit.sock",
        }),
      ).toBeNull();
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  });
});

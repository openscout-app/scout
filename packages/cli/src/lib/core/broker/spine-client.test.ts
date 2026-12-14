import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSpineClient,
  SpineTransportError,
  type SpineFetchLike,
} from "@openscout/client";
import {
  applyEntriesToLegacyState,
  createEmptyLegacyReplayState,
  openSpineKernel,
  resolveMountedSpinePath,
  type SpineKernel,
} from "@openscout/runtime/spine";
type BrokerJournalEntry = Parameters<typeof applyEntriesToLegacyState>[1][number];
import {
  queryRuntimeIdentitySnapshot,
  queryRuntimeRegistrySnapshot,
} from "@openscout/runtime/routing";
import {
  createCliSpineClient,
  isSpineRouteNotFoundError,
  loadSpineScopedContext,
  resolveCliSpineMode,
  SPINE_RESYNC_BACKOFF_MS,
  waitForSpineFlight,
  type SpineResyncBackoffInfo,
} from "./spine-client.ts";
import {
  loadScoutBrokerContextResult,
  readScoutBrokerHealth,
  readScoutBrokerSnapshotResult,
  ScoutFlightWaitError,
  waitForScoutFlight,
} from "./service.ts";
import { resolveMeshEnrollPeerUrls, type MeshTrustFetch } from "../mesh/trust-service.ts";
import { loadMeshStatus } from "../mesh/service.ts";
import { buildScoutAskReceipt } from "./ask.ts";

type BunServer = ReturnType<typeof Bun.serve>;

type LiveSpineServer = {
  dir: string;
  port: number;
  baseUrl: string;
  socketPath: string;
  kernel: SpineKernel;
  seenPaths: string[];
  seenTransports: ("http" | "uds")[];
  switchKernel: (next: SpineKernel) => void;
  closeAllStreams: () => void;
  close: () => Promise<void>;
};

const activeServers: LiveSpineServer[] = [];
const tempDirs: string[] = [];

const originalEnv = {
  OPENSCOUT_SPINE_MODE: process.env.OPENSCOUT_SPINE_MODE,
  OPENSCOUT_HOME: process.env.OPENSCOUT_HOME,
  OPENSCOUT_SUPPORT_DIRECTORY: process.env.OPENSCOUT_SUPPORT_DIRECTORY,
  OPENSCOUT_CONTROL_HOME: process.env.OPENSCOUT_CONTROL_HOME,
  OPENSCOUT_BROKER_URL: process.env.OPENSCOUT_BROKER_URL,
  OPENSCOUT_BROKER_PORT: process.env.OPENSCOUT_BROKER_PORT,
  OPENSCOUT_BROKER_SOCKET_PATH: process.env.OPENSCOUT_BROKER_SOCKET_PATH,
};
const originalFetch = globalThis.fetch;

function restoreEnvKey(key: keyof typeof originalEnv): void {
  const val = originalEnv[key];
  if (val === undefined) delete process.env[key];
  else process.env[key] = val;
}

function isolateOpenScoutEnv(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-cli-spine-env-"));
  tempDirs.push(dir);
  process.env.OPENSCOUT_HOME = dir;
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = dir;
  process.env.OPENSCOUT_CONTROL_HOME = dir;
  delete process.env.OPENSCOUT_BROKER_URL;
  delete process.env.OPENSCOUT_BROKER_PORT;
  delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
  delete process.env.OPENSCOUT_SPINE_MODE;
  return dir;
}

function startLiveSpineServer(options: {
  nodeId?: string;
  mountMode?: "primary" | "shadow";
  extraHandler?: (req: Request, url: URL) => Promise<Response | null> | Response | null;
} = {}): LiveSpineServer {
  const nodeId = options.nodeId ?? "node_cli_spine_1";
  const mountMode = options.mountMode ?? "primary";
  const dir = mkdtempSync(join(tmpdir(), "scout-cli-spine-srv-"));
  const socketPath = join(dir, "broker.sock");
  let currentKernel = openSpineKernel({
    dbPath: join(dir, "spine-1.sqlite"),
    nodeId,
    heartbeatMs: 0,
  });

  const seenPaths: string[] = [];
  const seenTransports: ("http" | "uds")[] = [];
  const activeStreamControllers = new Set<AbortController>();

  const makeDispatch = (transport: "http" | "uds") => async (req: Request): Promise<Response> => {
    const url = new URL(req.url, "http://localhost");
    seenPaths.push(`${req.method} ${url.pathname}${url.search}`);
    seenTransports.push(transport);

    if (options.extraHandler) {
      const custom = await options.extraHandler(req, url);
      if (custom) return custom;
    }

    const mounted = resolveMountedSpinePath(url.pathname, mountMode);
    if (!mounted || mounted.kind !== "spine") {
      return new Response(JSON.stringify({ error: "not_found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }

    const rewrittenUrl = new URL(`${mounted.rewrittenPath}${url.search}`, "http://localhost").toString();

    if (mounted.rewrittenPath === "/v1/changes/stream") {
      const ac = new AbortController();
      const onCallerAbort = () => ac.abort();
      req.signal.addEventListener("abort", onCallerAbort, { once: true });
      activeStreamControllers.add(ac);
      const wrappedReq = new Request(rewrittenUrl, {
        method: req.method,
        headers: req.headers,
        signal: ac.signal,
      });
      const res = await currentKernel.httpHandler(wrappedReq);
      if (res.status !== 200) {
        activeStreamControllers.delete(ac);
        req.signal.removeEventListener("abort", onCallerAbort);
      } else {
        ac.signal.addEventListener("abort", () => {
          activeStreamControllers.delete(ac);
          req.signal.removeEventListener("abort", onCallerAbort);
        }, { once: true });
      }
      return res;
    }

    const rewrittenReq = new Request(rewrittenUrl, {
      method: req.method,
      headers: req.headers,
      body: req.method !== "GET" && req.method !== "HEAD" ? await req.text() : undefined,
      signal: req.signal,
    });
    return currentKernel.httpHandler(rewrittenReq);
  };

  const tcpServer: BunServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: makeDispatch("http"),
  });

  const udsServer: BunServer = Bun.serve({
    unix: socketPath,
    fetch: makeDispatch("uds"),
  });

  const closeAllStreams = () => {
    for (const ac of [...activeStreamControllers]) {
      ac.abort();
      activeStreamControllers.delete(ac);
    }
  };

  const server: LiveSpineServer = {
    dir,
    port: tcpServer.port!,
    baseUrl: `http://127.0.0.1:${tcpServer.port}`,
    socketPath,
    get kernel() {
      return currentKernel;
    },
    seenPaths,
    seenTransports,
    switchKernel(next: SpineKernel) {
      const prev = currentKernel;
      currentKernel = next;
      closeAllStreams();
      prev.close();
    },
    closeAllStreams,
    async close() {
      closeAllStreams();
      tcpServer.stop(true);
      udsServer.stop(true);
      currentKernel.close();
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };

  activeServers.push(server);
  return server;
}

function seedFixtureTopology(kernel: SpineKernel, nodeId = "node_cli_spine_1"): void {
  const now = 1_710_000_000_000;
  kernel.writer.commitBatch([
    {
      op: "node.put",
      idem: "seed:node:1",
      record: {
        id: nodeId,
        meshId: "mesh-test",
        name: "workstation-a",
        hostName: "workstation-a.example.test",
        advertiseScope: "local",
        brokerUrl: "http://127.0.0.1:43110",
        registeredAt: now,
      },
    },
    {
      op: "node.put",
      idem: "seed:node:2",
      record: {
        id: "node_peer_2",
        meshId: "mesh-test",
        name: "studio-box",
        hostName: "studio-box.example.test",
        advertiseScope: "mesh",
        brokerUrl: "https://198.51.100.12:43110",
        registeredAt: now,
      },
    },
    {
      op: "actor.put",
      idem: "seed:actor:op",
      record: {
        id: "operator",
        kind: "person",
        displayName: "Operator",
        handle: "operator",
      },
    },
    {
      op: "actor.put",
      idem: "seed:actor:agent1",
      record: {
        id: "agent-alpha",
        kind: "agent",
        displayName: "Agent Alpha",
        handle: "alpha",
        definitionId: "alpha",
        agentClass: "general",
        capabilities: ["chat"],
        wakePolicy: "on_demand",
        homeNodeId: nodeId,
        authorityNodeId: nodeId,
        advertiseScope: "local",
      },
    },
    {
      op: "endpoint.put",
      idem: "seed:ep:1",
      record: {
        id: "ep-alpha-1",
        actorId: "agent-alpha",
        agentId: "agent-alpha",
        nodeId,
        harness: "claude",
        transport: "local_socket",
        state: "idle",
      },
    },
    {
      op: "conversation.put",
      idem: "seed:conv:1",
      record: {
        id: "conv-1",
        kind: "direct",
        title: "Operator <> Alpha",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: nodeId,
        participantIds: ["operator", "agent-alpha"],
      },
    },
    {
      op: "invocation.create",
      idem: "seed:inv:1",
      record: {
        id: "inv-1",
        requesterId: "operator",
        requesterNodeId: nodeId,
        targetActorId: "agent-alpha",
        targetAgentId: "agent-alpha",
        conversationId: "conv-1",
        action: "consult",
        task: "Check status",
        createdAt: now,
      },
    },
    {
      op: "flight.put",
      idem: "seed:flt:1",
      record: {
        id: "flt-1",
        invocationId: "inv-1",
        requesterId: "operator",
        targetActorId: "agent-alpha",
        targetAgentId: "agent-alpha",
        state: "running",
        summary: "Working",
        startedAt: now,
        updatedAt: now,
      },
    },
    {
      op: "message.post",
      idem: "seed:msg:1",
      record: {
        id: "msg-1",
        conversationId: "conv-1",
        actorId: "operator",
        originNodeId: nodeId,
        class: "operator",
        body: "Hello Alpha",
        visibility: "private",
        policy: "durable",
        createdAt: now,
      },
    },
  ]);
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(originalEnv) as Array<keyof typeof originalEnv>) {
    restoreEnvKey(key);
  }
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

describe("Wave 2c CLI & MCP Spine cutover", () => {
  test("resolveCliSpineMode defaults to off and parses shadow/primary strictly", () => {
    expect(resolveCliSpineMode({})).toBe("off");
    expect(resolveCliSpineMode({ OPENSCOUT_SPINE_MODE: "" })).toBe("off");
    expect(resolveCliSpineMode({ OPENSCOUT_SPINE_MODE: "off" })).toBe("off");
    expect(resolveCliSpineMode({ OPENSCOUT_SPINE_MODE: "0" })).toBe("off");
    expect(resolveCliSpineMode({ OPENSCOUT_SPINE_MODE: "false" })).toBe("off");
    expect(resolveCliSpineMode({ OPENSCOUT_SPINE_MODE: "shadow" })).toBe("shadow");
    expect(resolveCliSpineMode({ OPENSCOUT_SPINE_MODE: "PRIMARY" })).toBe("primary");
    expect(() => resolveCliSpineMode({ OPENSCOUT_SPINE_MODE: "invalid-mode" })).toThrow(
      /Invalid OPENSCOUT_SPINE_MODE/,
    );
  });

  test("OPENSCOUT_SPINE_MODE=off makes 0 Spine calls and preserves 100% legacy behavior", async () => {
    isolateOpenScoutEnv();
    process.env.OPENSCOUT_SPINE_MODE = "off";

    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      seen.push(`${req.method} ${url.pathname}${url.search}`);
      if (url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-legacy", meshId: "mesh-1" });
      }
      if (url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-legacy", meshId: "mesh-1", name: "legacy", advertiseScope: "local", registeredAt: 1 });
      }
      if (url.pathname === "/v1/snapshot") {
        return jsonResponse({
          nodes: { "node-legacy": { id: "node-legacy", meshId: "mesh-1", name: "legacy", advertiseScope: "local", registeredAt: 1 } },
          actors: {},
          agents: {},
          endpoints: {},
          conversations: {},
          bindings: {},
          messages: {},
          readCursors: {},
          invocations: {},
          flights: {},
          collaborationRecords: {},
        });
      }
      if (url.pathname === "/v1/flights/flt-legacy") {
        return jsonResponse({
          flight: {
            id: "flt-legacy",
            invocationId: "inv-legacy",
            requesterId: "operator",
            targetAgentId: "agent-1",
            state: "completed",
            output: "done",
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;

    const ctx = await loadScoutBrokerContextResult("http://127.0.0.1:49991", { scope: "identity" });
    expect(ctx.ok).toBe(true);
    expect(seen).toContain("GET /v1/snapshot?scope=identity");
    expect(seen.some((p) => p.includes("/v1/head") || p.includes("/spine/v1/") || p.includes("/v1/flight/"))).toBe(false);

    const flight = await waitForScoutFlight("http://127.0.0.1:49991", "flt-legacy", { exactFlight: true });
    expect(flight.state).toBe("completed");
    expect(seen).toContain("GET /v1/flights/flt-legacy");
    expect(seen.some((p) => p.includes("/v1/flight/") || p.includes("/v1/changes/stream"))).toBe(false);
  });

  test("primary mode (HTTP & UDS) loads scoped contexts with 0 /v1/snapshot calls and exact collection filtering", async () => {
    isolateOpenScoutEnv();
    const live = startLiveSpineServer({ nodeId: "node_primary_1", mountMode: "primary" });
    seedFixtureTopology(live.kernel, "node_primary_1");
    process.env.OPENSCOUT_SPINE_MODE = "primary";

    // 1. HTTP: scope="identity" -> only head, node, actor (matches queryRuntimeIdentitySnapshot).
    live.seenPaths.length = 0;
    const identityRes = await loadScoutBrokerContextResult(live.baseUrl, { scope: "identity" });
    expect(identityRes.ok).toBe(true);
    if (identityRes.ok) {
      expect(identityRes.context.node.id).toBe("node_primary_1");
      expect(Object.keys(identityRes.context.snapshot.nodes).sort()).toEqual(["node_peer_2", "node_primary_1"]);
      expect(identityRes.context.snapshot.actors.operator?.displayName).toBe("Operator");
      expect(identityRes.context.snapshot.agents["agent-alpha"]?.displayName).toBe("Agent Alpha");
      expect(Object.keys(identityRes.context.snapshot.endpoints)).toHaveLength(0);
      expect(Object.keys(identityRes.context.snapshot.conversations)).toHaveLength(0);
      expect(Object.keys(identityRes.context.snapshot.flights)).toHaveLength(0);
      expect(Object.keys(identityRes.context.snapshot.messages)).toHaveLength(0);
    }
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    expect(live.seenPaths.some((p) => p.includes("/v1/endpoint"))).toBe(false);
    expect(live.seenPaths.some((p) => p.includes("/v1/conversation"))).toBe(false);
    expect(live.seenPaths.some((p) => p.includes("/v1/flight"))).toBe(false);
    expect(live.seenPaths.some((p) => p.includes("/v1/message"))).toBe(false);
    expect(live.seenPaths.some((p) => p.includes("/v1/invocation"))).toBe(false);

    // 2. HTTP: scope="agents" -> only head and actor (skips /v1/node; current local agents only).
    live.seenPaths.length = 0;
    const agentsRes = await loadScoutBrokerContextResult(live.baseUrl, { scope: "agents" });
    expect(agentsRes.ok).toBe(true);
    if (agentsRes.ok) {
      expect(Object.keys(agentsRes.context.snapshot.agents)).toEqual(["agent-alpha"]);
    }
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    expect(live.seenPaths.some((p) => p.includes("/v1/node"))).toBe(false);
    expect(live.seenPaths.some((p) => p.includes("/v1/conversation"))).toBe(false);
    expect(live.seenPaths.some((p) => p.includes("/v1/message"))).toBe(false);

    // 3. HTTP: scope="conversations" -> retains conversations, bounded messages, invocations, flights, and referenced endpoints.
    live.seenPaths.length = 0;
    const convRes = await loadScoutBrokerContextResult(live.baseUrl, { scope: "conversations" });
    expect(convRes.ok).toBe(true);
    if (convRes.ok) {
      expect(convRes.context.snapshot.conversations["conv-1"]?.title).toBe("Operator <> Alpha");
      expect(convRes.context.snapshot.flights["flt-1"]?.targetAgentId).toBe("agent-alpha");
      expect(convRes.context.snapshot.messages["msg-1"]?.body).toBe("Hello Alpha");
      expect(convRes.context.snapshot.invocations["inv-1"]?.targetAgentId).toBe("agent-alpha");
      expect(convRes.context.snapshot.endpoints["ep-alpha-1"]?.agentId).toBe("agent-alpha");
    }
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);

    // 4. UDS: configure local daemon port + socketPath so default local URL routes over UDS.
    process.env.OPENSCOUT_BROKER_PORT = String(live.port);
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = live.socketPath;
    live.seenPaths.length = 0;
    live.seenTransports.length = 0;
    const udsRes = await loadScoutBrokerContextResult(live.baseUrl, { scope: "conversations" });
    expect(udsRes.ok).toBe(true);
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    expect(live.seenTransports.length).toBeGreaterThan(0);
    expect(live.seenTransports.every((t) => t === "uds")).toBe(true);

    // 5. readScoutBrokerSnapshotResult also routes through Spine with 0 /v1/snapshot calls.
    live.seenPaths.length = 0;
    const snapRes = await readScoutBrokerSnapshotResult(live.baseUrl);
    expect(snapRes.ok).toBe(true);
    if (snapRes.ok) {
      expect(snapRes.snapshot.messages["msg-1"]?.body).toBe("Hello Alpha");
      expect(snapRes.snapshot.invocations["inv-1"]?.targetAgentId).toBe("agent-alpha");
    }
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
  });

  test("shadow mode routes over /spine/v1/... (HTTP & UDS) with 0 /v1/snapshot calls", async () => {
    isolateOpenScoutEnv();
    const live = startLiveSpineServer({ nodeId: "node_shadow_1", mountMode: "shadow" });
    seedFixtureTopology(live.kernel, "node_shadow_1");
    process.env.OPENSCOUT_SPINE_MODE = "shadow";

    // HTTP shadow
    live.seenPaths.length = 0;
    live.seenTransports.length = 0;
    const httpRes = await loadScoutBrokerContextResult(live.baseUrl, { scope: "identity" });
    expect(httpRes.ok).toBe(true);
    if (httpRes.ok) {
      expect(httpRes.context.node.id).toBe("node_shadow_1");
      expect(httpRes.context.snapshot.agents["agent-alpha"]?.displayName).toBe("Agent Alpha");
    }
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    expect(live.seenPaths.every((p) => p.startsWith("GET /spine/v1/"))).toBe(true);
    expect(live.seenTransports.every((t) => t === "http")).toBe(true);

    // UDS shadow: configure local daemon port + socketPath
    process.env.OPENSCOUT_BROKER_PORT = String(live.port);
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = live.socketPath;
    live.seenPaths.length = 0;
    live.seenTransports.length = 0;
    const udsRes = await loadScoutBrokerContextResult(live.baseUrl, { scope: "conversations" });
    expect(udsRes.ok).toBe(true);
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    expect(live.seenPaths.every((p) => p.startsWith("GET /spine/v1/"))).toBe(true);
    expect(live.seenTransports.every((t) => t === "uds")).toBe(true);

    // waitForScoutFlight in shadow mode over UDS
    live.seenPaths.length = 0;
    const waitPromise = waitForScoutFlight(live.baseUrl, "flt-1", { timeoutSeconds: 3 });
    const shadowTimer = setTimeout(() => {
      live.kernel.writer.commit({
        op: "flight.put",
        idem: "shadow:complete:1",
        record: {
          id: "flt-1",
          invocationId: "inv-1",
          requesterId: "operator",
          targetActorId: "agent-alpha",
          targetAgentId: "agent-alpha",
          state: "completed",
          output: "shadow-done",
          completedAt: Date.now(),
        },
      });
    }, 25);
    let done;
    try {
      done = await waitPromise;
    } finally {
      clearTimeout(shadowTimer);
    }
    expect(done.state).toBe("completed");
    expect(done.output).toBe("shadow-done");
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    expect(live.seenPaths.some((p) => p.startsWith("GET /spine/v1/flight/flt-1"))).toBe(true);
    expect(live.seenPaths.some((p) => p.startsWith("GET /spine/v1/changes/stream"))).toBe(true);
  });

  test("default bounded context caps history reads instead of pulling unwindowed history", async () => {
    isolateOpenScoutEnv();
    const live = startLiveSpineServer({ nodeId: "node_bounded", mountMode: "primary" });
    seedFixtureTopology(live.kernel, "node_bounded");

    for (let i = 2; i <= 18; i += 1) {
      live.kernel.writer.commit({
        op: "message.post",
        idem: `bound:msg:${i}`,
        record: {
          id: `msg-${String(i).padStart(2, "0")}`,
          conversationId: "conv-1",
          actorId: "operator",
          originNodeId: "node_bounded",
          class: "operator",
          body: `message ${i}`,
          visibility: "private",
          policy: "durable",
          createdAt: 1_710_000_000_000 + i * 1000,
        },
      });
    }

    const client = createCliSpineClient(live.baseUrl, { mode: "primary", socketPath: null });
    const ctx = await loadSpineScopedContext(client, undefined, {
      baseUrl: live.baseUrl,
      pageSize: 3,
      messageLimit: 5,
    });
    expect(Object.keys(ctx.snapshot.messages)).toHaveLength(5);
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
  });

  test("mesh trust-service resolves peers via Spine with 0 /v1/snapshot calls and falls back cleanly on 404", async () => {
    isolateOpenScoutEnv();
    const live = startLiveSpineServer({ nodeId: "node_mesh_1", mountMode: "primary" });
    seedFixtureTopology(live.kernel, "node_mesh_1");
    process.env.OPENSCOUT_SPINE_MODE = "primary";

    live.seenPaths.length = 0;
    const urls = await resolveMeshEnrollPeerUrls(live.baseUrl, "studio-box", fetch, "node_mesh_1");
    expect(urls).toEqual(["https://198.51.100.12:43110"]);
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    expect(live.seenPaths.some((p) => p.startsWith("GET /v1/node"))).toBe(true);

    // 404 fallback to older broker without Spine
    const legacySeen: string[] = [];
    const olderBrokerFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      legacySeen.push(url);
      if (url.endsWith("/v1/snapshot?scope=identity")) {
        return jsonResponse({
          nodes: {
            "peer-old": {
              id: "peer-old",
              name: "old-box",
              hostName: "old-box.example.test",
              brokerUrl: "https://198.51.100.22:43110",
            },
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as MeshTrustFetch;

    const fallbackUrls = await resolveMeshEnrollPeerUrls("http://127.0.0.1:49992", "old-box", olderBrokerFetch, "self-node");
    expect(fallbackUrls).toEqual(["https://198.51.100.22:43110"]);
    expect(legacySeen.some((u) => u.endsWith("/v1/head"))).toBe(true);
    expect(legacySeen.some((u) => u.endsWith("/v1/snapshot?scope=identity"))).toBe(true);
  });

  test("mesh service loadMeshStatus reads nodes from Spine with 0 /v1/snapshot calls", async () => {
    isolateOpenScoutEnv();
    const live = startLiveSpineServer({
      nodeId: "node_mesh_status_1",
      mountMode: "primary",
      extraHandler: (_req, url) => {
        if (url.pathname === "/health") {
          return jsonResponse({ ok: true, nodeId: "node_mesh_status_1", meshId: "mesh-test" });
        }
        return null;
      },
    });
    seedFixtureTopology(live.kernel, "node_mesh_status_1");
    process.env.OPENSCOUT_SPINE_MODE = "primary";
    process.env.OPENSCOUT_BROKER_URL = live.baseUrl;

    live.seenPaths.length = 0;
    const report = await loadMeshStatus({ all: true });
    expect(report.localNode?.id).toBe("node_mesh_status_1");
    expect(Object.keys(report.nodes).sort()).toEqual(["node_mesh_status_1", "node_peer_2"]);
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    expect(live.seenPaths.some((p) => p.startsWith("GET /v1/node"))).toBe(true);
  });

  test("loadScoutBrokerContextResult falls back on 404 route-not-mounted but propagates HTTP 500 without calling /v1/snapshot", async () => {
    isolateOpenScoutEnv();
    process.env.OPENSCOUT_SPINE_MODE = "primary";

    // 1. 404 on /v1/head -> falls back cleanly to legacy /v1/node + /v1/snapshot
    const seen404: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      seen404.push(`${req.method} ${url.pathname}${url.search}`);
      if (url.pathname === "/v1/head") return jsonResponse({ error: "not_found" }, 404);
      if (url.pathname === "/health") return jsonResponse({ ok: true, nodeId: "node-old", meshId: "mesh-1" });
      if (url.pathname === "/v1/node") return jsonResponse({ id: "node-old", meshId: "mesh-1", name: "old", advertiseScope: "local", registeredAt: 1 });
      if (url.pathname === "/v1/snapshot") {
        return jsonResponse({
          nodes: { "node-old": { id: "node-old", meshId: "mesh-1", name: "old", advertiseScope: "local", registeredAt: 1 } },
          actors: {}, agents: {}, endpoints: {}, conversations: {}, bindings: {}, messages: {},
          readCursors: {}, invocations: {}, flights: {}, collaborationRecords: {},
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;

    const fallbackCtx = await loadScoutBrokerContextResult("http://127.0.0.1:49994", { scope: "identity" });
    expect(fallbackCtx.ok).toBe(true);
    expect(seen404).toContain("GET /v1/head");
    expect(seen404).toContain("GET /v1/snapshot?scope=identity");

    // 2. HTTP 500 on /v1/head -> returns snapshot_read_failed and NEVER calls /v1/snapshot
    const seen500: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      seen500.push(`${req.method} ${url.pathname}${url.search}`);
      if (url.pathname === "/v1/head") {
        return jsonResponse({ error: "internal_error", message: "sqlite busy" }, 500);
      }
      return jsonResponse({ error: "unexpected" }, 500);
    }) as unknown as typeof fetch;

    const errCtx = await loadScoutBrokerContextResult("http://127.0.0.1:49994", { scope: "identity" });
    expect(errCtx.ok).toBe(false);
    if (!errCtx.ok) {
      expect(errCtx.reason).toBe("snapshot_read_failed");
      expect(errCtx.detail).toContain("sqlite busy");
    }
    expect(seen500.some((p) => p.includes("/v1/snapshot"))).toBe(false);
  });

  test("waitForScoutFlight returns already-terminal flight in 1 point GET (0 SSE opened)", async () => {
    isolateOpenScoutEnv();
    const live = startLiveSpineServer({ nodeId: "node_term", mountMode: "primary" });
    live.kernel.writer.commitBatch([
      {
        op: "flight.put",
        idem: "term:done",
        record: {
          id: "flt-done",
          invocationId: "inv-done",
          requesterId: "operator",
          targetActorId: "agent-alpha",
          targetAgentId: "agent-alpha",
          state: "completed",
          output: "already finished",
          completedAt: 1_710_000_000_500,
        },
      },
      {
        op: "flight.put",
        idem: "term:fail",
        record: {
          id: "flt-fail",
          invocationId: "inv-fail",
          requesterId: "operator",
          targetActorId: "agent-alpha",
          targetAgentId: "agent-alpha",
          state: "failed",
          error: "boom",
        },
      },
    ]);
    process.env.OPENSCOUT_SPINE_MODE = "primary";

    // Exact-flight wait returns already-terminal flight in 1 point GET (0 list, 0 SSE, 0 /v1/snapshot).
    live.seenPaths.length = 0;
    const exactCompleted = await waitForScoutFlight(live.baseUrl, "flt-done", {
      exactFlight: true,
      timeoutSeconds: 2,
    });
    expect(exactCompleted.state).toBe("completed");
    expect(exactCompleted.output).toBe("already finished");
    expect(live.seenPaths).toEqual(["GET /v1/flight/flt-done"]);
    expect(live.seenPaths.some((p) => p.includes("/changes/stream") || p.includes("/snapshot"))).toBe(false);

    // Non-exact wait reconciles against newer invocation peers via 1 list (still 0 SSE, 0 /v1/snapshot).
    live.seenPaths.length = 0;
    const completed = await waitForScoutFlight(live.baseUrl, "flt-done", { timeoutSeconds: 2 });
    expect(completed.state).toBe("completed");
    expect(completed.output).toBe("already finished");
    expect(live.seenPaths.filter((p) => p === "GET /v1/flight/flt-done").length).toBe(1);
    expect(live.seenPaths.filter((p) => p.startsWith("GET /v1/flight?")).length).toBe(1);
    expect(live.seenPaths.some((p) => p.includes("/changes/stream") || p.includes("/snapshot"))).toBe(false);

    live.seenPaths.length = 0;
    let failureErr: unknown;
    try {
      await waitForScoutFlight(live.baseUrl, "flt-fail", { exactFlight: true, timeoutSeconds: 2 });
    } catch (err) {
      failureErr = err;
    }
    expect(failureErr).toBeInstanceOf(ScoutFlightWaitError);
    expect((failureErr as ScoutFlightWaitError).kind).toBe("terminal_failure");
    expect(live.seenPaths).toEqual(["GET /v1/flight/flt-fail"]);
  });

  test("waitForScoutFlight catches GET-to-SSE race transition using GET Scout-Seq header", async () => {
    isolateOpenScoutEnv();
    const live = startLiveSpineServer({ nodeId: "node_race", mountMode: "primary" });
    live.kernel.writer.commit({
      op: "flight.put",
      idem: "race:start",
      record: {
        id: "flt-race",
        invocationId: "inv-race",
        requesterId: "operator",
        targetActorId: "agent-alpha",
        targetAgentId: "agent-alpha",
        state: "queued",
      },
    });

    // Wrap fetch so the moment GET /v1/flight/flt-race finishes, we commit the
    // completion BEFORE client.streamChanges opens — proving after=headSeq catches it!
    let committedRace = false;
    const raceFetch: SpineFetchLike = async (input, init) => {
      const response = await globalThis.fetch(input, init);
      if (!committedRace && input.includes("/v1/flight/flt-race")) {
        committedRace = true;
        live.kernel.writer.commit({
          op: "flight.put",
          idem: "race:finish",
          record: {
            id: "flt-race",
            invocationId: "inv-race",
            requesterId: "operator",
            targetActorId: "agent-alpha",
            targetAgentId: "agent-alpha",
            state: "completed",
            output: "race-safe",
          },
        });
      }
      return response;
    };

    const client = createCliSpineClient(live.baseUrl, { mode: "primary", socketPath: null, fetch: raceFetch });
    const result = await waitForSpineFlight(client, "flt-race", { timeoutSeconds: 2 });
    expect(result.state).toBe("completed");
    expect(result.output).toBe("race-safe");
    expect(committedRace).toBe(true);
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
  });

  test("waitForScoutFlight supports waitUntil: 'acknowledged' and invocation handoff", async () => {
    isolateOpenScoutEnv();
    const live = startLiveSpineServer({ nodeId: "node_ack", mountMode: "primary" });
    live.kernel.writer.commit({
      op: "flight.put",
      idem: "ack:init",
      record: {
        id: "flt-ack",
        invocationId: "inv-ack",
        requesterId: "operator",
        targetActorId: "agent-alpha",
        targetAgentId: "agent-alpha",
        state: "queued",
      },
    });
    process.env.OPENSCOUT_SPINE_MODE = "primary";

    const ackPromise = waitForScoutFlight(live.baseUrl, "flt-ack", {
      invocationId: "inv-ack",
      waitUntil: "acknowledged",
      timeoutSeconds: 3,
    });

    const ackTimer = setTimeout(() => {
      live.kernel.writer.commit({
        op: "flight.put",
        idem: "ack:running",
        record: {
          id: "flt-ack",
          invocationId: "inv-ack",
          requesterId: "operator",
          targetActorId: "agent-alpha",
          targetAgentId: "agent-alpha",
          state: "running",
          summary: "Picked up",
        },
      });
    }, 20);

    let acked;
    try {
      acked = await ackPromise;
    } finally {
      clearTimeout(ackTimer);
    }
    expect(acked.state).toBe("running");

    // Invocation handoff when exactFlight is false: flt-h1 -> flt-h2 for inv-handoff
    live.kernel.writer.commit({
      op: "flight.put",
      idem: "ho:1",
      record: {
        id: "flt-h1",
        invocationId: "inv-handoff",
        requesterId: "operator",
        targetActorId: "agent-alpha",
        targetAgentId: "agent-alpha",
        state: "queued",
      },
    });

    const handoffs: Array<{ from: string; to: string }> = [];
    const hoPromise = waitForScoutFlight(live.baseUrl, "flt-h1", {
      invocationId: "inv-handoff",
      timeoutSeconds: 3,
      onHandoff: (e) => handoffs.push({ from: e.fromFlightId, to: e.toFlightId }),
    });

    const hoTimer = setTimeout(() => {
      live.kernel.writer.commitBatch([
        {
          op: "flight.put",
          idem: "ho:2",
          record: {
            id: "flt-h1",
            invocationId: "inv-handoff",
            requesterId: "operator",
            targetActorId: "agent-alpha",
            targetAgentId: "agent-alpha",
            state: "cancelled",
            metadata: { supersededByFlightId: "flt-h2" },
          },
        },
        {
          op: "flight.put",
          idem: "ho:3",
          record: {
            id: "flt-h2",
            invocationId: "inv-handoff",
            requesterId: "operator",
            targetActorId: "agent-beta",
            targetAgentId: "agent-beta",
            state: "completed",
            output: "handed-off-ok",
          },
        },
      ]);
    }, 25);

    let handedOff;
    try {
      handedOff = await hoPromise;
    } finally {
      clearTimeout(hoTimer);
    }
    expect(handedOff.id).toBe("flt-h2");
    expect(handedOff.output).toBe("handed-off-ok");
    expect(handoffs).toEqual([{ from: "flt-h1", to: "flt-h2" }]);
  });

  test("waitForSpineFlight recovers from 409/410 and applies bounded exponential backoff on persistent 410", async () => {
    // Part A: single 409 store epoch mismatch followed by recovery via fresh GET.
    let getCount = 0;
    let streamCount = 0;
    const recoveryBackoffs: SpineResyncBackoffInfo[] = [];

    const recoveryFetch: SpineFetchLike = async (input) => {
      const url = new URL(input);
      if (url.pathname === "/v1/flight/flt-409") {
        getCount += 1;
        if (getCount === 1) {
          return jsonResponse(
            {
              record: {
                id: "flt-409",
                invocationId: "inv-409",
                requesterId: "operator",
                targetActorId: "agent-1",
                state: "running",
              },
            },
            200,
            { "Scout-Seq": "10", "Scout-Store": "store_a:1" },
          );
        }
        return jsonResponse(
          {
            record: {
              id: "flt-409",
              invocationId: "inv-409",
              requesterId: "operator",
              targetActorId: "agent-1",
              state: "completed",
              output: "recovered-after-409",
            },
          },
          200,
          { "Scout-Seq": "2", "Scout-Store": "store_b:2" },
        );
      }
      if (url.pathname === "/v1/flight") {
        return jsonResponse(
          {
            items: [
              {
                id: "flt-409",
                invocationId: "inv-409",
                requesterId: "operator",
                targetActorId: "agent-1",
                state: getCount <= 1 ? "running" : "completed",
                ...(getCount > 1 ? { output: "recovered-after-409" } : {}),
              },
            ],
            hasMore: false,
          },
          200,
          { "Scout-Seq": getCount <= 1 ? "10" : "2", "Scout-Store": getCount <= 1 ? "store_a:1" : "store_b:2" },
        );
      }
      if (url.pathname === "/v1/changes/stream") {
        streamCount += 1;
        return jsonResponse(
          { error: "store_epoch_mismatch", message: "store restarted", actualStore: "store_b:2" },
          409,
          { "Scout-Seq": "2", "Scout-Store": "store_b:2" },
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    };

    const recoveryClient = createSpineClient({ baseUrl: "http://spine.test", fetch: recoveryFetch });
    const recovered = await waitForSpineFlight(recoveryClient, "flt-409", {
      timeoutSeconds: 2,
      onResyncBackoff: (info) => recoveryBackoffs.push(info),
    });
    expect(recovered.output).toBe("recovered-after-409");
    expect(streamCount).toBe(1);
    expect(recoveryBackoffs).toEqual([{ attempt: 1, delayMs: 100, reason: "store_epoch_mismatch" }]);

    // Part B: persistent 410 cursor_expired enforces exponential backoff 100 -> 200 -> 400 -> 1000 (zero tight loop!).
    let persistent410Streams = 0;
    const persistentBackoffs: SpineResyncBackoffInfo[] = [];

    const persistent410Fetch: SpineFetchLike = async (input) => {
      const url = new URL(input);
      if (url.pathname === "/v1/flight/flt-410") {
        return jsonResponse(
          {
            record: {
              id: "flt-410",
              invocationId: "inv-410",
              requesterId: "operator",
              targetActorId: "agent-1",
              state: "running",
            },
          },
          200,
          { "Scout-Seq": "5", "Scout-Store": "store_c:1" },
        );
      }
      if (url.pathname === "/v1/flight") {
        return jsonResponse(
          {
            items: [
              {
                id: "flt-410",
                invocationId: "inv-410",
                requesterId: "operator",
                targetActorId: "agent-1",
                state: "running",
              },
            ],
            hasMore: false,
          },
          200,
          { "Scout-Seq": "5", "Scout-Store": "store_c:1" },
        );
      }
      if (url.pathname === "/v1/changes/stream") {
        persistent410Streams += 1;
        return jsonResponse(
          { error: "cursor_expired", message: "compacted", minSeq: 999 },
          410,
          { "Scout-Seq": "999", "Scout-Store": "store_c:1" },
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    };

    const persistentClient = createSpineClient({ baseUrl: "http://spine.test", fetch: persistent410Fetch });
    const startedAt = Date.now();
    let err410: unknown;
    try {
      await waitForSpineFlight(persistentClient, "flt-410", {
        timeoutSeconds: 0.45,
        onResyncBackoff: (info) => persistentBackoffs.push(info),
      });
    } catch (err) {
      err410 = err;
    }
    const elapsedMs = Date.now() - startedAt;
    expect(err410).toBeInstanceOf(ScoutFlightWaitError);
    expect((err410 as ScoutFlightWaitError).kind).toBe("timeout");
    // 100ms + 200ms = 300ms completed, 3rd backoff (400ms) hits 450ms deadline -> at most 3-4 stream attempts, never a tight loop!
    expect(persistent410Streams).toBeGreaterThanOrEqual(2);
    expect(persistent410Streams).toBeLessThanOrEqual(4);
    expect(persistentBackoffs.slice(0, 3).map((b) => b.delayMs)).toEqual([
      SPINE_RESYNC_BACKOFF_MS[0],
      SPINE_RESYNC_BACKOFF_MS[1],
      SPINE_RESYNC_BACKOFF_MS[2],
    ]);
    expect(persistentBackoffs.every((b) => b.reason === "cursor_expired")).toBe(true);
    expect(elapsedMs).toBeGreaterThanOrEqual(350);
  });

  test("waitForScoutFlight honors shared deadline and AbortSignal across 404 legacy fallback", async () => {
    isolateOpenScoutEnv();
    process.env.OPENSCOUT_SPINE_MODE = "primary";

    // Case 1: 90ms deadline + 160ms legacy delay -> MUST reject with timeout before returning legacy result!
    let legacyInvocations = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/flight/flt-fb-timeout") {
        // Older daemon without Spine route (404 without Scout-Seq/Scout-Store)
        return jsonResponse({ error: "not_found" }, 404);
      }
      if (url.pathname === "/v1/flights/flt-fb-timeout") {
        legacyInvocations += 1;
        await new Promise((resolve) => setTimeout(resolve, 160));
        return jsonResponse({
          flight: {
            id: "flt-fb-timeout",
            invocationId: "inv-fb-timeout",
            requesterId: "operator",
            targetAgentId: "agent-1",
            state: "completed",
            output: "too-late",
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;

    const startTimeout = Date.now();
    let timeoutErr: unknown;
    try {
      await waitForScoutFlight("http://127.0.0.1:49993", "flt-fb-timeout", {
        exactFlight: true,
        timeoutSeconds: 0.09,
      });
    } catch (err) {
      timeoutErr = err;
    }
    const elapsedTimeout = Date.now() - startTimeout;
    expect(timeoutErr).toBeInstanceOf(ScoutFlightWaitError);
    expect((timeoutErr as ScoutFlightWaitError).kind).toBe("timeout");
    expect(legacyInvocations).toBe(1);
    expect(elapsedTimeout).toBeLessThan(155);

    // Case 2: 25ms AbortSignal abort during 160ms legacy delay -> MUST reject immediately!
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("caller-cancelled")), 25);
    const startAbort = Date.now();
    let abortErr: unknown;
    try {
      await waitForScoutFlight("http://127.0.0.1:49993", "flt-fb-timeout", {
        exactFlight: true,
        timeoutSeconds: 2,
        signal: controller.signal,
      });
    } catch (err) {
      abortErr = err;
    }
    const elapsedAbort = Date.now() - startAbort;
    expect(abortErr).toBeInstanceOf(Error);
    expect((abortErr as Error).message).toContain("caller-cancelled");
    expect(elapsedAbort).toBeLessThan(120);

    // Case 3: Legacy fallback responds cleanly within deadline -> returns flight.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/flight/flt-fb-ok") {
        return jsonResponse({ error: "not_found" }, 404);
      }
      if (url.pathname === "/v1/flights/flt-fb-ok") {
        return jsonResponse({
          flight: {
            id: "flt-fb-ok",
            invocationId: "inv-fb-ok",
            requesterId: "operator",
            targetAgentId: "agent-1",
            state: "completed",
            output: "legacy-ok",
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;

    const okFallback = await waitForScoutFlight("http://127.0.0.1:49993", "flt-fb-ok", {
      exactFlight: true,
      timeoutSeconds: 2,
    });
    expect(okFallback.output).toBe("legacy-ok");
  });

  test("waitForSpineFlight validates flight.id and invocationId and propagates non-404 HTTP 500 without fallback", async () => {
    let fallbackCalled = 0;

    // 1. Mismatched flight.id
    const badIdClient = createSpineClient({
      baseUrl: "http://spine.test",
      fetch: async () =>
        jsonResponse(
          {
            record: {
              id: "flt-wrong",
              invocationId: "inv-1",
              requesterId: "operator",
              targetActorId: "agent-1",
              state: "completed",
            },
          },
          200,
          { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
        ),
    });
    await expect(
      waitForSpineFlight(badIdClient, "flt-expected", {
        legacyFallback: async () => {
          fallbackCalled += 1;
          throw new Error("should not fallback");
        },
      }),
    ).rejects.toThrow(/mismatched flight id/i);
    expect(fallbackCalled).toBe(0);

    // 2. Mismatched invocationId
    const badInvClient = createSpineClient({
      baseUrl: "http://spine.test",
      fetch: async () =>
        jsonResponse(
          {
            record: {
              id: "flt-expected",
              invocationId: "inv-other",
              requesterId: "operator",
              targetActorId: "agent-1",
              state: "completed",
            },
          },
          200,
          { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
        ),
    });
    await expect(
      waitForSpineFlight(badInvClient, "flt-expected", {
        invocationId: "inv-expected",
        legacyFallback: async () => {
          fallbackCalled += 1;
          throw new Error("should not fallback");
        },
      }),
    ).rejects.toThrow(/invocationId.*does not match/i);
    expect(fallbackCalled).toBe(0);

    // 3. HTTP 500 on point GET propagates cleanly (no silent fallback)
    const err500GetClient = createSpineClient({
      baseUrl: "http://spine.test",
      fetch: async () =>
        jsonResponse(
          { error: "internal_error", message: "db locked" },
          500,
          { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
        ),
    });
    let err500Get: unknown;
    try {
      await waitForSpineFlight(err500GetClient, "flt-500", {
        legacyFallback: async () => {
          fallbackCalled += 1;
          throw new Error("should not fallback on 500");
        },
      });
    } catch (err) {
      err500Get = err;
    }
    expect(err500Get).toBeInstanceOf(SpineTransportError);
    expect((err500Get as SpineTransportError).status).toBe(500);
    expect(fallbackCalled).toBe(0);

    // 4. HTTP 500 on SSE stream propagates cleanly (no silent fallback or retry loop)
    const err500StreamClient = createSpineClient({
      baseUrl: "http://spine.test",
      fetch: async (input) => {
        const url = new URL(input);
        if (url.pathname === "/v1/flight/flt-500-sse") {
          return jsonResponse(
            {
              record: {
                id: "flt-500-sse",
                invocationId: "inv-500-sse",
                requesterId: "operator",
                targetActorId: "agent-1",
                state: "running",
              },
            },
            200,
            { "Scout-Seq": "3", "Scout-Store": "store_1:1" },
          );
        }
        if (url.pathname === "/v1/flight") {
          return jsonResponse(
            {
              items: [
                {
                  id: "flt-500-sse",
                  invocationId: "inv-500-sse",
                  requesterId: "operator",
                  targetActorId: "agent-1",
                  state: "running",
                },
              ],
              hasMore: false,
            },
            200,
            { "Scout-Seq": "3", "Scout-Store": "store_1:1" },
          );
        }
        return jsonResponse({ error: "internal_error", message: "stream exploded" }, 500);
      },
    });
    let err500Stream: unknown;
    try {
      await waitForSpineFlight(err500StreamClient, "flt-500-sse", {
        timeoutSeconds: 2,
        legacyFallback: async () => {
          fallbackCalled += 1;
          throw new Error("should not fallback on 500");
        },
      });
    } catch (err) {
      err500Stream = err;
    }
    expect(err500Stream).toBeInstanceOf(SpineTransportError);
    expect((err500Stream as SpineTransportError).status).toBe(500);
    expect(fallbackCalled).toBe(0);

    // 5. Spine record-not-found 404 (with Scout-Seq/Scout-Store) is NOT treated as route-not-mounted.
    const spineRecordNotFound = new SpineTransportError("flight/flt-gone not found.", {
      status: 404,
      code: "not_found",
      meta: { seq: 12, store: "store_1:1" },
    });
    expect(isSpineRouteNotFoundError(spineRecordNotFound)).toBe(false);
    const legacyRouteNotFound = new SpineTransportError("Not found", {
      status: 404,
      meta: { seq: null, store: null },
    });
    expect(isSpineRouteNotFoundError(legacyRouteNotFound)).toBe(true);
  });

  test("loadSpineScopedContext rejects malformed hasMore=true with missing, empty, or repeating cursors", async () => {
    const headResponse = () =>
      jsonResponse(
        { nodeId: "node-1", storeId: "store_1", storeEpoch: 1, seq: 1, minSeq: 0, schemaVersion: 1 },
        200,
        { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
      );

    // 1. Missing cursor when hasMore=true
    const missingCursorClient = createSpineClient({
      baseUrl: "http://spine.test",
      fetch: async (input) => {
        const url = new URL(input);
        if (url.pathname === "/v1/head") return headResponse();
        if (url.pathname === "/v1/actor") {
          return jsonResponse(
            { items: [{ id: "a1", kind: "agent", displayName: "A1" }], hasMore: true, nextCursor: null },
            200,
            { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
          );
        }
        return jsonResponse({ items: [], hasMore: false }, 200, { "Scout-Seq": "1", "Scout-Store": "store_1:1" });
      },
    });
    await expect(loadSpineScopedContext(missingCursorClient, "identity")).rejects.toThrow(
      /missing or empty cursor/i,
    );

    // 2. Empty whitespace cursor when hasMore=true
    const emptyCursorClient = createSpineClient({
      baseUrl: "http://spine.test",
      fetch: async (input) => {
        const url = new URL(input);
        if (url.pathname === "/v1/head") return headResponse();
        if (url.pathname === "/v1/actor") {
          return jsonResponse(
            { items: [{ id: "a1", kind: "agent", displayName: "A1" }], hasMore: true, nextCursor: "   " },
            200,
            { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
          );
        }
        return jsonResponse({ items: [], hasMore: false }, 200, { "Scout-Seq": "1", "Scout-Store": "store_1:1" });
      },
    });
    await expect(loadSpineScopedContext(emptyCursorClient, "identity")).rejects.toThrow(
      /missing or empty cursor/i,
    );

    // 3. Repeating cursor loop (cur-1 -> cur-2 -> cur-1)
    let actorPage = 0;
    const repeatingCursorClient = createSpineClient({
      baseUrl: "http://spine.test",
      fetch: async (input) => {
        const url = new URL(input);
        if (url.pathname === "/v1/head") return headResponse();
        if (url.pathname === "/v1/actor") {
          actorPage += 1;
          const nextCursor = actorPage === 1 ? "cur-1" : actorPage === 2 ? "cur-2" : "cur-1";
          return jsonResponse(
            { items: [{ id: `a${actorPage}`, kind: "agent", displayName: `A${actorPage}` }], hasMore: true, nextCursor },
            200,
            { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
          );
        }
        return jsonResponse({ items: [], hasMore: false }, 200, { "Scout-Seq": "1", "Scout-Store": "store_1:1" });
      },
    });
    await expect(loadSpineScopedContext(repeatingCursorClient, "identity")).rejects.toThrow(
      /repeating cursor/i,
    );
    expect(actorPage).toBe(3);

    // 4. Valid multi-page pagination collects all pages cleanly
    let validPages = 0;
    const validPagedClient = createSpineClient({
      baseUrl: "http://spine.test",
      fetch: async (input) => {
        const url = new URL(input);
        if (url.pathname === "/v1/head") return headResponse();
        if (url.pathname === "/v1/actor") {
          validPages += 1;
          if (validPages === 1) {
            return jsonResponse(
              { items: [{ id: "a1", kind: "agent", displayName: "A1" }], hasMore: true, nextCursor: "cur-1" },
              200,
              { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
            );
          }
          if (validPages === 2) {
            return jsonResponse(
              { items: [{ id: "a2", kind: "agent", displayName: "A2" }], hasMore: true, nextCursor: "cur-2" },
              200,
              { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
            );
          }
          return jsonResponse(
            { items: [{ id: "a3", kind: "agent", displayName: "A3" }], hasMore: false },
            200,
            { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
          );
        }
        return jsonResponse({ items: [], hasMore: false }, 200, { "Scout-Seq": "1", "Scout-Store": "store_1:1" });
      },
    });
    const pagedCtx = await loadSpineScopedContext(validPagedClient, "identity");
    expect(validPages).toBe(3);
    expect(Object.keys(pagedCtx.snapshot.agents).sort()).toEqual(["a1", "a2", "a3"]);
  });

  test("ask preflight error diagnostic reports Spine endpoint in shadow/primary mode and /v1/snapshot in off mode", () => {
    isolateOpenScoutEnv();
    const baseInput = {
      target: { target: { kind: "agent_label" as const, label: "alpha" }, display: "alpha" },
      result: {
        usedBroker: false,
        preflightFailure: { reason: "snapshot_read_failed" as const, detail: "HTTP 500" },
      },
      currentDirectory: "/tmp",
    };

    process.env.OPENSCOUT_SPINE_MODE = "off";
    expect(buildScoutAskReceipt(baseInput).error?.message).toContain("/v1/snapshot");

    process.env.OPENSCOUT_SPINE_MODE = "shadow";
    expect(buildScoutAskReceipt(baseInput).error?.message).toContain("/spine/v1");

    process.env.OPENSCOUT_SPINE_MODE = "primary";
    expect(buildScoutAskReceipt(baseInput).error?.message).toContain("/v1 read failed");
  });

  test("B1 regression: explicit remote or custom-port OPENSCOUT_BROKER_URL never redirects Spine, 404 fallback, or /health onto OPENSCOUT_BROKER_SOCKET_PATH", async () => {
    isolateOpenScoutEnv();
    const livePrimary = startLiveSpineServer({ nodeId: "node_b1_primary", mountMode: "primary" });
    const liveShadow = startLiveSpineServer({ nodeId: "node_b1_shadow", mountMode: "shadow" });
    seedFixtureTopology(livePrimary.kernel, "node_b1_primary");
    seedFixtureTopology(liveShadow.kernel, "node_b1_shadow");

    // A separate legacy-only HTTP server on an ephemeral port (no Spine routes -> 404 fallback)
    const legacySeenPaths: string[] = [];
    const legacyHttpOnly = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        legacySeenPaths.push(`${req.method} ${url.pathname}${url.search}`);
        if (url.pathname === "/health") {
          return jsonResponse({ ok: true, nodeId: "node-legacy-http", meshId: "mesh-1" });
        }
        if (url.pathname === "/v1/node") {
          return jsonResponse({ id: "node-legacy-http", meshId: "mesh-1", name: "legacy-http", advertiseScope: "local", registeredAt: 1 });
        }
        if (url.pathname === "/v1/snapshot") {
          return jsonResponse({
            nodes: { "node-legacy-http": { id: "node-legacy-http", meshId: "mesh-1", name: "legacy-http", advertiseScope: "local", registeredAt: 1 } },
            actors: {}, agents: {}, endpoints: {}, conversations: {}, bindings: {}, messages: {},
            readCursors: {}, invocations: {}, flights: {}, collaborationRecords: {},
          });
        }
        if (url.pathname === "/v1/flights/flt-legacy-b1") {
          return jsonResponse({
            flight: {
              id: "flt-legacy-b1",
              invocationId: "inv-legacy-b1",
              requesterId: "operator",
              targetAgentId: "agent-1",
              state: "completed",
              output: "http-only-ok",
            },
          });
        }
        return jsonResponse({ error: "not_found" }, 404);
      },
    });
    const legacyBaseUrl = `http://127.0.0.1:${legacyHttpOnly.port}`;

    try {
      // 1. Remote HTTPS OPENSCOUT_BROKER_URL + live local OPENSCOUT_BROKER_SOCKET_PATH -> MUST stay on HTTP across Spine, 404 fallback, and /health
      for (const mode of ["primary", "shadow"] as const) {
        process.env.OPENSCOUT_SPINE_MODE = mode;
        process.env.OPENSCOUT_BROKER_SOCKET_PATH = livePrimary.socketPath;
        process.env.OPENSCOUT_BROKER_URL = "https://remote.example.test";
        delete process.env.OPENSCOUT_BROKER_PORT;

        livePrimary.seenTransports.length = 0;
        const remoteClient = createCliSpineClient("https://remote.example.test", { mode });
        expect(remoteClient.transport.socketPath).toBeUndefined();
        expect(remoteClient.transport.baseUrl).toBe(
          mode === "shadow" ? "https://remote.example.test/spine" : "https://remote.example.test",
        );

        const remoteSeen: string[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(input, init);
          const url = new URL(req.url);
          expect((init as { unix?: string } | undefined)?.unix).toBeUndefined();
          remoteSeen.push(`${req.method} ${url.origin}${url.pathname}${url.search}`);
          if (url.pathname === "/health") return jsonResponse({ ok: true, nodeId: "remote-node", meshId: "mesh-r" });
          if (url.pathname === "/v1/node") return jsonResponse({ id: "remote-node", meshId: "mesh-r", name: "remote", advertiseScope: "mesh", registeredAt: 1 });
          if (url.pathname === "/v1/snapshot") {
            return jsonResponse({
              nodes: { "remote-node": { id: "remote-node", meshId: "mesh-r", name: "remote", advertiseScope: "mesh", registeredAt: 1 } },
              actors: {}, agents: {}, endpoints: {}, conversations: {}, bindings: {}, messages: {},
              readCursors: {}, invocations: {}, flights: {}, collaborationRecords: {},
            });
          }
          if (url.pathname === "/v1/flights/flt-remote") {
            return jsonResponse({
              flight: { id: "flt-remote", invocationId: "inv-remote", requesterId: "operator", targetAgentId: "agent-1", state: "completed", output: "remote-ok" },
            });
          }
          return jsonResponse({ error: "not_found" }, 404);
        }) as unknown as typeof fetch;

        const remoteHealth = await readScoutBrokerHealth("https://remote.example.test");
        expect(remoteHealth.ok).toBe(true);
        expect(remoteHealth.transport).not.toBe("unix");

        const remoteCtx = await loadScoutBrokerContextResult("https://remote.example.test", { scope: "identity" });
        expect(remoteCtx.ok).toBe(true);

        const remoteFlight = await waitForScoutFlight("https://remote.example.test", "flt-remote", { exactFlight: true, timeoutSeconds: 2 });
        expect(remoteFlight.output).toBe("remote-ok");

        expect(livePrimary.seenTransports).toHaveLength(0);
        expect(remoteSeen.some((u) => u.startsWith("GET https://remote.example.test/health"))).toBe(true);
        globalThis.fetch = originalFetch;
      }

      // 2. Custom ephemeral-port loopback OPENSCOUT_BROKER_URL + live local OPENSCOUT_BROKER_SOCKET_PATH ->
      //    Spine reads, 404 legacy fallback (context + waitForScoutFlight), AND /health ALL stay strictly on HTTP (0 UDS hits)!
      for (const { mode, server } of [
        { mode: "primary" as const, server: livePrimary },
        { mode: "shadow" as const, server: liveShadow },
      ]) {
        process.env.OPENSCOUT_SPINE_MODE = mode;
        process.env.OPENSCOUT_BROKER_SOCKET_PATH = server.socketPath;
        process.env.OPENSCOUT_BROKER_URL = server.baseUrl;
        delete process.env.OPENSCOUT_BROKER_PORT;

        server.seenTransports.length = 0;
        const client = createCliSpineClient(server.baseUrl, { mode });
        expect(client.transport.socketPath).toBeUndefined();

        const res = await loadScoutBrokerContextResult(server.baseUrl, { scope: "identity" });
        expect(res.ok).toBe(true);
        expect(server.seenTransports.length).toBeGreaterThan(0);
        expect(server.seenTransports.every((t) => t === "http")).toBe(true);

        // Now point OPENSCOUT_BROKER_URL at the ephemeral legacy-only HTTP server while keeping live local UDS socket set!
        process.env.OPENSCOUT_BROKER_URL = legacyBaseUrl;
        server.seenTransports.length = 0;
        legacySeenPaths.length = 0;

        const health = await readScoutBrokerHealth(legacyBaseUrl);
        expect(health.ok).toBe(true);
        expect(health.nodeId).toBe("node-legacy-http");
        expect(health.transport).toBe("http");

        const fallbackCtx = await loadScoutBrokerContextResult(legacyBaseUrl, { scope: "identity" });
        expect(fallbackCtx.ok).toBe(true);
        if (fallbackCtx.ok) expect(fallbackCtx.context.node.id).toBe("node-legacy-http");

        const fallbackFlight = await waitForScoutFlight(legacyBaseUrl, "flt-legacy-b1", {
          exactFlight: true,
          invocationId: "inv-legacy-b1",
          timeoutSeconds: 2,
        });
        expect(fallbackFlight.output).toBe("http-only-ok");
        // ZERO traffic hit the local UDS daemon!
        expect(server.seenTransports).toHaveLength(0);
        expect(legacySeenPaths.length).toBeGreaterThan(0);
      }

      // 3. Default local daemon port (matching OPENSCOUT_BROKER_PORT) + OPENSCOUT_BROKER_SOCKET_PATH -> DOES use UDS!
      delete process.env.OPENSCOUT_BROKER_URL;
      process.env.OPENSCOUT_SPINE_MODE = "primary";
      process.env.OPENSCOUT_BROKER_PORT = String(livePrimary.port);
      process.env.OPENSCOUT_BROKER_SOCKET_PATH = livePrimary.socketPath;
      livePrimary.seenTransports.length = 0;
      const localUdsRes = await loadScoutBrokerContextResult(livePrimary.baseUrl, { scope: "identity" });
      expect(localUdsRes.ok).toBe(true);
      expect(livePrimary.seenTransports.length).toBeGreaterThan(0);
      expect(livePrimary.seenTransports.every((t) => t === "uds")).toBe(true);
    } finally {
      legacyHttpOnly.stop(true);
    }
  });

  test("B2 regression: exactFlight + invocationId validates BEFORE onUpdate and BEFORE exposing error.flight on 404 legacy fallback", async () => {
    isolateOpenScoutEnv();
    process.env.OPENSCOUT_SPINE_MODE = "primary";

    // Case 1: wrong-invocation completed flight emits 0 onUpdate calls and rejects with invocation mismatch
    const completedUpdates: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/flight/flt-x") {
        return jsonResponse({ error: "not_found" }, 404);
      }
      if (url.pathname === "/v1/flights/flt-x") {
        return jsonResponse({
          flight: {
            id: "flt-x",
            invocationId: "other",
            requesterId: "operator",
            targetAgentId: "agent-1",
            state: "completed",
            summary: "unrelated summary",
            output: "wrong-invocation",
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;

    await expect(
      waitForScoutFlight("http://127.0.0.1:49995", "flt-x", {
        exactFlight: true,
        invocationId: "inv-x",
        timeoutSeconds: 2,
        onUpdate: (flight) => completedUpdates.push(`${flight.id}:${flight.invocationId}`),
      }),
    ).rejects.toThrow(/invocationId.*does not match/i);
    expect(completedUpdates).toHaveLength(0);

    // Case 2: wrong-invocation FAILED flight emits 0 onUpdate calls AND throws invocation mismatch
    // (NOT "OTHER FAILURE" and NOT exposing unrelated error.flight.invocationId === "other")!
    const failedUpdates: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/flight/flt-x-fail") {
        return jsonResponse({ error: "not_found" }, 404);
      }
      if (url.pathname === "/v1/flights/flt-x-fail") {
        return jsonResponse({
          flight: {
            id: "flt-x-fail",
            invocationId: "other",
            requesterId: "operator",
            targetAgentId: "agent-1",
            state: "failed",
            error: "OTHER FAILURE",
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;

    let failMismatchErr: unknown;
    try {
      await waitForScoutFlight("http://127.0.0.1:49995", "flt-x-fail", {
        exactFlight: true,
        invocationId: "inv-x",
        timeoutSeconds: 2,
        onUpdate: (flight) => failedUpdates.push(`${flight.id}:${flight.invocationId}`),
      });
    } catch (err) {
      failMismatchErr = err;
    }
    expect(failedUpdates).toHaveLength(0);
    expect(failMismatchErr).toBeInstanceOf(SpineTransportError);
    expect((failMismatchErr as Error).message).toMatch(/invocationId.*does not match/i);
    expect((failMismatchErr as Error).message).not.toContain("OTHER FAILURE");
    expect((failMismatchErr as { flight?: unknown }).flight).toBeUndefined();

    // Case 3: non-exact handoff over 404 legacy fallback with matching invocationId -> succeeds and emits onUpdate/onHandoff!
    const handoffUpdates: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/flight/flt-h1") {
        return jsonResponse({ error: "not_found" }, 404);
      }
      if (url.pathname === "/v1/invocations/inv-h/stream") {
        return jsonResponse({ error: "not_found" }, 404);
      }
      if (url.pathname === "/v1/invocations/inv-h") {
        return jsonResponse({
          invocationId: "inv-h",
          flight: {
            id: "flt-h2",
            invocationId: "inv-h",
            requesterId: "operator",
            targetAgentId: "agent-2",
            state: "completed",
            output: "legacy-handoff-ok",
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;

    const handedOff = await waitForScoutFlight("http://127.0.0.1:49995", "flt-h1", {
      invocationId: "inv-h",
      timeoutSeconds: 2,
      onUpdate: (flight) => handoffUpdates.push(flight.id),
    });
    expect(handedOff.id).toBe("flt-h2");
    expect(handedOff.invocationId).toBe("inv-h");
    expect(handedOff.output).toBe("legacy-handoff-ok");
    expect(handoffUpdates).toEqual(["flt-h2"]);
  });

  test("B3 regression: full independent parity across identity, agents, conversations, and default scopes via SpineShadowMirror vs applyEntriesToLegacyState", async () => {
    isolateOpenScoutEnv();
    const nodeId = "node_b3_parity";
    const live = startLiveSpineServer({ nodeId, mountMode: "primary" });
    const mirror = live.kernel.createShadowMirror({ idemPrefix: "b3-parity" });
    const legacy = createEmptyLegacyReplayState();

    const baseTs = 1_710_000_000_000;
    const hugeBody = "L".repeat(67_584); // > 64 KiB -> spills to Spine refOnly blob!

    const entries: BrokerJournalEntry[] = [
      {
        kind: "node.upsert",
        node: {
          id: nodeId,
          meshId: "mesh-parity",
          name: "local-box",
          hostName: "local-box.example.test",
          advertiseScope: "local",
          brokerUrl: "http://127.0.0.1:43110",
          registeredAt: baseTs,
        },
      },
      {
        kind: "node.upsert",
        node: {
          id: "node_peer_parity",
          meshId: "mesh-parity",
          name: "peer-box",
          hostName: "peer-box.example.test",
          advertiseScope: "mesh",
          brokerUrl: "https://198.51.100.33:43110",
          registeredAt: baseTs,
        },
      },
      {
        kind: "actor.upsert",
        actor: {
          id: "operator",
          kind: "person",
          displayName: "Operator",
          handle: "operator",
        },
      },
      {
        kind: "agent.upsert",
        agent: {
          id: "agent-alpha",
          kind: "agent",
          displayName: "Agent Alpha",
          handle: "alpha",
          definitionId: "alpha",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "on_demand",
          homeNodeId: nodeId,
          authorityNodeId: nodeId,
          advertiseScope: "local",
        },
      },
      {
        kind: "agent.upsert",
        agent: {
          id: "agent-remote",
          kind: "agent",
          displayName: "Remote Agent",
          definitionId: "remote",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "on_demand",
          homeNodeId: "node_peer_parity",
          authorityNodeId: "node_peer_parity",
          advertiseScope: "mesh",
        },
      },
      {
        kind: "agent.upsert",
        agent: {
          id: "agent-retired",
          kind: "agent",
          displayName: "Retired Agent",
          definitionId: "retired",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "manual",
          homeNodeId: nodeId,
          authorityNodeId: nodeId,
          advertiseScope: "local",
          metadata: { retiredFromFleet: true },
        },
      },
      {
        kind: "agent.upsert",
        agent: {
          id: "agent-stale",
          kind: "agent",
          displayName: "Stale Agent",
          definitionId: "stale",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "manual",
          homeNodeId: nodeId,
          authorityNodeId: nodeId,
          advertiseScope: "local",
          metadata: { staleLocalRegistration: true },
        },
      },
      {
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep-alpha-1",
          agentId: "agent-alpha",
          nodeId,
          harness: "claude",
          transport: "local_socket",
          state: "idle",
        },
      },
      {
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep-stale-1",
          agentId: "agent-stale",
          nodeId,
          harness: "claude",
          transport: "local_socket",
          state: "offline",
          metadata: { staleLocalRegistration: true },
        },
      },
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv-parity",
          kind: "direct",
          title: "Operator <> Alpha",
          visibility: "private",
          shareMode: "local",
          authorityNodeId: nodeId,
          participantIds: ["operator", "agent-alpha"],
        },
      },
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv-quiet",
          kind: "channel",
          title: "Quiet Channel",
          visibility: "workspace",
          shareMode: "local",
          authorityNodeId: nodeId,
          participantIds: ["operator", "agent-alpha"],
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg-small",
          conversationId: "conv-parity",
          actorId: "operator",
          originNodeId: nodeId,
          class: "agent",
          body: "hello parity",
          visibility: "private",
          policy: "durable",
          createdAt: baseTs + 10,
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg-huge",
          conversationId: "conv-parity",
          actorId: "agent-alpha",
          originNodeId: nodeId,
          class: "agent",
          body: hugeBody,
          visibility: "private",
          policy: "durable",
          createdAt: baseTs + 20,
        },
      },
      {
        kind: "conversation.read_cursor.upsert",
        cursor: {
          conversationId: "conv-parity",
          actorId: "operator",
          lastReadMessageId: "msg-huge",
          lastReadSeq: 2,
          lastReadAt: baseTs + 25,
          updatedAt: baseTs + 25,
        },
      },
    ];

    // Add 202 invocations across TWO conversations:
    // - conv-parity gets 201 invocations (inv_1 + inv_3..inv_202)
    // - conv-quiet gets 1 older invocation (inv_2) with a completed flight
    // - inv_1 holds an active running flight (flt_active_1)
    for (let i = 1; i <= 202; i += 1) {
      entries.push({
        kind: "invocation.record",
        invocation: {
          id: `inv_${i}`,
          origin: { source: "verified" },
          requesterId: "operator",
          requesterNodeId: nodeId,
          targetAgentId: "agent-alpha",
          conversationId: i === 2 ? "conv-quiet" : "conv-parity",
          action: "consult",
          task: `Task ${i}`,
          ensureAwake: true,
          stream: true,
          createdAt: baseTs + 100 + i,
        },
      });
    }
    entries.push(
      {
        kind: "flight.record",
        flight: {
          id: "flt_active_1",
          invocationId: "inv_1",
          requesterId: "operator",
          targetAgentId: "agent-alpha",
          state: "running",
          summary: "still running",
          startedAt: baseTs + 101,
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt_quiet_2",
          invocationId: "inv_2",
          requesterId: "operator",
          targetAgentId: "agent-alpha",
          state: "completed",
          output: "quiet done",
          startedAt: baseTs + 102,
          completedAt: baseTs + 103,
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt_done_202",
          invocationId: "inv_202",
          requesterId: "operator",
          targetAgentId: "agent-alpha",
          state: "completed",
          output: "newest done",
          startedAt: baseTs + 302,
          completedAt: baseTs + 303,
        },
      },
    );

    // Materialize independently in BOTH Spine (via SpineShadowMirror) AND legacy (via applyEntriesToLegacyState)
    mirror.mirrorEntries(entries);
    applyEntriesToLegacyState(legacy, entries);
    // Normalize legacy readCursors key to FileBackedBrokerJournal's `${conversationId}\u0000${actorId}` format for exact comparison.
    const legacyJournalReadCursors = Object.fromEntries(
      Object.values(legacy.snapshot.readCursors).map((cursor) => [
        `${cursor.conversationId}\u0000${cursor.actorId}`,
        cursor,
      ]),
    );
    legacy.snapshot.readCursors = legacyJournalReadCursors;

    const client = createCliSpineClient(live.baseUrl, { mode: "primary", socketPath: null });
    live.seenPaths.length = 0;

    // 1. identity scope parity
    const spineIdentity = await loadSpineScopedContext(client, "identity", { baseUrl: live.baseUrl });
    const expectedIdentity = queryRuntimeIdentitySnapshot(legacy.snapshot);
    expect(spineIdentity.snapshot).toEqual(expectedIdentity);

    // 2. agents scope parity (and skips /v1/node!)
    live.seenPaths.length = 0;
    const spineAgents = await loadSpineScopedContext(client, "agents", { baseUrl: live.baseUrl });
    expect(Object.keys(spineAgents.snapshot.agents)).toEqual(["agent-alpha"]);
    expect(spineAgents.snapshot.agents["agent-alpha"]).toEqual(legacy.snapshot.agents["agent-alpha"]);
    expect(Object.keys(spineAgents.snapshot.nodes)).toEqual([]);
    expect(Object.keys(spineAgents.snapshot.actors)).toEqual([]);
    expect(Object.keys(spineAgents.snapshot.endpoints)).toEqual([]);
    expect(live.seenPaths.some((p) => p.includes("/v1/node"))).toBe(false);

    // 3. conversations scope parity: 14/14 invocations (12 newest in conv-parity + inv_1 active + inv_2 in quiet conv-quiet)
    const spineConversations = await loadSpineScopedContext(client, "conversations", { baseUrl: live.baseUrl });
    const expectedConversations = queryRuntimeRegistrySnapshot(legacy.snapshot, { scope: "conversations" });
    expect(Object.keys(spineConversations.snapshot.invocations)).toHaveLength(14);
    expect(spineConversations.snapshot.invocations["inv_1"]?.id).toBe("inv_1");
    expect(spineConversations.snapshot.invocations["inv_2"]?.id).toBe("inv_2");
    expect(spineConversations.snapshot.flights["flt_active_1"]?.state).toBe("running");
    expect(spineConversations.snapshot.flights["flt_quiet_2"]?.output).toBe("quiet done");
    expect(spineConversations.snapshot.readCursors["conv-parity\u0000operator"]?.lastReadMessageId).toBe("msg-huge");
    expect(spineConversations.snapshot.messages["msg-huge"]?.body).toBe(hugeBody);
    expect(spineConversations.snapshot.messages["msg-huge"]?.body.length).toBe(67_584);
    expect(spineConversations.snapshot).toEqual(expectedConversations);

    // 4. default scope parity: 202/202 invocations, full JSON equality with legacy oracle, and stripped Spine-only keys!
    const spineDefault = await loadSpineScopedContext(client, undefined, { baseUrl: live.baseUrl });
    expect(Object.keys(spineDefault.snapshot.invocations)).toHaveLength(202);
    expect(spineDefault.snapshot).toEqual(legacy.snapshot);
    // Ensure Spine-only internal keys were stripped cleanly
    expect("actorId" in (spineDefault.snapshot.endpoints["ep-alpha-1"] as unknown as Record<string, unknown>)).toBe(false);
    expect("leaseUntil" in (spineDefault.snapshot.endpoints["ep-alpha-1"] as unknown as Record<string, unknown>)).toBe(false);
    expect("lastSeq" in (spineDefault.snapshot.conversations["conv-parity"] as unknown as Record<string, unknown>)).toBe(false);
    expect("bodyRef" in (spineDefault.snapshot.messages["msg-huge"] as unknown as Record<string, unknown>)).toBe(false);
    expect("targetActorId" in (spineDefault.snapshot.flights["flt_active_1"] as unknown as Record<string, unknown>)).toBe(false);
    expect("generation" in (spineDefault.snapshot.flights["flt_active_1"] as unknown as Record<string, unknown>)).toBe(false);
    expect("targetActorId" in (spineDefault.snapshot.invocations["inv_1"] as unknown as Record<string, unknown>)).toBe(false);
    expect("readSeq" in (spineDefault.snapshot.readCursors["conv-parity\u0000operator"] as unknown as Record<string, unknown>)).toBe(false);

    // Zero /v1/snapshot calls across every single scope!
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
  });

  test("Round 3 regression: fail closed with snapshot_read_failed on 404 during refOnly message hydration or active-flight invocation backfill", async () => {
    isolateOpenScoutEnv();
    process.env.OPENSCOUT_SPINE_MODE = "primary";

    // Case 1: Provenance-bearing 404 on GET /v1/message/msg-huge?hydrate=1 must fail closed (NOT ok with empty body!)
    const nodeId1 = "node_fail_hydrate";
    const liveHydrate = startLiveSpineServer({
      nodeId: nodeId1,
      mountMode: "primary",
      extraHandler: (_req, url) => {
        if (url.pathname === "/v1/message/msg-huge" && url.searchParams.get("hydrate") === "1") {
          return jsonResponse(
            { error: "not_found", message: "message/msg-huge not found." },
            404,
            { "Scout-Seq": "9", "Scout-Store": "store_hydrate:1" },
          );
        }
        return null;
      },
    });
    seedFixtureTopology(liveHydrate.kernel, nodeId1);
    liveHydrate.kernel.writer.commit({
      op: "message.post",
      idem: "fail-hydrate:msg",
      record: {
        id: "msg-huge",
        conversationId: "conv-1",
        actorId: "agent-alpha",
        originNodeId: nodeId1,
        class: "agent",
        body: "H".repeat(67_584),
        visibility: "private",
        policy: "durable",
        createdAt: 1_710_000_001_000,
      },
    });

    liveHydrate.seenPaths.length = 0;
    const hydrateFail = await loadScoutBrokerContextResult(liveHydrate.baseUrl, { scope: "conversations" });
    expect(hydrateFail.ok).toBe(false);
    if (!hydrateFail.ok) {
      expect(hydrateFail.reason).toBe("snapshot_read_failed");
      expect(hydrateFail.detail).toMatch(/hydrate refOnly message.*msg-huge/i);
    }
    expect(liveHydrate.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);

    // Case 2: Provenance-bearing 404 on GET /v1/invocation/inv_1 during active-flight backfill must fail closed (NOT silently drop running flight!)
    const nodeId2 = "node_fail_backfill";
    const liveBackfill = startLiveSpineServer({
      nodeId: nodeId2,
      mountMode: "primary",
      extraHandler: (_req, url) => {
        if (url.pathname === "/v1/invocation/inv_1") {
          return jsonResponse(
            { error: "not_found", message: "invocation/inv_1 not found." },
            404,
            { "Scout-Seq": "250", "Scout-Store": "store_backfill:1" },
          );
        }
        return null;
      },
    });
    seedFixtureTopology(liveBackfill.kernel, nodeId2);
    // Seed 20 invocations on conv-1 so inv_1 falls outside the newest-12 per-conversation window,
    // forcing active-flight backfill on inv_1.
    for (let i = 1; i <= 20; i += 1) {
      liveBackfill.kernel.writer.commit({
        op: "invocation.create",
        idem: `bf:inv:${i}`,
        record: {
          id: `inv_${i}`,
          requesterId: "operator",
          requesterNodeId: nodeId2,
          targetActorId: "agent-alpha",
          targetAgentId: "agent-alpha",
          conversationId: "conv-1",
          action: "consult",
          task: `Task ${i}`,
          createdAt: 1_710_000_010_000 + i,
        },
      });
    }
    liveBackfill.kernel.writer.commit({
      op: "flight.put",
      idem: "bf:flt:active",
      record: {
        id: "flt_active_missing_inv",
        invocationId: "inv_1",
        requesterId: "operator",
        targetActorId: "agent-alpha",
        targetAgentId: "agent-alpha",
        state: "running",
        startedAt: 1_710_000_010_001,
      },
    });

    liveBackfill.seenPaths.length = 0;
    const backfillFail = await loadScoutBrokerContextResult(liveBackfill.baseUrl, { scope: "conversations" });
    expect(backfillFail.ok).toBe(false);
    if (!backfillFail.ok) {
      expect(backfillFail.reason).toBe("snapshot_read_failed");
      expect(backfillFail.detail).toMatch(/missing invocation.*inv_1.*active flight/i);
    }
    expect(liveBackfill.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
  });

  test("N1 regression: malformed pagination response classifies as snapshot_read_failed (preflight_failed), not broker_unreachable", async () => {
    isolateOpenScoutEnv();
    process.env.OPENSCOUT_SPINE_MODE = "primary";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/head") {
        return jsonResponse(
          { nodeId: "node-1", storeId: "store_1", storeEpoch: 1, seq: 1, minSeq: 0, schemaVersion: 1 },
          200,
          { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
        );
      }
      if (url.pathname === "/v1/actor") {
        return jsonResponse(
          { items: [{ id: "a1", kind: "agent", displayName: "A1" }], hasMore: true, nextCursor: null },
          200,
          { "Scout-Seq": "1", "Scout-Store": "store_1:1" },
        );
      }
      return jsonResponse({ items: [], hasMore: false }, 200, { "Scout-Seq": "1", "Scout-Store": "store_1:1" });
    }) as unknown as typeof fetch;

    const ctxResult = await loadScoutBrokerContextResult("http://127.0.0.1:49996", { scope: "identity" });
    expect(ctxResult.ok).toBe(false);
    if (!ctxResult.ok) {
      expect(ctxResult.reason).toBe("snapshot_read_failed");
      expect(ctxResult.detail).toMatch(/missing or empty cursor/i);

      const receipt = buildScoutAskReceipt({
        target: { target: { kind: "agent_label", label: "alpha" }, display: "alpha" },
        result: { usedBroker: false, preflightFailure: { reason: ctxResult.reason, detail: ctxResult.detail } },
        currentDirectory: "/tmp",
      });
      expect(receipt.error?.code).toBe("preflight_failed");
      expect(receipt.error?.message).toMatch(/missing or empty cursor/i);
    }
  });

  test("R4-B1 regression: per-conversation message reads preserve 204/204 messages across busy and quiet conversations in primary and shadow", async () => {
    isolateOpenScoutEnv();
    const baseTs = 1_710_000_000_000;

    for (const mode of ["primary", "shadow"] as const) {
      const nodeId = `node_r4b1_${mode}`;
      const live = startLiveSpineServer({ nodeId, mountMode: mode });
      const mirror = live.kernel.createShadowMirror({ idemPrefix: `r4b1-${mode}` });
      const legacy = createEmptyLegacyReplayState();

      const entries: BrokerJournalEntry[] = [
        {
          kind: "node.upsert",
          node: {
            id: nodeId,
            meshId: "mesh-r4",
            name: "local-box",
            advertiseScope: "local",
            registeredAt: baseTs,
          },
        },
        {
          kind: "actor.upsert",
          actor: { id: "operator", kind: "person", displayName: "Operator" },
        },
        {
          kind: "conversation.upsert",
          conversation: {
            id: "conv-a",
            kind: "channel",
            title: "Busy Channel A",
            visibility: "workspace",
            shareMode: "local",
            authorityNodeId: nodeId,
            participantIds: ["operator"],
          },
        },
        {
          kind: "conversation.upsert",
          conversation: {
            id: "conv-z",
            kind: "channel",
            title: "Quiet Channel Z",
            visibility: "workspace",
            shareMode: "local",
            authorityNodeId: nodeId,
            participantIds: ["operator"],
          },
        },
        {
          kind: "message.record",
          message: {
            id: "quiet",
            conversationId: "conv-z",
            actorId: "operator",
            originNodeId: nodeId,
            class: "agent",
            body: "quiet message in conv-z",
            visibility: "workspace",
            policy: "durable",
            createdAt: baseTs + 5,
          },
        },
      ];

      // 203 messages in conv-a (busy001..busy202 + latest) + 1 in conv-z ("quiet") = 204 messages total.
      for (let i = 1; i <= 202; i += 1) {
        entries.push({
          kind: "message.record",
          message: {
            id: `busy${String(i).padStart(3, "0")}`,
            conversationId: "conv-a",
            actorId: "operator",
            originNodeId: nodeId,
            class: "agent",
            body: `busy message ${i}`,
            visibility: "workspace",
            policy: "durable",
            createdAt: baseTs + 100 + i,
          },
        });
      }
      entries.push({
        kind: "message.record",
        message: {
          id: "latest",
          conversationId: "conv-a",
          actorId: "operator",
          originNodeId: nodeId,
          class: "agent",
          body: "latest message in conv-a",
          visibility: "workspace",
          policy: "durable",
          createdAt: baseTs + 999,
        },
      });

      mirror.mirrorEntries(entries);
      applyEntriesToLegacyState(legacy, entries);

      process.env.OPENSCOUT_SPINE_MODE = mode;
      live.seenPaths.length = 0;

      const convCtx = await loadScoutBrokerContextResult(live.baseUrl, { scope: "conversations" });
      expect(convCtx.ok).toBe(true);
      if (convCtx.ok) {
        const expectedConv = queryRuntimeRegistrySnapshot(legacy.snapshot, { scope: "conversations" });
        expect(Object.keys(convCtx.context.snapshot.messages)).toHaveLength(204);
        expect(convCtx.context.snapshot.messages.quiet?.body).toBe("quiet message in conv-z");
        expect(convCtx.context.snapshot.messages.busy199?.body).toBe("busy message 199");
        expect(convCtx.context.snapshot.messages.busy200?.body).toBe("busy message 200");
        expect(convCtx.context.snapshot.messages.latest?.body).toBe("latest message in conv-a");
        expect(convCtx.context.snapshot).toEqual(expectedConv);
      }

      const defaultCtx = await loadScoutBrokerContextResult(live.baseUrl);
      expect(defaultCtx.ok).toBe(true);
      if (defaultCtx.ok) {
        expect(Object.keys(defaultCtx.context.snapshot.messages)).toHaveLength(204);
        expect(defaultCtx.context.snapshot).toEqual(legacy.snapshot);
      }

      // Bounded `since` stops paging early and returns only messages >= since
      const client = createCliSpineClient(live.baseUrl, { mode, socketPath: null });
      const sinceCtx = await loadSpineScopedContext(client, "conversations", {
        baseUrl: live.baseUrl,
        since: baseTs + 301,
        pageSize: 5,
      });
      expect(Object.keys(sinceCtx.snapshot.messages).sort()).toEqual(["busy201", "busy202", "latest"]);

      expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    }
  });

  test("R4-B2 regression: mismatched record.id on HTTP 200 message hydration or invocation backfill returns snapshot_read_failed with 0 /v1/snapshot calls", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      const prefix = mode === "shadow" ? "/spine/v1" : "/v1";
      process.env.OPENSCOUT_SPINE_MODE = mode;

      // Case 1: HTTP 200 on /message/msg-huge?hydrate=1 returning wrong record id "quiet" -> MUST reject!
      const nodeId1 = `node_r4b2_msg_${mode}`;
      const liveHydrate = startLiveSpineServer({
        nodeId: nodeId1,
        mountMode: mode,
        extraHandler: (_req, url) => {
          if (url.pathname === `${prefix}/message/msg-huge` && url.searchParams.get("hydrate") === "1") {
            return jsonResponse(
              {
                collection: "message",
                id: "quiet",
                record: {
                  id: "quiet",
                  conversationId: "conv-1",
                  actorId: "operator",
                  originNodeId: nodeId1,
                  class: "agent",
                  body: "wrong message body",
                  visibility: "private",
                  policy: "durable",
                  createdAt: 1_710_000_000_001,
                },
              },
              200,
              { "Scout-Seq": "15", "Scout-Store": "store_r4b2:1" },
            );
          }
          return null;
        },
      });
      seedFixtureTopology(liveHydrate.kernel, nodeId1);
      liveHydrate.kernel.writer.commit({
        op: "message.post",
        idem: `r4b2:msg:${mode}`,
        record: {
          id: "msg-huge",
          conversationId: "conv-1",
          actorId: "agent-alpha",
          originNodeId: nodeId1,
          class: "agent",
          body: "M".repeat(67_584),
          visibility: "private",
          policy: "durable",
          createdAt: 1_710_000_001_000,
        },
      });

      liveHydrate.seenPaths.length = 0;
      const hydrateRes = await loadScoutBrokerContextResult(liveHydrate.baseUrl, { scope: "conversations" });
      expect(hydrateRes.ok).toBe(false);
      if (!hydrateRes.ok) {
        expect(hydrateRes.reason).toBe("snapshot_read_failed");
        expect(hydrateRes.detail).toMatch(/mismatched id.*quiet/i);
      }
      expect(liveHydrate.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);

      // Case 2: HTTP 200 on /invocation/inv_1 backfill returning wrong record id "inv_2" -> MUST reject!
      const nodeId2 = `node_r4b2_inv_${mode}`;
      const liveBackfill = startLiveSpineServer({
        nodeId: nodeId2,
        mountMode: mode,
        extraHandler: (_req, url) => {
          if (url.pathname === `${prefix}/invocation/inv_1`) {
            return jsonResponse(
              {
                collection: "invocation",
                id: "inv_2",
                record: {
                  id: "inv_2",
                  requesterId: "operator",
                  requesterNodeId: nodeId2,
                  targetActorId: "agent-alpha",
                  targetAgentId: "agent-alpha",
                  conversationId: "conv-1",
                  action: "consult",
                  task: "Wrong invocation",
                  createdAt: 1_710_000_010_002,
                },
              },
              200,
              { "Scout-Seq": "50", "Scout-Store": "store_r4b2:1" },
            );
          }
          return null;
        },
      });
      seedFixtureTopology(liveBackfill.kernel, nodeId2);
      for (let i = 1; i <= 16; i += 1) {
        liveBackfill.kernel.writer.commit({
          op: "invocation.create",
          idem: `r4b2:inv:${mode}:${i}`,
          record: {
            id: `inv_${i}`,
            requesterId: "operator",
            requesterNodeId: nodeId2,
            targetActorId: "agent-alpha",
            targetAgentId: "agent-alpha",
            conversationId: "conv-1",
            action: "consult",
            task: `Task ${i}`,
            createdAt: 1_710_000_010_000 + i,
          },
        });
      }
      liveBackfill.kernel.writer.commit({
        op: "flight.put",
        idem: `r4b2:flt:${mode}`,
        record: {
          id: "flt_active_r4b2",
          invocationId: "inv_1",
          requesterId: "operator",
          targetActorId: "agent-alpha",
          targetAgentId: "agent-alpha",
          state: "running",
          startedAt: 1_710_000_010_001,
        },
      });

      liveBackfill.seenPaths.length = 0;
      const backfillRes = await loadScoutBrokerContextResult(liveBackfill.baseUrl, { scope: "conversations" });
      expect(backfillRes.ok).toBe(false);
      if (!backfillRes.ok) {
        expect(backfillRes.reason).toBe("snapshot_read_failed");
        expect(backfillRes.detail).toMatch(/mismatched id.*inv_2/i);
      }
      expect(liveBackfill.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    }
  });

  test("R4-B3 regression: equal-timestamp invocation tie-breaking matches between legacy queryRuntimeRegistrySnapshot and Spine in primary and shadow", async () => {
    isolateOpenScoutEnv();
    const sameTs = 1_710_000_500_000;

    for (const mode of ["primary", "shadow"] as const) {
      const nodeId = `node_r4b3_${mode}`;
      const live = startLiveSpineServer({ nodeId, mountMode: mode });
      const mirror = live.kernel.createShadowMirror({ idemPrefix: `r4b3-${mode}` });
      const legacy = createEmptyLegacyReplayState();

      const entries: BrokerJournalEntry[] = [
        {
          kind: "node.upsert",
          node: {
            id: nodeId,
            meshId: "mesh-r4b3",
            name: "tie-box",
            advertiseScope: "local",
            registeredAt: sameTs,
          },
        },
        {
          kind: "actor.upsert",
          actor: { id: "operator", kind: "person", displayName: "Operator" },
        },
        {
          kind: "agent.upsert",
          agent: {
            id: "agent-alpha",
            kind: "agent",
            displayName: "Agent Alpha",
            definitionId: "alpha",
            agentClass: "general",
            capabilities: ["chat"],
            wakePolicy: "on_demand",
            homeNodeId: nodeId,
            authorityNodeId: nodeId,
            advertiseScope: "local",
          },
        },
        {
          kind: "conversation.upsert",
          conversation: {
            id: "conv-ties",
            kind: "direct",
            title: "Ties",
            visibility: "private",
            shareMode: "local",
            authorityNodeId: nodeId,
            participantIds: ["operator", "agent-alpha"],
          },
        },
      ];

      // Insert 13 invocations inv_300..inv_312 plus non-BMP vs BMP Unicode tie-breakers (inv_😀 vs inv_Ｚ)
      // with IDENTICAL createdAt. In UTF-8 byte order (SQLite BINARY), 0xF0 (😀) > 0xEF (Ｚ) > 0x33 (3),
      // whereas in UTF-16 code units 0xD83D < 0xFF3A. Both legacy and Spine MUST select the exact same 12!
      const tieIds = [
        ...Array.from({ length: 13 }, (_, idx) => `inv_${300 + idx}`),
        "inv_\uFF3A", // Ｚ (UTF-8: EF BC BA, UTF-16: FF3A)
        "inv_\u{1F600}", // 😀 (UTF-8: F0 9F 98 80, UTF-16: D83D DE00)
      ];
      for (const invId of tieIds) {
        entries.push({
          kind: "invocation.record",
          invocation: {
            id: invId,
            origin: { source: "verified" },
            requesterId: "operator",
            requesterNodeId: nodeId,
            targetAgentId: "agent-alpha",
            conversationId: "conv-ties",
            action: "consult",
            task: `Tie task ${invId}`,
            ensureAwake: true,
            stream: true,
            createdAt: sameTs,
          },
        });
      }

      mirror.mirrorEntries(entries);
      applyEntriesToLegacyState(legacy, entries);

      process.env.OPENSCOUT_SPINE_MODE = mode;
      live.seenPaths.length = 0;

      const spineRes = await loadScoutBrokerContextResult(live.baseUrl, { scope: "conversations" });
      expect(spineRes.ok).toBe(true);
      if (spineRes.ok) {
        const expected = queryRuntimeRegistrySnapshot(legacy.snapshot, { scope: "conversations" });
        const expectedIds = Object.keys(expected.invocations).sort();
        const actualIds = Object.keys(spineRes.context.snapshot.invocations).sort();
        expect(actualIds).toEqual(expectedIds);
        expect(actualIds).toHaveLength(12);
        expect(actualIds).toContain("inv_\u{1F600}");
        expect(actualIds).toContain("inv_\uFF3A");
        expect(actualIds).toContain("inv_312");
        expect(actualIds).not.toContain("inv_300");
        expect(spineRes.context.snapshot).toEqual(expected);
      }
      expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    }
  });

  test("R5-B1 regression: options.since preserves clock-skewed earlier-seq messages behind 500 older-timestamp messages in primary and shadow", async () => {
    isolateOpenScoutEnv();
    const sinceTs = 1_710_000_500_000;

    for (const mode of ["primary", "shadow"] as const) {
      const nodeId = `node_r5b1_${mode}`;
      const live = startLiveSpineServer({ nodeId, mountMode: mode });
      const mirror = live.kernel.createShadowMirror({ idemPrefix: `r5b1-${mode}` });

      const entries: BrokerJournalEntry[] = [
        {
          kind: "node.upsert",
          node: {
            id: nodeId,
            meshId: "mesh-r5",
            name: "skew-box",
            advertiseScope: "local",
            registeredAt: sinceTs,
          },
        },
        {
          kind: "actor.upsert",
          actor: { id: "operator", kind: "person", displayName: "Operator" },
        },
        {
          kind: "conversation.upsert",
          conversation: {
            id: "conv-skew",
            kind: "channel",
            title: "Clock Skew",
            visibility: "workspace",
            shareMode: "local",
            authorityNodeId: nodeId,
            participantIds: ["operator"],
          },
        },
        // Early seq with createdAt === sinceTs (must survive behind 500 older-timestamp messages!)
        {
          kind: "message.record",
          message: {
            id: "newEarly",
            conversationId: "conv-skew",
            actorId: "operator",
            originNodeId: nodeId,
            class: "agent",
            body: "early seq at cutoff",
            visibility: "workspace",
            policy: "durable",
            createdAt: sinceTs,
          },
        },
      ];

      // 500 later-seq messages with older timestamps (< sinceTs)
      for (let i = 1; i <= 500; i += 1) {
        entries.push({
          kind: "message.record",
          message: {
            id: `skew_${String(i).padStart(3, "0")}`,
            conversationId: "conv-skew",
            actorId: "operator",
            originNodeId: nodeId,
            class: "agent",
            body: `clock-skewed older message ${i}`,
            visibility: "workspace",
            policy: "durable",
            createdAt: sinceTs - 10_000 - i,
          },
        });
      }

      // Final seq with createdAt > sinceTs
      entries.push({
        kind: "message.record",
        message: {
          id: "newLast",
          conversationId: "conv-skew",
          actorId: "operator",
          originNodeId: nodeId,
          class: "agent",
          body: "latest seq above cutoff",
          visibility: "workspace",
          policy: "durable",
          createdAt: sinceTs + 1_000,
        },
      });

      mirror.mirrorEntries(entries);

      const client = createCliSpineClient(live.baseUrl, { mode, socketPath: null });
      live.seenPaths.length = 0;

      // Test both pageSize: 5 and default pageSize: 250
      for (const pageSize of [5, 250]) {
        const res = await loadSpineScopedContext(client, "conversations", {
          baseUrl: live.baseUrl,
          since: sinceTs,
          pageSize,
        });
        expect(Object.keys(res.snapshot.messages).sort()).toEqual(["newEarly", "newLast"]);
        expect(res.snapshot.messages.newEarly?.body).toBe("early seq at cutoff");
        expect(res.snapshot.messages.newLast?.body).toBe("latest seq above cutoff");
      }
      expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    }
  });

  test("R6-B1 regression: already-committed peer handoff flight resolves immediately across primary/shadow, SSE/polling, with/without invocationId, while exactFlight stays locked", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      const nodeId = `node_r6b1_${mode}`;
      const live = startLiveSpineServer({ nodeId, mountMode: mode });
      live.kernel.writer.commitBatch([
        {
          op: "flight.put",
          idem: `r6b1:${mode}:local`,
          record: {
            id: "flight-local",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-local",
            targetAgentId: "agent-local",
            state: "running",
            summary: "local running",
            startedAt: 1_710_000_000_100,
          },
        },
        {
          op: "flight.put",
          idem: `r6b1:${mode}:home`,
          record: {
            id: "flight-home",
            invocationId: "inv-task",
            generation: 2,
            requesterId: "operator",
            targetActorId: "agent-home",
            targetAgentId: "agent-home",
            state: "completed",
            output: "peer finished",
            startedAt: 1_710_000_000_200,
            completedAt: 1_710_000_000_300,
          },
        },
      ]);

      process.env.OPENSCOUT_SPINE_MODE = mode;

      // Test all 4 combinations per mode (8 total across primary & shadow):
      // useStream: true (SSE) vs false (polling) × invocationId provided vs omitted
      for (const useStream of [true, false]) {
        for (const invocationId of ["inv-task", undefined]) {
          live.seenPaths.length = 0;
          const handoffs: Array<{ from: string; to: string; invocationId: string }> = [];
          const updates: string[] = [];

          const result = await waitForScoutFlight(live.baseUrl, "flight-local", {
            useStream,
            ...(invocationId ? { invocationId } : {}),
            timeoutSeconds: 2,
            pollIntervalMs: 25,
            onHandoff: (e) => handoffs.push({ from: e.fromFlightId, to: e.toFlightId, invocationId: e.invocationId }),
            onUpdate: (_f, detail) => updates.push(detail),
          });

          expect(result.id).toBe("flight-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("peer finished");
          expect(handoffs).toEqual([{ from: "flight-local", to: "flight-home", invocationId: "inv-task" }]);
          expect(updates.some((u) => u.includes("handoff flight-local -> flight-home"))).toBe(true);
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
          expect(live.seenPaths.some((p) => p.includes("/changes/stream"))).toBe(false);
        }
      }

      // exactFlight: true MUST stay strictly locked to flight-local (never switch to flight-home)
      live.seenPaths.length = 0;
      const exactHandoffs: string[] = [];
      let exactErr: unknown;
      try {
        await waitForScoutFlight(live.baseUrl, "flight-local", {
          exactFlight: true,
          invocationId: "inv-task",
          timeoutSeconds: 0.08,
          onHandoff: (e) => exactHandoffs.push(e.toFlightId),
        });
      } catch (err) {
        exactErr = err;
      }
      expect(exactHandoffs).toHaveLength(0);
      expect(exactErr).toBeInstanceOf(ScoutFlightWaitError);
      expect((exactErr as ScoutFlightWaitError).kind).toBe("timeout");
      expect((exactErr as ScoutFlightWaitError).flightId).toBe("flight-local");
      expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    }
  });

  test("R7-B1 regression: stale older-generation completion never reverses a handoff across SSE and polling in primary and shadow", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const nodeId = `node_r7b1_${mode}_${useStream ? "sse" : "poll"}`;
        const live = startLiveSpineServer({ nodeId, mountMode: mode });
        live.kernel.writer.commitBatch([
          {
            op: "flight.put",
            idem: `r7b1:${mode}:${useStream}:local:run`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              summary: "local running",
              startedAt: 1_710_000_000_100,
            },
          },
          {
            op: "flight.put",
            idem: `r7b1:${mode}:${useStream}:home:run`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              summary: "peer running",
              startedAt: 1_710_000_000_200,
            },
          },
        ]);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const handoffs: string[] = [];
        const updates: string[] = [];
        const timers: ReturnType<typeof setTimeout>[] = [];

        const waitPromise = waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 3,
          pollIntervalMs: 20,
          onHandoff: (e) => handoffs.push(e.toFlightId),
          onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
        });

        timers.push(setTimeout(() => {
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r7b1:${mode}:${useStream}:local:stale`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "completed",
              output: "STALE",
              completedAt: 1_710_000_000_250,
            },
          });
        }, 45));

        timers.push(setTimeout(() => {
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r7b1:${mode}:${useStream}:home:done`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "completed",
              output: "peer finished",
              completedAt: 1_710_000_000_300,
            },
          });
        }, 95));

        let result;
        try {
          result = await waitPromise;
        } finally {
          for (const t of timers) clearTimeout(t);
        }

        expect(result.id).toBe("flight-home");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("peer finished");
        expect(handoffs).toEqual(["flight-home"]);
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R7-B2 regression: inferred trackedInvocationId rejects drifted flight invocationId across polling and SSE in primary and shadow", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const nodeId = `node_r7b2_${mode}_${useStream ? "sse" : "poll"}`;
        const live = startLiveSpineServer({ nodeId, mountMode: mode });
        live.kernel.writer.commitBatch([
          {
            op: "flight.put",
            idem: `r7b2:${mode}:${useStream}:local:run`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_100,
            },
          },
          {
            op: "flight.put",
            idem: `r7b2:${mode}:${useStream}:home:run`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              startedAt: 1_710_000_000_200,
            },
          },
        ]);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        let drifted = false;
        const updates: string[] = [];
        let err: unknown;
        try {
          await waitForScoutFlight(live.baseUrl, "flight-local", {
            useStream,
            timeoutSeconds: 1,
            pollIntervalMs: 20,
            onHandoff: () => {
              if (drifted) return;
              drifted = true;
              // Overwrite flight-home to completed under an unrelated invocationId ("inv-other")!
              live.kernel.writer.commit({
                op: "flight.put",
                idem: `r7b2:${mode}:${useStream}:home:drift`,
                record: {
                  id: "flight-home",
                  invocationId: "inv-other",
                  generation: 2,
                  requesterId: "operator",
                  targetActorId: "agent-home",
                  targetAgentId: "agent-home",
                  state: "completed",
                  output: "WRONG",
                  completedAt: 1_710_000_000_300,
                },
              });
            },
            onUpdate: (f) => updates.push(`${f.id}:${f.invocationId}:${f.output ?? ""}`),
          });
        } catch (caught) {
          err = caught;
        }

        expect(drifted).toBe(true);
        expect(err).toBeInstanceOf(SpineTransportError);
        expect((err as Error).message).toMatch(/invocationId.*inv-other.*does not match.*inv-task/i);
        expect(updates.some((u) => u.includes("WRONG") || u.includes("inv-other"))).toBe(false);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R8-B1 regression: mid-wait provenance-free 404 fails closed after Spine handoff without falling back to legacy", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const nodeId = `node_r8b1_${mode}_${useStream ? "sse" : "poll"}`;
        let inject404 = false;
        const legacyCalls: string[] = [];

        const live = startLiveSpineServer({
          nodeId,
          mountMode: mode,
          extraHandler: (req, url) => {
            if (
              url.pathname.startsWith("/v1/flights/")
              || url.pathname.startsWith("/v1/invocations/")
              || url.pathname === "/v1/snapshot"
            ) {
              legacyCalls.push(`${req.method} ${url.pathname}${url.search}`);
              return jsonResponse({
                id: "flight-local",
                invocationId: "inv-task",
                requesterId: "operator",
                targetAgentId: "agent-local",
                state: "completed",
                output: "STALE_LEGACY",
              });
            }
            if (inject404) {
              // Provenance-free 404 (no Scout-Seq / Scout-Store headers) injected mid-wait!
              return jsonResponse({ error: "not_found" }, 404);
            }
            return null;
          },
        });

        live.kernel.writer.commitBatch([
          {
            op: "flight.put",
            idem: `r8b1:${mode}:${useStream}:local:run`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_100,
            },
          },
          {
            op: "flight.put",
            idem: `r8b1:${mode}:${useStream}:home:run`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              startedAt: 1_710_000_000_200,
            },
          },
        ]);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const handoffs: string[] = [];
        let err: unknown;
        try {
          await waitForScoutFlight(live.baseUrl, "flight-local", {
            useStream,
            timeoutSeconds: 1,
            pollIntervalMs: 20,
            onHandoff: (ev) => {
              handoffs.push(ev.toFlightId);
              inject404 = true;
            },
          });
        } catch (caught) {
          err = caught;
        }

        expect(handoffs).toEqual(["flight-home"]);
        expect(err).toBeInstanceOf(SpineTransportError);
        expect((err as SpineTransportError).status).toBe(404);
        expect(legacyCalls).toEqual([]);
        expect(live.seenPaths.some((p) => p.includes("/v1/flights/") || p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R8-B2 regression: same-ID lower-generation flight records are ignored across SSE and polling in primary and shadow", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        for (const exactFlight of [false, true]) {
          const nodeId = `node_r8b2_${mode}_${useStream ? "sse" : "poll"}_${exactFlight ? "exact" : "flex"}`;
          const live = startLiveSpineServer({ nodeId, mountMode: mode });
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r8b2:${mode}:${useStream}:${exactFlight}:home:g2run`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              startedAt: 1_710_000_000_200,
            },
          });

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const updates: string[] = [];
          const timers: ReturnType<typeof setTimeout>[] = [];

          const waitPromise = waitForScoutFlight(live.baseUrl, "flight-home", {
            useStream,
            exactFlight,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
            onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
          });

          // At 45ms: stale lower-generation same-ID record completes with "STALE" — MUST be ignored!
          timers.push(setTimeout(() => {
            live.kernel.writer.commit({
              op: "flight.put",
              idem: `r8b2:${mode}:${useStream}:${exactFlight}:home:g1stale`,
              record: {
                id: "flight-home",
                invocationId: "inv-task",
                generation: 1,
                requesterId: "operator",
                targetActorId: "agent-home",
                targetAgentId: "agent-home",
                state: "completed",
                output: "STALE",
                completedAt: 1_710_000_000_250,
              },
            });
          }, 45));

          // At 95ms: authoritative gen 2 completes with "peer finished"
          timers.push(setTimeout(() => {
            live.kernel.writer.commit({
              op: "flight.put",
              idem: `r8b2:${mode}:${useStream}:${exactFlight}:home:g2done`,
              record: {
                id: "flight-home",
                invocationId: "inv-task",
                generation: 2,
                requesterId: "operator",
                targetActorId: "agent-home",
                targetAgentId: "agent-home",
                state: "completed",
                output: "peer finished",
                completedAt: 1_710_000_000_300,
              },
            });
          }, 95));

          let result;
          try {
            result = await waitPromise;
          } finally {
            for (const t of timers) clearTimeout(t);
          }

          expect(result.id).toBe("flight-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("peer finished");
          expect(updates.some((u) => u.includes("STALE"))).toBe(false);
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
        }
      }
    }
  });

  test("R9-B1 regression: unresolved superseded flight marks Spine observed so subsequent 404 fails closed without legacy fallback", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const nodeId = `node_r9b1_${mode}_${useStream ? "sse" : "poll"}`;
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";
        let initialGetDone = false;
        let listCount = 0;
        const legacyCalls: string[] = [];

        const live = startLiveSpineServer({
          nodeId,
          mountMode: mode,
          extraHandler: (req, url) => {
            if (
              url.pathname.startsWith("/v1/flights/")
              || url.pathname.startsWith("/v1/invocations/")
              || url.pathname === "/v1/snapshot"
            ) {
              legacyCalls.push(`${req.method} ${url.pathname}${url.search}`);
              return jsonResponse({
                id: "flight-local",
                invocationId: "inv-task",
                requesterId: "operator",
                targetAgentId: "agent-local",
                state: "completed",
                output: "STALE_LEGACY",
              });
            }
            if (url.pathname === `${prefix}/flight/flight-local`) {
              if (!initialGetDone) {
                initialGetDone = true;
                return null;
              }
              return jsonResponse({ error: "not_found" }, 404);
            }
            if (url.pathname === `${prefix}/flight` && url.searchParams.get("invocationId") === "inv-task") {
              listCount += 1;
              if (listCount === 1) return null;
              return jsonResponse({ error: "not_found" }, 404);
            }
            if (initialGetDone && url.pathname === `${prefix}/changes/stream`) {
              return jsonResponse({ error: "not_found" }, 404);
            }
            return null;
          },
        });

        // Commit only flight-local superseded by absent flight-home so hasTrackedFlight stays false!
        live.kernel.writer.commit({
          op: "flight.put",
          idem: `r9b1:${mode}:${useStream}:local:superseded`,
          record: {
            id: "flight-local",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-local",
            targetAgentId: "agent-local",
            state: "running",
            startedAt: 1_710_000_000_100,
            metadata: {
              supersededByFlightId: "flight-home",
            },
          },
        });

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        let err: unknown;
        try {
          await waitForScoutFlight(live.baseUrl, "flight-local", {
            useStream,
            timeoutSeconds: 1,
            pollIntervalMs: 20,
          });
        } catch (caught) {
          err = caught;
        }

        expect(initialGetDone).toBe(true);
        expect(err).toBeInstanceOf(SpineTransportError);
        expect((err as SpineTransportError).status).toBe(404);
        expect(legacyCalls).toEqual([]);
        expect(live.seenPaths.some((p) => p.includes("/v1/flights/") || p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R9-B2 regression: reconcileInvocationFlight enforces Math.max(trackedGeneration, candidateGeneration) floor during GET-to-list races", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";

        // Case 1: Initial GET returns flight-home gen 2 running -> right before list, commit gen 1 completed "STALE", then gen 2 completed "peer finished".
        {
          const nodeId = `node_r9b2_c1_${mode}_${useStream ? "sse" : "poll"}`;
          let injectedStale = false;
          const timers: ReturnType<typeof setTimeout>[] = [];
          const live = startLiveSpineServer({
            nodeId,
            mountMode: mode,
            extraHandler: (_req, url) => {
              if (!injectedStale && url.pathname === `${prefix}/flight` && url.searchParams.get("invocationId") === "inv-task") {
                injectedStale = true;
                live.kernel.writer.commit({
                  op: "flight.put",
                  idem: `r9b2:c1:${mode}:${useStream}:g1stale`,
                  record: {
                    id: "flight-home",
                    invocationId: "inv-task",
                    generation: 1,
                    requesterId: "operator",
                    targetActorId: "agent-home",
                    targetAgentId: "agent-home",
                    state: "completed",
                    output: "STALE",
                    completedAt: 1_710_000_000_250,
                  },
                });
                timers.push(setTimeout(() => {
                  live.kernel.writer.commit({
                    op: "flight.put",
                    idem: `r9b2:c1:${mode}:${useStream}:g2done`,
                    record: {
                      id: "flight-home",
                      invocationId: "inv-task",
                      generation: 2,
                      requesterId: "operator",
                      targetActorId: "agent-home",
                      targetAgentId: "agent-home",
                      state: "completed",
                      output: "peer finished",
                      completedAt: 1_710_000_000_300,
                    },
                  });
                }, 40));
              }
              return null;
            },
          });

          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r9b2:c1:${mode}:${useStream}:g2run`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              startedAt: 1_710_000_000_200,
            },
          });

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const updates: string[] = [];
          let result;
          try {
            result = await waitForScoutFlight(live.baseUrl, "flight-home", {
              useStream,
              timeoutSeconds: 2,
              pollIntervalMs: 20,
              onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
            });
          } finally {
            for (const t of timers) clearTimeout(t);
          }

          expect(injectedStale).toBe(true);
          expect(result.id).toBe("flight-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("peer finished");
          expect(updates.some((u) => u.includes("STALE"))).toBe(false);
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
        }

        // Case 2: Adopt gen 2 running -> commit gen 3 running at 30ms -> during its list, commit gen 2 completed "STALE", then gen 3 completed "gen3 done".
        {
          const nodeId = `node_r9b2_c2_${mode}_${useStream ? "sse" : "poll"}`;
          let gen3Committed = false;
          let injectedGen2Stale = false;
          const timers: ReturnType<typeof setTimeout>[] = [];
          const live = startLiveSpineServer({
            nodeId,
            mountMode: mode,
            extraHandler: (_req, url) => {
              if (
                gen3Committed
                && !injectedGen2Stale
                && url.pathname === `${prefix}/flight`
                && url.searchParams.get("invocationId") === "inv-task"
              ) {
                injectedGen2Stale = true;
                live.kernel.writer.commit({
                  op: "flight.put",
                  idem: `r9b2:c2:${mode}:${useStream}:g2stale`,
                  record: {
                    id: "flight-home",
                    invocationId: "inv-task",
                    generation: 2,
                    requesterId: "operator",
                    targetActorId: "agent-home",
                    targetAgentId: "agent-home",
                    state: "completed",
                    output: "STALE",
                    completedAt: 1_710_000_000_350,
                  },
                });
                timers.push(setTimeout(() => {
                  live.kernel.writer.commit({
                    op: "flight.put",
                    idem: `r9b2:c2:${mode}:${useStream}:g3done`,
                    record: {
                      id: "flight-home",
                      invocationId: "inv-task",
                      generation: 3,
                      requesterId: "operator",
                      targetActorId: "agent-home",
                      targetAgentId: "agent-home",
                      state: "completed",
                      output: "gen3 done",
                      completedAt: 1_710_000_000_400,
                    },
                  });
                }, 40));
              }
              return null;
            },
          });

          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r9b2:c2:${mode}:${useStream}:g2run`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              startedAt: 1_710_000_000_200,
            },
          });

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const updates: string[] = [];
          const waitPromise = waitForScoutFlight(live.baseUrl, "flight-home", {
            useStream,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
            onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
          });

          timers.push(setTimeout(() => {
            gen3Committed = true;
            live.kernel.writer.commit({
              op: "flight.put",
              idem: `r9b2:c2:${mode}:${useStream}:g3run`,
              record: {
                id: "flight-home",
                invocationId: "inv-task",
                generation: 3,
                requesterId: "operator",
                targetActorId: "agent-home",
                targetAgentId: "agent-home",
                state: "running",
                summary: "gen3-running",
                startedAt: 1_710_000_000_300,
              },
            });
          }, 30));

          let result;
          try {
            result = await waitPromise;
          } finally {
            for (const t of timers) clearTimeout(t);
          }

          expect(injectedGen2Stale).toBe(true);
          expect(result.id).toBe("flight-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("gen3 done");
          expect(updates.some((u) => u.includes("STALE"))).toBe(false);
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
        }
      }
    }
  });

  test("R9-B3 regression: mid-wait provenance-free 404 on reconcileInvocationFlight list propagates SpineTransportError(404) with 0 legacy calls", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const nodeId = `node_r9b3_${mode}_${useStream ? "sse" : "poll"}`;
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";
        let listCalls = 0;
        const legacyCalls: string[] = [];
        const timers: ReturnType<typeof setTimeout>[] = [];

        const live = startLiveSpineServer({
          nodeId,
          mountMode: mode,
          extraHandler: (req, url) => {
            if (
              url.pathname.startsWith("/v1/flights/")
              || url.pathname.startsWith("/v1/invocations/")
              || url.pathname === "/v1/snapshot"
            ) {
              legacyCalls.push(`${req.method} ${url.pathname}${url.search}`);
              return jsonResponse({
                id: "flight-home",
                invocationId: "inv-task",
                requesterId: "operator",
                targetAgentId: "agent-home",
                state: "completed",
                output: "STALE_LEGACY",
              });
            }
            if (url.pathname === `${prefix}/flight` && url.searchParams.get("invocationId") === "inv-task") {
              listCalls += 1;
              if (listCalls >= 2) {
                return jsonResponse({ error: "not_found" }, 404);
              }
            }
            return null;
          },
        });

        live.kernel.writer.commit({
          op: "flight.put",
          idem: `r9b3:${mode}:${useStream}:g2run`,
          record: {
            id: "flight-home",
            invocationId: "inv-task",
            generation: 2,
            requesterId: "operator",
            targetActorId: "agent-home",
            targetAgentId: "agent-home",
            state: "running",
            startedAt: 1_710_000_000_200,
          },
        });

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const waitPromise = waitForScoutFlight(live.baseUrl, "flight-home", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
        });

        if (useStream) {
          // Trigger a second non-terminal SSE event so reconcileInvocationFlight calls list("flight", ...) a 2nd time!
          timers.push(setTimeout(() => {
            live.kernel.writer.commit({
              op: "flight.put",
              idem: `r9b3:${mode}:${useStream}:g2progress`,
              record: {
                id: "flight-home",
                invocationId: "inv-task",
                generation: 2,
                requesterId: "operator",
                targetActorId: "agent-home",
                targetAgentId: "agent-home",
                state: "running",
                summary: "still-working",
                startedAt: 1_710_000_000_200,
              },
            });
          }, 30));
        }

        let err: unknown;
        try {
          await waitPromise;
        } catch (caught) {
          err = caught;
        } finally {
          for (const t of timers) clearTimeout(t);
        }

        expect(listCalls).toBeGreaterThanOrEqual(2);
        expect(err).toBeInstanceOf(SpineTransportError);
        expect((err as SpineTransportError).status).toBe(404);
        expect(legacyCalls).toEqual([]);
        expect(live.seenPaths.some((p) => p.includes("/v1/flights/") || p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R10-B1 regression: unresolved supersession persists observed generation floor so subsequent lower-generation completions are ignored", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";

        // Reproduction A: initial unresolved gen 2 superseded by absent flight-home -> same-ID gen 1 STALE ignored -> gen 2 completion resolves.
        {
          const nodeId = `node_r10b1_a_${mode}_${useStream ? "sse" : "poll"}`;
          let initialListSeen = false;
          const timers: ReturnType<typeof setTimeout>[] = [];
          const live = startLiveSpineServer({
            nodeId,
            mountMode: mode,
            extraHandler: (_req, url) => {
              if (!initialListSeen && url.pathname === `${prefix}/flight` && url.searchParams.get("invocationId") === "inv-task") {
                initialListSeen = true;
                // After initial unresolved supersession reconciliation finishes, commit stale same-ID gen 1 completion, then authoritative gen 2 completion!
                timers.push(setTimeout(() => {
                  live.kernel.writer.commit({
                    op: "flight.put",
                    idem: `r10b1:a:${mode}:${useStream}:g1stale`,
                    record: {
                      id: "flight-local",
                      invocationId: "inv-task",
                      generation: 1,
                      requesterId: "operator",
                      targetActorId: "agent-local",
                      targetAgentId: "agent-local",
                      state: "completed",
                      output: "STALE",
                      completedAt: 1_710_000_000_250,
                    },
                  });
                }, 25));
                timers.push(setTimeout(() => {
                  live.kernel.writer.commit({
                    op: "flight.put",
                    idem: `r10b1:a:${mode}:${useStream}:home_g2done`,
                    record: {
                      id: "flight-home",
                      invocationId: "inv-task",
                      generation: 2,
                      requesterId: "operator",
                      targetActorId: "agent-home",
                      targetAgentId: "agent-home",
                      state: "completed",
                      output: "DONE2",
                      completedAt: 1_710_000_000_300,
                    },
                  });
                }, 80));
              }
              return null;
            },
          });

          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r10b1:a:${mode}:${useStream}:local_g2sup`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_100,
              metadata: {
                supersededByFlightId: "flight-home",
              },
            },
          });

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const updates: string[] = [];
          let result;
          try {
            result = await waitForScoutFlight(live.baseUrl, "flight-local", {
              useStream,
              timeoutSeconds: 2,
              pollIntervalMs: 20,
              onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
            });
          } finally {
            for (const t of timers) clearTimeout(t);
          }

          expect(initialListSeen).toBe(true);
          expect(result.id).toBe("flight-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("DONE2");
          expect(updates.some((u) => u.includes("STALE"))).toBe(false);
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
        }

        // Reproduction B: adopt gen 2 running -> unresolved gen 3 superseded by absent flight-home -> same-ID gen 2 STALE ignored -> gen 3 completion resolves.
        {
          const nodeId = `node_r10b1_b_${mode}_${useStream ? "sse" : "poll"}`;
          let gen3Committed = false;
          let gen3ListSeen = false;
          const timers: ReturnType<typeof setTimeout>[] = [];
          const live = startLiveSpineServer({
            nodeId,
            mountMode: mode,
            extraHandler: (_req, url) => {
              if (
                gen3Committed
                && !gen3ListSeen
                && url.pathname === `${prefix}/flight`
                && url.searchParams.get("invocationId") === "inv-task"
              ) {
                gen3ListSeen = true;
                timers.push(setTimeout(() => {
                  live.kernel.writer.commit({
                    op: "flight.put",
                    idem: `r10b1:b:${mode}:${useStream}:g2stale`,
                    record: {
                      id: "flight-local",
                      invocationId: "inv-task",
                      generation: 2,
                      requesterId: "operator",
                      targetActorId: "agent-local",
                      targetAgentId: "agent-local",
                      state: "completed",
                      output: "STALE",
                      completedAt: 1_710_000_000_350,
                    },
                  });
                }, 25));
                timers.push(setTimeout(() => {
                  live.kernel.writer.commit({
                    op: "flight.put",
                    idem: `r10b1:b:${mode}:${useStream}:home_g3done`,
                    record: {
                      id: "flight-home",
                      invocationId: "inv-task",
                      generation: 3,
                      requesterId: "operator",
                      targetActorId: "agent-home",
                      targetAgentId: "agent-home",
                      state: "completed",
                      output: "DONE3",
                      completedAt: 1_710_000_000_400,
                    },
                  });
                }, 80));
              }
              return null;
            },
          });

          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r10b1:b:${mode}:${useStream}:local_g2run`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_100,
            },
          });

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const updates: string[] = [];
          const waitPromise = waitForScoutFlight(live.baseUrl, "flight-local", {
            useStream,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
            onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
          });

          timers.push(setTimeout(() => {
            gen3Committed = true;
            live.kernel.writer.commit({
              op: "flight.put",
              idem: `r10b1:b:${mode}:${useStream}:local_g3sup`,
              record: {
                id: "flight-local",
                invocationId: "inv-task",
                generation: 3,
                requesterId: "operator",
                targetActorId: "agent-local",
                targetAgentId: "agent-local",
                state: "running",
                startedAt: 1_710_000_000_200,
                metadata: {
                  supersededByFlightId: "flight-home",
                },
              },
            });
          }, 30));

          let result;
          try {
            result = await waitPromise;
          } finally {
            for (const t of timers) clearTimeout(t);
          }

          expect(gen3ListSeen).toBe(true);
          expect(result.id).toBe("flight-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("DONE3");
          expect(updates.some((u) => u.includes("STALE"))).toBe(false);
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
        }
      }
    }
  });

  test("R10-B2 regression: non-exact wait reconciles terminal point GET against already-committed newer peer (completed or running), while exactFlight stays on original", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";

        // Case 1: Pre-committed terminal flight-local (gen 1, STALE) + terminal flight-home (gen 2, DONE2).
        {
          const nodeId = `node_r10b2_term_${mode}_${useStream ? "sse" : "poll"}`;
          const live = startLiveSpineServer({ nodeId, mountMode: mode });
          live.kernel.writer.commitBatch([
            {
              op: "flight.put",
              idem: `r10b2:term:${mode}:${useStream}:local`,
              record: {
                id: "flight-local",
                invocationId: "inv-task",
                generation: 1,
                requesterId: "operator",
                targetActorId: "agent-local",
                targetAgentId: "agent-local",
                state: "completed",
                output: "STALE",
                completedAt: 1_710_000_000_100,
              },
            },
            {
              op: "flight.put",
              idem: `r10b2:term:${mode}:${useStream}:home`,
              record: {
                id: "flight-home",
                invocationId: "inv-task",
                generation: 2,
                requesterId: "operator",
                targetActorId: "agent-home",
                targetAgentId: "agent-home",
                state: "completed",
                output: "DONE2",
                completedAt: 1_710_000_000_200,
              },
            },
          ]);

          process.env.OPENSCOUT_SPINE_MODE = mode;

          // 1a. Non-exact flight-ID wait MUST resolve DONE2 with 0 STALE updates, 0 SSE, 0 /v1/snapshot!
          live.seenPaths.length = 0;
          const nonExactUpdates: string[] = [];
          const nonExactHandoffs: string[] = [];
          const nonExactRes = await waitForScoutFlight(live.baseUrl, "flight-local", {
            useStream,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
            onHandoff: (ev) => nonExactHandoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
            onUpdate: (f) => nonExactUpdates.push(`${f.id}:${f.output ?? ""}`),
          });
          expect(nonExactRes.id).toBe("flight-home");
          expect(nonExactRes.output).toBe("DONE2");
          expect(nonExactHandoffs).toEqual(["flight-local->flight-home"]);
          expect(nonExactUpdates.some((u) => u.includes("STALE"))).toBe(false);
          expect(live.seenPaths.filter((p) => p.startsWith(`GET ${prefix}/flight?`)).length).toBe(1);
          expect(live.seenPaths.some((p) => p.includes("/changes/stream") || p.includes("/v1/snapshot"))).toBe(false);

          // 1b. Invocation-ID wait agrees on DONE2!
          live.seenPaths.length = 0;
          const invUpdates: string[] = [];
          const invRes = await waitForScoutFlight(live.baseUrl, "inv-task", {
            useStream,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
            onUpdate: (f) => invUpdates.push(`${f.id}:${f.output ?? ""}`),
          });
          expect(invRes.id).toBe("flight-home");
          expect(invRes.output).toBe("DONE2");
          expect(invUpdates.some((u) => u.includes("STALE"))).toBe(false);
          expect(live.seenPaths.some((p) => p.includes("/changes/stream") || p.includes("/v1/snapshot"))).toBe(false);

          // 1c. Explicit exactFlight: true returns STALE in 1 GET with list=0, 0 SSE, 0 /v1/snapshot!
          live.seenPaths.length = 0;
          const exactRes = await waitForScoutFlight(live.baseUrl, "flight-local", {
            exactFlight: true,
            useStream,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
          });
          expect(exactRes.id).toBe("flight-local");
          expect(exactRes.output).toBe("STALE");
          expect(live.seenPaths).toEqual([`GET ${prefix}/flight/flight-local`]);
        }

        // Case 2: Pre-committed terminal flight-local (gen 1, STALE) + RUNNING flight-home (gen 2) -> non-exact adopts gen 2 and waits for DONE2!
        {
          const nodeId = `node_r10b2_run_${mode}_${useStream ? "sse" : "poll"}`;
          const live = startLiveSpineServer({ nodeId, mountMode: mode });
          live.kernel.writer.commitBatch([
            {
              op: "flight.put",
              idem: `r10b2:run:${mode}:${useStream}:local`,
              record: {
                id: "flight-local",
                invocationId: "inv-task",
                generation: 1,
                requesterId: "operator",
                targetActorId: "agent-local",
                targetAgentId: "agent-local",
                state: "completed",
                output: "STALE",
                completedAt: 1_710_000_000_100,
              },
            },
            {
              op: "flight.put",
              idem: `r10b2:run:${mode}:${useStream}:home_run`,
              record: {
                id: "flight-home",
                invocationId: "inv-task",
                generation: 2,
                requesterId: "operator",
                targetActorId: "agent-home",
                targetAgentId: "agent-home",
                state: "running",
                startedAt: 1_710_000_000_200,
              },
            },
          ]);

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const updates: string[] = [];
          const handoffs: string[] = [];
          const timers: ReturnType<typeof setTimeout>[] = [];
          const waitPromise = waitForScoutFlight(live.baseUrl, "flight-local", {
            useStream,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
            onHandoff: (ev) => handoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
            onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
          });

          timers.push(setTimeout(() => {
            live.kernel.writer.commit({
              op: "flight.put",
              idem: `r10b2:run:${mode}:${useStream}:home_done`,
              record: {
                id: "flight-home",
                invocationId: "inv-task",
                generation: 2,
                requesterId: "operator",
                targetActorId: "agent-home",
                targetAgentId: "agent-home",
                state: "completed",
                output: "DONE2",
                completedAt: 1_710_000_000_300,
              },
            });
          }, 45));

          let result;
          try {
            result = await waitPromise;
          } finally {
            for (const t of timers) clearTimeout(t);
          }

          expect(result.id).toBe("flight-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("DONE2");
          expect(handoffs).toEqual(["flight-local->flight-home"]);
          expect(updates.some((u) => u.includes("STALE"))).toBe(false);
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
        }
      }
    }
  });

  test("R11-B1 regression: superseded flight reconciles via invocation list to newest peer instead of short-circuiting on stale replacement GET", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";
        const nodeId = `node_r11b1_${mode}_${useStream ? "sse" : "poll"}`;
        const live = startLiveSpineServer({ nodeId, mountMode: mode });
        live.kernel.writer.commitBatch([
          {
            op: "flight.put",
            idem: `r11b1:${mode}:${useStream}:local`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_100,
              metadata: {
                supersededByFlightId: "flight-mid",
              },
            },
          },
          {
            op: "flight.put",
            idem: `r11b1:${mode}:${useStream}:mid`,
            record: {
              id: "flight-mid",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-mid",
              targetAgentId: "agent-mid",
              state: "completed",
              output: "STALE",
              completedAt: 1_710_000_000_200,
            },
          },
          {
            op: "flight.put",
            idem: `r11b1:${mode}:${useStream}:home`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 3,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "completed",
              output: "DONE3",
              completedAt: 1_710_000_000_300,
            },
          },
        ]);

        process.env.OPENSCOUT_SPINE_MODE = mode;

        // Non-exact flight-ID wait MUST resolve flight-home (DONE3), never leaking STALE!
        live.seenPaths.length = 0;
        const updates: string[] = [];
        const handoffs: string[] = [];
        const res = await waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
          onHandoff: (ev) => handoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
          onUpdate: (f) => updates.push(`${f.id}:${f.output ?? ""}`),
        });
        expect(res.id).toBe("flight-home");
        expect(res.output).toBe("DONE3");
        expect(handoffs).toEqual(["flight-local->flight-home"]);
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.filter((p) => p.startsWith(`GET ${prefix}/flight?`)).length).toBe(1);
        expect(live.seenPaths.some((p) => p.includes("/changes/stream") || p.includes("/v1/snapshot"))).toBe(false);

        // Invocation-ID control agrees on DONE3 with exactly list === 1!
        live.seenPaths.length = 0;
        const invRes = await waitForScoutFlight(live.baseUrl, "inv-task", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
        });
        expect(invRes.id).toBe("flight-home");
        expect(invRes.output).toBe("DONE3");
        expect(live.seenPaths.filter((p) => p.startsWith(`GET ${prefix}/flight?`)).length).toBe(1);
        expect(live.seenPaths.some((p) => p.includes("/changes/stream") || p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R11-B2 regression: GET-to-list equal-generation supersession race never resurrects stale pre-list GET candidate", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        for (const overwriteState of ["running", "completed"] as const) {
          const prefix = mode === "primary" ? "/v1" : "/spine/v1";
          const nodeId = `node_r11b2_${mode}_${useStream ? "sse" : "poll"}_${overwriteState}`;
          let overwroteBeforeList = false;
          const timers: ReturnType<typeof setTimeout>[] = [];

          const live = startLiveSpineServer({
            nodeId,
            mountMode: mode,
            extraHandler: (_req, url) => {
              if (
                !overwroteBeforeList
                && url.pathname === `${prefix}/flight`
                && url.searchParams.get("invocationId") === "inv-task"
              ) {
                overwroteBeforeList = true;
                // Overwrite flight-local at SAME gen 1 with supersededByFlightId=flight-home right before list executes!
                live.kernel.writer.commit({
                  op: "flight.put",
                  idem: `r11b2:${mode}:${useStream}:${overwriteState}:superseded`,
                  record: {
                    id: "flight-local",
                    invocationId: "inv-task",
                    generation: 1,
                    requesterId: "operator",
                    targetActorId: "agent-local",
                    targetAgentId: "agent-local",
                    state: overwriteState,
                    ...(overwriteState === "completed" ? { output: "STALE", completedAt: 1_710_000_000_150 } : { startedAt: 1_710_000_000_150 }),
                    metadata: {
                      supersededByFlightId: "flight-home",
                    },
                  },
                });
                timers.push(setTimeout(() => {
                  live.kernel.writer.commit({
                    op: "flight.put",
                    idem: `r11b2:${mode}:${useStream}:${overwriteState}:home_done`,
                    record: {
                      id: "flight-home",
                      invocationId: "inv-task",
                      generation: 2,
                      requesterId: "operator",
                      targetActorId: "agent-home",
                      targetAgentId: "agent-home",
                      state: "completed",
                      output: "DONE2",
                      completedAt: 1_710_000_000_300,
                    },
                  });
                }, 45));
              }
              return null;
            },
          });

          // Initial state: flight-local gen 1 completed "STALE" (read by initial point GET!)
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r11b2:${mode}:${useStream}:${overwriteState}:local_stale`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "completed",
              output: "STALE",
              completedAt: 1_710_000_000_100,
            },
          });

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const updates: string[] = [];
          const handoffs: string[] = [];
          let result;
          try {
            result = await waitForScoutFlight(live.baseUrl, "flight-local", {
              useStream,
              timeoutSeconds: 2,
              pollIntervalMs: 20,
              onHandoff: (ev) => handoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
              onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
            });
          } finally {
            for (const t of timers) clearTimeout(t);
          }

          expect(overwroteBeforeList).toBe(true);
          expect(result.id).toBe("flight-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("DONE2");
          expect(handoffs).toEqual(["flight-local->flight-home"]);
          expect(updates.some((u) => u.includes("STALE"))).toBe(false);
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
        }
      }
    }
  });

  test("R11-B3 regression: invocation-ID terminal wait issues exactly one list call (never a duplicate 2nd list)", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";
        const nodeId = `node_r11b3_${mode}_${useStream ? "sse" : "poll"}`;
        let listCalls = 0;

        const live = startLiveSpineServer({
          nodeId,
          mountMode: mode,
          extraHandler: (_req, url) => {
            if (url.pathname === `${prefix}/flight` && url.searchParams.get("invocationId") === "inv-task") {
              listCalls += 1;
              if (listCalls >= 2) {
                return jsonResponse({ error: "internal_error", message: "duplicate list not allowed" }, 500);
              }
            }
            return null;
          },
        });

        live.kernel.writer.commit({
          op: "flight.put",
          idem: `r11b3:${mode}:${useStream}:done`,
          record: {
            id: "flight-home",
            invocationId: "inv-task",
            generation: 2,
            requesterId: "operator",
            targetActorId: "agent-home",
            targetAgentId: "agent-home",
            state: "completed",
            output: "DONE2",
            completedAt: 1_710_000_000_200,
          },
        });

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const res = await waitForScoutFlight(live.baseUrl, "inv-task", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
        });

        expect(res.id).toBe("flight-home");
        expect(res.output).toBe("DONE2");
        expect(listCalls).toBe(1);
        expect(live.seenPaths.some((p) => p.includes("/changes/stream") || p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R12-B1 regression: below-floor supersession never poisons supersession state for higher-generation completions", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const nodeId = `node_r12b1_${mode}_${useStream ? "sse" : "poll"}`;
        const live = startLiveSpineServer({ nodeId, mountMode: mode });
        live.kernel.writer.commit({
          op: "flight.put",
          idem: `r12b1:${mode}:${useStream}:g2run`,
          record: {
            id: "flight-local",
            invocationId: "inv-task",
            generation: 2,
            requesterId: "operator",
            targetActorId: "agent-local",
            targetAgentId: "agent-local",
            state: "running",
            startedAt: 1_710_000_000_100,
          },
        });

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const timers: ReturnType<typeof setTimeout>[] = [];
        const waitPromise = waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
        });

        // At 30ms: below-floor gen 1 supersession — MUST NOT poison flight-local at gen 2!
        timers.push(setTimeout(() => {
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r12b1:${mode}:${useStream}:g1sup`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_150,
              metadata: {
                supersededByFlightId: "flight-old",
              },
            },
          });
        }, 30));

        // At 80ms: authoritative gen 2 completes with "DONE2" — MUST resolve cleanly!
        timers.push(setTimeout(() => {
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r12b1:${mode}:${useStream}:g2done`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 2,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "completed",
              output: "DONE2",
              completedAt: 1_710_000_000_300,
            },
          });
        }, 80));

        let result;
        try {
          result = await waitPromise;
        } finally {
          for (const t of timers) clearTimeout(t);
        }

        expect(result.id).toBe("flight-local");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("DONE2");
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R12-B2 regression: explicit same-generation supersession target beats unrelated stale terminal flight", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const nodeId = `node_r12b2_${mode}_${useStream ? "sse" : "poll"}`;
        const live = startLiveSpineServer({ nodeId, mountMode: mode });
        live.kernel.writer.commitBatch([
          {
            op: "flight.put",
            idem: `r12b2:${mode}:${useStream}:old`,
            record: {
              id: "flight-old",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-old",
              targetAgentId: "agent-old",
              state: "completed",
              output: "STALE",
              completedAt: 1_710_000_000_100,
            },
          },
          {
            op: "flight.put",
            idem: `r12b2:${mode}:${useStream}:local`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_150,
              metadata: {
                supersededByFlightId: "flight-home",
              },
            },
          },
          {
            op: "flight.put",
            idem: `r12b2:${mode}:${useStream}:home_run`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              startedAt: 1_710_000_000_200,
            },
          },
        ]);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const updates: string[] = [];
        const handoffs: string[] = [];
        const timers: ReturnType<typeof setTimeout>[] = [];
        const waitPromise = waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
          onHandoff: (ev) => handoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
          onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
        });

        timers.push(setTimeout(() => {
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r12b2:${mode}:${useStream}:home_done`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "completed",
              output: "DONE1",
              completedAt: 1_710_000_000_300,
            },
          });
        }, 45));

        let result;
        try {
          result = await waitPromise;
        } finally {
          for (const t of timers) clearTimeout(t);
        }

        expect(result.id).toBe("flight-home");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("DONE1");
        expect(handoffs).toEqual(["flight-local->flight-home"]);
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);

        // Invocation-ID control agrees on flight-home ("DONE1"), never unrelated flight-old ("STALE")!
        const invRes = await waitForScoutFlight(live.baseUrl, "inv-task", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
        });
        expect(invRes.id).toBe("flight-home");
        expect(invRes.output).toBe("DONE1");
      }
    }
  });

  test("R12-B3 regression: invocation drift between GET and list never resurrects stale pre-list GET candidate", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";
        const nodeId = `node_r12b3_${mode}_${useStream ? "sse" : "poll"}`;
        let driftedBeforeList = false;

        const live = startLiveSpineServer({
          nodeId,
          mountMode: mode,
          extraHandler: (_req, url) => {
            if (
              !driftedBeforeList
              && url.pathname === `${prefix}/flight`
              && url.searchParams.get("invocationId") === "inv-task"
            ) {
              driftedBeforeList = true;
              // Reassign flight-local to inv-other right before authoritative list executes!
              live.kernel.writer.commit({
                op: "flight.put",
                idem: `r12b3:${mode}:${useStream}:drift`,
                record: {
                  id: "flight-local",
                  invocationId: "inv-other",
                  generation: 1,
                  requesterId: "operator",
                  targetActorId: "agent-local",
                  targetAgentId: "agent-local",
                  state: "running",
                  startedAt: 1_710_000_000_150,
                },
              });
            }
            return null;
          },
        });

        live.kernel.writer.commit({
          op: "flight.put",
          idem: `r12b3:${mode}:${useStream}:stale`,
          record: {
            id: "flight-local",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-local",
            targetAgentId: "agent-local",
            state: "completed",
            output: "STALE",
            completedAt: 1_710_000_000_100,
          },
        });

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const updates: string[] = [];
        let err: unknown;
        try {
          await waitForScoutFlight(live.baseUrl, "flight-local", {
            invocationId: "inv-task",
            useStream,
            timeoutSeconds: 0.2,
            pollIntervalMs: 20,
            onUpdate: (f) => updates.push(`${f.id}:${f.invocationId}:${f.output ?? ""}`),
          });
        } catch (caught) {
          err = caught;
        }

        expect(driftedBeforeList).toBe(true);
        expect(err).toBeDefined();
        if (useStream) {
          expect(err).toBeInstanceOf(ScoutFlightWaitError);
          expect((err as ScoutFlightWaitError).kind).toBe("timeout");
        } else {
          expect(err).toBeInstanceOf(SpineTransportError);
          expect((err as Error).message).toMatch(/invocationId.*inv-other.*does not match.*inv-task/i);
        }
        expect(updates).toEqual([]);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }

      // SSE recovery check: if a real inv-task peer later commits after flight-local drifted to inv-other, resolve it cleanly!
      {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";
        const nodeId = `node_r12b3_rec_${mode}`;
        let driftedBeforeList = false;
        const timers: ReturnType<typeof setTimeout>[] = [];
        const live = startLiveSpineServer({
          nodeId,
          mountMode: mode,
          extraHandler: (_req, url) => {
            if (
              !driftedBeforeList
              && url.pathname === `${prefix}/flight`
              && url.searchParams.get("invocationId") === "inv-task"
            ) {
              driftedBeforeList = true;
              live.kernel.writer.commit({
                op: "flight.put",
                idem: `r12b3:rec:${mode}:drift`,
                record: {
                  id: "flight-local",
                  invocationId: "inv-other",
                  generation: 1,
                  requesterId: "operator",
                  targetActorId: "agent-local",
                  targetAgentId: "agent-local",
                  state: "running",
                  startedAt: 1_710_000_000_150,
                },
              });
              timers.push(setTimeout(() => {
                live.kernel.writer.commit({
                  op: "flight.put",
                  idem: `r12b3:rec:${mode}:real`,
                  record: {
                    id: "flight-real",
                    invocationId: "inv-task",
                    generation: 2,
                    requesterId: "operator",
                    targetActorId: "agent-real",
                    targetAgentId: "agent-real",
                    state: "completed",
                    output: "REAL",
                    completedAt: 1_710_000_000_300,
                  },
                });
              }, 45));
            }
            return null;
          },
        });

        live.kernel.writer.commit({
          op: "flight.put",
          idem: `r12b3:rec:${mode}:stale`,
          record: {
            id: "flight-local",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-local",
            targetAgentId: "agent-local",
            state: "completed",
            output: "STALE",
            completedAt: 1_710_000_000_100,
          },
        });

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const updates: string[] = [];
        let res;
        try {
          res = await waitForScoutFlight(live.baseUrl, "flight-local", {
            invocationId: "inv-task",
            useStream: true,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
            onUpdate: (f) => updates.push(`${f.id}:${f.output ?? ""}`),
          });
        } finally {
          for (const t of timers) clearTimeout(t);
        }

        expect(driftedBeforeList).toBe(true);
        expect(res.id).toBe("flight-real");
        expect(res.output).toBe("REAL");
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R13-B1 regression: preferredIds follows only the requested successor chain, not unrelated supersession chains", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const nodeId = `node_r13b1_${mode}_${useStream ? "sse" : "poll"}`;
        const live = startLiveSpineServer({ nodeId, mountMode: mode });
        live.kernel.writer.commitBatch([
          {
            op: "flight.put",
            idem: `r13b1:${mode}:${useStream}:side`,
            record: {
              id: "flight-side",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-side",
              targetAgentId: "agent-side",
              state: "running",
              startedAt: 1_710_000_000_050,
              metadata: {
                supersededByFlightId: "flight-old",
              },
            },
          },
          {
            op: "flight.put",
            idem: `r13b1:${mode}:${useStream}:old`,
            record: {
              id: "flight-old",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-old",
              targetAgentId: "agent-old",
              state: "completed",
              output: "STALE",
              completedAt: 1_710_000_000_100,
            },
          },
          {
            op: "flight.put",
            idem: `r13b1:${mode}:${useStream}:local`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_150,
              metadata: {
                supersededByFlightId: "flight-home",
              },
            },
          },
          {
            op: "flight.put",
            idem: `r13b1:${mode}:${useStream}:home_run`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              startedAt: 1_710_000_000_200,
            },
          },
        ]);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const updates: string[] = [];
        const handoffs: string[] = [];
        const timers: ReturnType<typeof setTimeout>[] = [];
        const waitPromise = waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
          onHandoff: (ev) => handoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
          onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
        });

        timers.push(setTimeout(() => {
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r13b1:${mode}:${useStream}:home_done`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "completed",
              output: "DONE1",
              completedAt: 1_710_000_000_300,
            },
          });
        }, 45));

        let result;
        try {
          result = await waitPromise;
        } finally {
          for (const t of timers) clearTimeout(t);
        }

        expect(result.id).toBe("flight-home");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("DONE1");
        expect(handoffs).toEqual(["flight-local->flight-home"]);
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R13-B2 regression: awaiting an uncommitted explicit successor never substitutes an unrelated equal-generation terminal flight", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const nodeId = `node_r13b2_${mode}_${useStream ? "sse" : "poll"}`;
        const live = startLiveSpineServer({ nodeId, mountMode: mode });
        live.kernel.writer.commitBatch([
          {
            op: "flight.put",
            idem: `r13b2:${mode}:${useStream}:old`,
            record: {
              id: "flight-old",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-old",
              targetAgentId: "agent-old",
              state: "completed",
              output: "STALE",
              completedAt: 1_710_000_000_100,
            },
          },
          {
            op: "flight.put",
            idem: `r13b2:${mode}:${useStream}:local`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_150,
              metadata: {
                supersededByFlightId: "flight-home",
              },
            },
          },
        ]);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const updates: string[] = [];
        const handoffs: string[] = [];
        const timers: ReturnType<typeof setTimeout>[] = [];
        const waitPromise = waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
          onHandoff: (ev) => handoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
          onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
        });

        // At 20ms: emit another SSE update on unrelated flight-old before flight-home exists — MUST be ignored!
        timers.push(setTimeout(() => {
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r13b2:${mode}:${useStream}:old_again`,
            record: {
              id: "flight-old",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-old",
              targetAgentId: "agent-old",
              state: "completed",
              output: "STALE",
              summary: "stale-again",
              completedAt: 1_710_000_000_200,
            },
          });
        }, 20));

        // At 55ms: requested successor flight-home finally commits DONE1!
        timers.push(setTimeout(() => {
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r13b2:${mode}:${useStream}:home_done`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "completed",
              output: "DONE1",
              completedAt: 1_710_000_000_300,
            },
          });
        }, 55));

        let result;
        try {
          result = await waitPromise;
        } finally {
          for (const t of timers) clearTimeout(t);
        }

        expect(result.id).toBe("flight-home");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("DONE1");
        expect(handoffs).toEqual(["flight-local->flight-home"]);
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R13-B3 regression: findLatestInvocationFlight paginates across hasMore/nextBefore when target flight sits on page 2", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";
        const nodeId = `node_r13b3_${mode}_${useStream ? "sse" : "poll"}`;
        const live = startLiveSpineServer({ nodeId, mountMode: mode });

        const batch: Array<Parameters<typeof live.kernel.writer.commit>[0]> = [];
        // Seed 23 higher-sorting same-generation flights (`flight-zz-*`) so `flight-00-home` genuinely lands on page 2 (beyond limit=20)!
        for (let i = 1; i <= 23; i += 1) {
          const id = `flight-zz-${String(i).padStart(2, "0")}`;
          batch.push({
            op: "flight.put",
            idem: `r13b3:${mode}:${useStream}:stale:${i}`,
            record: {
              id,
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-old",
              targetAgentId: "agent-old",
              state: "completed",
              output: "STALE",
              completedAt: 1_710_000_000_000 + i,
            },
          });
        }
        batch.push({
          op: "flight.put",
          idem: `r13b3:${mode}:${useStream}:local`,
          record: {
            id: "flight-local",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-local",
            targetAgentId: "agent-local",
            state: "running",
            startedAt: 1_710_000_000_500,
            metadata: {
              supersededByFlightId: "flight-00-home",
            },
          },
        });
        batch.push({
          op: "flight.put",
          idem: `r13b3:${mode}:${useStream}:home`,
          record: {
            id: "flight-00-home",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-home",
            targetAgentId: "agent-home",
            state: "completed",
            output: "DONE1",
            completedAt: 1_710_000_000_600,
          },
        });
        live.kernel.writer.commitBatch(batch);

        // Explicitly verify flight-00-home is ABSENT from page 1 and PRESENT on page 2!
        const verifyClient = createSpineClient({
          baseUrl: mode === "primary" ? live.baseUrl : `${live.baseUrl}/spine`,
        });
        const page1 = await verifyClient.list<Record<string, unknown>>("flight", {
          filter: { invocationId: "inv-task" },
          limit: 20,
        });
        expect(page1.hasMore).toBe(true);
        expect(page1.items.some((item) => item.id === "flight-00-home")).toBe(false);
        const page2 = await verifyClient.list<Record<string, unknown>>("flight", {
          filter: { invocationId: "inv-task" },
          limit: 20,
          before: page1.nextBefore,
        });
        expect(page2.items.some((item) => item.id === "flight-00-home")).toBe(true);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const updates: string[] = [];
        const handoffs: string[] = [];
        const result = await waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
          onHandoff: (ev) => handoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
          onUpdate: (f) => updates.push(`${f.id}:${f.output ?? ""}`),
        });

        expect(result.id).toBe("flight-00-home");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("DONE1");
        expect(handoffs).toEqual(["flight-local->flight-00-home"]);
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.filter((p) => p.startsWith(`GET ${prefix}/flight?`)).length).toBeGreaterThanOrEqual(2);
        expect(live.seenPaths.some((p) => p.includes("/changes/stream") || p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R14-B1 regression: adopted flight stays preferred at equal generation even when an unrelated flight has a later completedAt", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const nodeId = `node_r14b1_${mode}_${useStream ? "sse" : "poll"}`;
        const live = startLiveSpineServer({ nodeId, mountMode: mode });
        live.kernel.writer.commitBatch([
          {
            op: "flight.put",
            idem: `r14b1:${mode}:${useStream}:side`,
            record: {
              id: "flight-side",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-side",
              targetAgentId: "agent-side",
              state: "running",
              startedAt: 1_710_000_000_050,
              metadata: {
                supersededByFlightId: "flight-old",
              },
            },
          },
          {
            op: "flight.put",
            idem: `r14b1:${mode}:${useStream}:old`,
            record: {
              id: "flight-old",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-old",
              targetAgentId: "agent-old",
              state: "completed",
              output: "STALE",
              // Later completedAt than flight-home's eventual completion!
              completedAt: 1_710_000_999_999,
            },
          },
          {
            op: "flight.put",
            idem: `r14b1:${mode}:${useStream}:local`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_100,
              metadata: {
                supersededByFlightId: "flight-home",
              },
            },
          },
          {
            op: "flight.put",
            idem: `r14b1:${mode}:${useStream}:home_run`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              startedAt: 1_710_000_000_150,
            },
          },
        ]);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const updates: string[] = [];
        const handoffs: string[] = [];
        const timers: ReturnType<typeof setTimeout>[] = [];
        const waitPromise = waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
          onHandoff: (ev) => handoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
          onUpdate: (f) => updates.push(`${f.id}:${f.state}:${f.output ?? ""}`),
        });

        timers.push(setTimeout(() => {
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r14b1:${mode}:${useStream}:home_done`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "completed",
              output: "DONE1",
              // Earlier completedAt than unrelated flight-old!
              completedAt: 1_710_000_000_200,
            },
          });
        }, 45));

        let result;
        try {
          result = await waitPromise;
        } finally {
          for (const t of timers) clearTimeout(t);
        }

        expect(result.id).toBe("flight-home");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("DONE1");
        expect(handoffs).toEqual(["flight-local->flight-home"]);
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R14-B2 regression: authoritative list successor mapping overrides stale pre-list GET supersession target", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";
        const nodeId = `node_r14b2_${mode}_${useStream ? "sse" : "poll"}`;
        let rewroteBeforeList = false;

        const live = startLiveSpineServer({
          nodeId,
          mountMode: mode,
          extraHandler: (_req, url) => {
            if (
              !rewroteBeforeList
              && url.pathname === `${prefix}/flight`
              && url.searchParams.get("invocationId") === "inv-task"
            ) {
              rewroteBeforeList = true;
              // Rewrite flight-local's successor from flight-old -> flight-home right before list runs!
              live.kernel.writer.commit({
                op: "flight.put",
                idem: `r14b2:${mode}:${useStream}:rewrite`,
                record: {
                  id: "flight-local",
                  invocationId: "inv-task",
                  generation: 1,
                  requesterId: "operator",
                  targetActorId: "agent-local",
                  targetAgentId: "agent-local",
                  state: "running",
                  startedAt: 1_710_000_000_150,
                  metadata: {
                    supersededByFlightId: "flight-home",
                  },
                },
              });
            }
            return null;
          },
        });

        live.kernel.writer.commitBatch([
          {
            op: "flight.put",
            idem: `r14b2:${mode}:${useStream}:old`,
            record: {
              id: "flight-old",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-old",
              targetAgentId: "agent-old",
              state: "completed",
              output: "STALE",
              completedAt: 1_710_000_000_100,
            },
          },
          {
            op: "flight.put",
            idem: `r14b2:${mode}:${useStream}:local_stale_target`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_120,
              metadata: {
                supersededByFlightId: "flight-old",
              },
            },
          },
          {
            op: "flight.put",
            idem: `r14b2:${mode}:${useStream}:home_done`,
            record: {
              id: "flight-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "completed",
              output: "DONE1",
              completedAt: 1_710_000_000_200,
            },
          },
        ]);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const updates: string[] = [];
        const handoffs: string[] = [];
        const result = await waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
          onHandoff: (ev) => handoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
          onUpdate: (f) => updates.push(`${f.id}:${f.output ?? ""}`),
        });

        expect(rewroteBeforeList).toBe(true);
        expect(result.id).toBe("flight-home");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("DONE1");
        expect(handoffs).toEqual(["flight-local->flight-home"]);
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R14-B3 regression: multi-page invocation list restarts on concurrent seq drift so SSE never skips updates and never settles torn page-1 stale records", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";

        // Repro A: page 1 has running flight-zz-home, DONE1 commits between page 1 and page 2 -> resolves DONE1 cleanly (never misses update on SSE)!
        {
          const nodeId = `node_r14b3_a_${mode}_${useStream ? "sse" : "poll"}`;
          let injectedBetweenPages = false;
          const live = startLiveSpineServer({
            nodeId,
            mountMode: mode,
            extraHandler: (_req, url) => {
              if (
                !injectedBetweenPages
                && url.pathname === `${prefix}/flight`
                && url.searchParams.get("invocationId") === "inv-task"
                && url.searchParams.has("before")
              ) {
                injectedBetweenPages = true;
                live.kernel.writer.commit({
                  op: "flight.put",
                  idem: `r14b3:a:${mode}:${useStream}:home_done`,
                  record: {
                    id: "flight-zz-home",
                    invocationId: "inv-task",
                    generation: 1,
                    requesterId: "operator",
                    targetActorId: "agent-home",
                    targetAgentId: "agent-home",
                    state: "completed",
                    output: "DONE1",
                    completedAt: 1_710_000_000_900,
                  },
                });
              }
              return null;
            },
          });

          const batch: Array<Parameters<typeof live.kernel.writer.commit>[0]> = [];
          for (let i = 1; i <= 22; i += 1) {
            batch.push({
              op: "flight.put",
              idem: `r14b3:a:${mode}:${useStream}:pad:${i}`,
              record: {
                id: `flight-aa-${String(i).padStart(2, "0")}`,
                invocationId: "inv-task",
                generation: 1,
                requesterId: "operator",
                targetActorId: "agent-pad",
                targetAgentId: "agent-pad",
                state: "running",
                startedAt: 1_710_000_000_000 + i,
              },
            });
          }
          batch.push({
            op: "flight.put",
            idem: `r14b3:a:${mode}:${useStream}:home_run`,
            record: {
              id: "flight-zz-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              startedAt: 1_710_000_000_500,
            },
          });
          live.kernel.writer.commitBatch(batch);

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const result = await waitForScoutFlight(live.baseUrl, "flight-zz-home", {
            useStream,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
          });

          expect(injectedBetweenPages).toBe(true);
          expect(result.id).toBe("flight-zz-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("DONE1");
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
        }

        // Repro B: page 1 has gen-1 flight-zz-home:STALE, gen-2 flight-zz-home:DONE2 commits between page 1 and page 2 -> resolves DONE2 with 0 STALE updates!
        {
          const nodeId = `node_r14b3_b_${mode}_${useStream ? "sse" : "poll"}`;
          let injectedBetweenPages = false;
          const live = startLiveSpineServer({
            nodeId,
            mountMode: mode,
            extraHandler: (_req, url) => {
              if (
                !injectedBetweenPages
                && url.pathname === `${prefix}/flight`
                && url.searchParams.get("invocationId") === "inv-task"
                && url.searchParams.has("before")
              ) {
                injectedBetweenPages = true;
                live.kernel.writer.commit({
                  op: "flight.put",
                  idem: `r14b3:b:${mode}:${useStream}:home_g2done`,
                  record: {
                    id: "flight-zz-home",
                    invocationId: "inv-task",
                    generation: 2,
                    requesterId: "operator",
                    targetActorId: "agent-home",
                    targetAgentId: "agent-home",
                    state: "completed",
                    output: "DONE2",
                    completedAt: 1_710_000_000_900,
                  },
                });
              }
              return null;
            },
          });

          const batch: Array<Parameters<typeof live.kernel.writer.commit>[0]> = [];
          for (let i = 1; i <= 22; i += 1) {
            batch.push({
              op: "flight.put",
              idem: `r14b3:b:${mode}:${useStream}:pad:${i}`,
              record: {
                id: `flight-aa-${String(i).padStart(2, "0")}`,
                invocationId: "inv-task",
                generation: 1,
                requesterId: "operator",
                targetActorId: "agent-pad",
                targetAgentId: "agent-pad",
                state: "running",
                startedAt: 1_710_000_000_000 + i,
              },
            });
          }
          batch.push({
            op: "flight.put",
            idem: `r14b3:b:${mode}:${useStream}:home_g1stale`,
            record: {
              id: "flight-zz-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "completed",
              output: "STALE",
              completedAt: 1_710_000_000_500,
            },
          });
          live.kernel.writer.commitBatch(batch);

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const updates: string[] = [];
          const result = await waitForScoutFlight(live.baseUrl, "flight-zz-home", {
            useStream,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
            onUpdate: (f) => updates.push(`${f.id}:${f.output ?? ""}`),
          });

          expect(injectedBetweenPages).toBe(true);
          expect(result.id).toBe("flight-zz-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("DONE2");
          expect(updates.some((u) => u.includes("STALE"))).toBe(false);
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
        }
      }
    }
  });

  test("R15-B1 regression: multi-page snapshot exhaustion schedules backoff re-reconciliation in bootstrap and SSE (never parks SSE forever)", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      const prefix = mode === "primary" ? "/v1" : "/spine/v1";

      for (const useStream of [true, false]) {
        // Repro A (early): commit DONE2 on attempt 1 + 4 unrelated writes on attempts 2..5, then stop -> resolves DONE2!
        {
          const nodeId = `node_r15b1_a_${mode}_${useStream ? "sse" : "poll"}`;
          let page2Calls = 0;
          const live = startLiveSpineServer({
            nodeId,
            mountMode: mode,
            extraHandler: (_req, url) => {
              if (
                url.pathname === `${prefix}/flight`
                && url.searchParams.get("invocationId") === "inv-task"
                && url.searchParams.has("before")
              ) {
                page2Calls += 1;
                if (page2Calls === 1) {
                  live.kernel.writer.commit({
                    op: "flight.put",
                    idem: `r15b1:a:${mode}:${useStream}:home_done2`,
                    record: {
                      id: "flight-zz-home",
                      invocationId: "inv-task",
                      generation: 2,
                      requesterId: "operator",
                      targetActorId: "agent-home",
                      targetAgentId: "agent-home",
                      state: "completed",
                      output: "DONE2",
                      completedAt: 1_710_000_000_900,
                    },
                  });
                } else if (page2Calls <= 5) {
                  live.kernel.writer.commit({
                    op: "flight.put",
                    idem: `r15b1:a:${mode}:${useStream}:noise:${page2Calls}`,
                    record: {
                      id: `flight-noise-${page2Calls}`,
                      invocationId: `inv-noise-${page2Calls}`,
                      generation: 1,
                      requesterId: "operator",
                      targetActorId: "agent-noise",
                      targetAgentId: "agent-noise",
                      state: "running",
                      startedAt: 1_710_000_001_000 + page2Calls,
                    },
                  });
                }
              }
              return null;
            },
          });

          const batch: Array<Parameters<typeof live.kernel.writer.commit>[0]> = [];
          for (let i = 1; i <= 22; i += 1) {
            batch.push({
              op: "flight.put",
              idem: `r15b1:a:${mode}:${useStream}:pad:${i}`,
              record: {
                id: `flight-aa-${String(i).padStart(2, "0")}`,
                invocationId: "inv-task",
                generation: 1,
                requesterId: "operator",
                targetActorId: "agent-pad",
                targetAgentId: "agent-pad",
                state: "running",
                startedAt: 1_710_000_000_000 + i,
              },
            });
          }
          batch.push({
            op: "flight.put",
            idem: `r15b1:a:${mode}:${useStream}:home_run`,
            record: {
              id: "flight-zz-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "running",
              startedAt: 1_710_000_000_500,
            },
          });
          live.kernel.writer.commitBatch(batch);

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const result = await waitForScoutFlight(live.baseUrl, "flight-zz-home", {
            useStream,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
          });

          expect(page2Calls).toBeGreaterThanOrEqual(6);
          expect(result.id).toBe("flight-zz-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("DONE2");
          expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
        }

        // Repro B (idle): already-terminal DONE1 + 5 unrelated writes on attempts 1..5, then stop -> resolves DONE1!
        {
          const nodeId = `node_r15b1_b_${mode}_${useStream ? "sse" : "poll"}`;
          let page2Calls = 0;
          const live = startLiveSpineServer({
            nodeId,
            mountMode: mode,
            extraHandler: (_req, url) => {
              if (
                url.pathname === `${prefix}/flight`
                && url.searchParams.get("invocationId") === "inv-task"
                && url.searchParams.has("before")
              ) {
                page2Calls += 1;
                if (page2Calls <= 5) {
                  live.kernel.writer.commit({
                    op: "flight.put",
                    idem: `r15b1:b:${mode}:${useStream}:noise:${page2Calls}`,
                    record: {
                      id: `flight-noise-${page2Calls}`,
                      invocationId: `inv-noise-${page2Calls}`,
                      generation: 1,
                      requesterId: "operator",
                      targetActorId: "agent-noise",
                      targetAgentId: "agent-noise",
                      state: "running",
                      startedAt: 1_710_000_001_000 + page2Calls,
                    },
                  });
                }
              }
              return null;
            },
          });

          const batch: Array<Parameters<typeof live.kernel.writer.commit>[0]> = [];
          for (let i = 1; i <= 22; i += 1) {
            batch.push({
              op: "flight.put",
              idem: `r15b1:b:${mode}:${useStream}:pad:${i}`,
              record: {
                id: `flight-aa-${String(i).padStart(2, "0")}`,
                invocationId: "inv-task",
                generation: 1,
                requesterId: "operator",
                targetActorId: "agent-pad",
                targetAgentId: "agent-pad",
                state: "running",
                startedAt: 1_710_000_000_000 + i,
              },
            });
          }
          batch.push({
            op: "flight.put",
            idem: `r15b1:b:${mode}:${useStream}:home_done1`,
            record: {
              id: "flight-zz-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "completed",
              output: "DONE1",
              completedAt: 1_710_000_000_500,
            },
          });
          live.kernel.writer.commitBatch(batch);

          process.env.OPENSCOUT_SPINE_MODE = mode;
          live.seenPaths.length = 0;

          const result = await waitForScoutFlight(live.baseUrl, "flight-zz-home", {
            useStream,
            timeoutSeconds: 2,
            pollIntervalMs: 20,
          });

          expect(page2Calls).toBeGreaterThanOrEqual(6);
          expect(result.id).toBe("flight-zz-home");
          expect(result.state).toBe("completed");
          expect(result.output).toBe("DONE1");
          expect(live.seenPaths.some((p) => p.includes("/changes/stream") || p.includes("/v1/snapshot"))).toBe(false);
        }
      }

      // Repro C (SSE exhaustion): bootstrap succeeds -> SSE receives DONE1 -> 5 unrelated writes exhaust SSE reconciliation -> backoff re-reconciliation resolves DONE1!
      {
        const nodeId = `node_r15b1_c_${mode}`;
        let sseEntered = false;
        let ssePage2Calls = 0;
        const timers: ReturnType<typeof setTimeout>[] = [];
        const live = startLiveSpineServer({
          nodeId,
          mountMode: mode,
          extraHandler: (_req, url) => {
            if (url.pathname === `${prefix}/changes/stream`) {
              sseEntered = true;
            }
            if (
              sseEntered
              && url.pathname === `${prefix}/flight`
              && url.searchParams.get("invocationId") === "inv-task"
              && url.searchParams.has("before")
            ) {
              ssePage2Calls += 1;
              if (ssePage2Calls <= 5) {
                live.kernel.writer.commit({
                  op: "flight.put",
                  idem: `r15b1:c:${mode}:noise:${ssePage2Calls}`,
                  record: {
                    id: `flight-noise-${ssePage2Calls}`,
                    invocationId: `inv-noise-${ssePage2Calls}`,
                    generation: 1,
                    requesterId: "operator",
                    targetActorId: "agent-noise",
                    targetAgentId: "agent-noise",
                    state: "running",
                    startedAt: 1_710_000_002_000 + ssePage2Calls,
                  },
                });
              }
            }
            return null;
          },
        });

        const batch: Array<Parameters<typeof live.kernel.writer.commit>[0]> = [];
        for (let i = 1; i <= 22; i += 1) {
          batch.push({
            op: "flight.put",
            idem: `r15b1:c:${mode}:pad:${i}`,
            record: {
              id: `flight-aa-${String(i).padStart(2, "0")}`,
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-pad",
              targetAgentId: "agent-pad",
              state: "running",
              startedAt: 1_710_000_000_000 + i,
            },
          });
        }
        batch.push({
          op: "flight.put",
          idem: `r15b1:c:${mode}:home_run`,
          record: {
            id: "flight-zz-home",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-home",
            targetAgentId: "agent-home",
            state: "running",
            startedAt: 1_710_000_000_500,
          },
        });
        live.kernel.writer.commitBatch(batch);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const waitPromise = waitForScoutFlight(live.baseUrl, "flight-zz-home", {
          useStream: true,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
        });

        timers.push(setTimeout(() => {
          live.kernel.writer.commit({
            op: "flight.put",
            idem: `r15b1:c:${mode}:home_done1`,
            record: {
              id: "flight-zz-home",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-home",
              targetAgentId: "agent-home",
              state: "completed",
              output: "DONE1",
              completedAt: 1_710_000_000_900,
            },
          });
        }, 30));

        let result;
        try {
          result = await waitPromise;
        } finally {
          for (const t of timers) clearTimeout(t);
        }

        expect(sseEntered).toBe(true);
        expect(ssePage2Calls).toBeGreaterThanOrEqual(6);
        expect(result.id).toBe("flight-zz-home");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("DONE1");
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R15-B2 regression: generation-aware same-ID acceptance adopts gen-2 completion replacing gen-1 superseded GET", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";
        const nodeId = `node_r15b2_${mode}_${useStream ? "sse" : "poll"}`;
        let upgradedBeforeList = false;

        const live = startLiveSpineServer({
          nodeId,
          mountMode: mode,
          extraHandler: (_req, url) => {
            if (
              !upgradedBeforeList
              && url.pathname === `${prefix}/flight`
              && url.searchParams.get("invocationId") === "inv-task"
            ) {
              upgradedBeforeList = true;
              // Replace gen-1 superseded flight-local with gen-2 completed DONE2 (no supersession metadata)!
              live.kernel.writer.commit({
                op: "flight.put",
                idem: `r15b2:${mode}:${useStream}:g2done`,
                record: {
                  id: "flight-local",
                  invocationId: "inv-task",
                  generation: 2,
                  requesterId: "operator",
                  targetActorId: "agent-local",
                  targetAgentId: "agent-local",
                  state: "completed",
                  output: "DONE2",
                  completedAt: 1_710_000_000_300,
                },
              });
            }
            return null;
          },
        });

        live.kernel.writer.commitBatch([
          {
            op: "flight.put",
            idem: `r15b2:${mode}:${useStream}:old`,
            record: {
              id: "flight-old",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-old",
              targetAgentId: "agent-old",
              state: "completed",
              output: "STALE",
              completedAt: 1_710_000_000_100,
            },
          },
          {
            op: "flight.put",
            idem: `r15b2:${mode}:${useStream}:local_g1sup`,
            record: {
              id: "flight-local",
              invocationId: "inv-task",
              generation: 1,
              requesterId: "operator",
              targetActorId: "agent-local",
              targetAgentId: "agent-local",
              state: "running",
              startedAt: 1_710_000_000_150,
              metadata: {
                supersededByFlightId: "flight-old",
              },
            },
          },
        ]);

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const updates: string[] = [];
        const result = await waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
          onUpdate: (f) => updates.push(`${f.id}:${f.output ?? ""}`),
        });

        expect(upgradedBeforeList).toBe(true);
        expect(result.id).toBe("flight-local");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("DONE2");
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R16-B1 regression: obsolete lower-generation preferredTarget is discarded once currentFloor advances", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      for (const useStream of [true, false]) {
        const prefix = mode === "primary" ? "/v1" : "/spine/v1";
        const nodeId = `node_r16b1_${mode}_${useStream ? "sse" : "poll"}`;
        let upgradedBeforeList = false;

        const live = startLiveSpineServer({
          nodeId,
          mountMode: mode,
          extraHandler: (_req, url) => {
            if (
              !upgradedBeforeList
              && url.pathname === `${prefix}/flight`
              && url.searchParams.get("invocationId") === "inv-task"
            ) {
              upgradedBeforeList = true;
              // Advance both flight-old (stale gen-2 with later completedAt) and flight-local (gen-2 DONE2) before list!
              live.kernel.writer.commitBatch([
                {
                  op: "flight.put",
                  idem: `r16b1:${mode}:${useStream}:old_g2stale`,
                  record: {
                    id: "flight-old",
                    invocationId: "inv-task",
                    generation: 2,
                    requesterId: "operator",
                    targetActorId: "agent-old",
                    targetAgentId: "agent-old",
                    state: "completed",
                    output: "STALE",
                    completedAt: 1_710_000_999_999,
                  },
                },
                {
                  op: "flight.put",
                  idem: `r16b1:${mode}:${useStream}:local_g2done`,
                  record: {
                    id: "flight-local",
                    invocationId: "inv-task",
                    generation: 2,
                    requesterId: "operator",
                    targetActorId: "agent-local",
                    targetAgentId: "agent-local",
                    state: "completed",
                    output: "DONE2",
                    completedAt: 1_710_000_000_300,
                  },
                },
              ]);
            }
            return null;
          },
        });

        live.kernel.writer.commit({
          op: "flight.put",
          idem: `r16b1:${mode}:${useStream}:local_g1sup`,
          record: {
            id: "flight-local",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-local",
            targetAgentId: "agent-local",
            state: "running",
            startedAt: 1_710_000_000_100,
            metadata: {
              supersededByFlightId: "flight-old",
            },
          },
        });

        process.env.OPENSCOUT_SPINE_MODE = mode;
        live.seenPaths.length = 0;

        const updates: string[] = [];
        const result = await waitForScoutFlight(live.baseUrl, "flight-local", {
          useStream,
          timeoutSeconds: 2,
          pollIntervalMs: 20,
          onUpdate: (f) => updates.push(`${f.id}:${f.output ?? ""}`),
        });

        expect(upgradedBeforeList).toBe(true);
        expect(result.id).toBe("flight-local");
        expect(result.state).toBe("completed");
        expect(result.output).toBe("DONE2");
        expect(updates.some((u) => u.includes("STALE"))).toBe(false);
        expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      }
    }
  });

  test("R16-B2 regression: SSE retargeting of an intermediate flight on the awaited supersession chain triggers reconciliation", async () => {
    isolateOpenScoutEnv();

    for (const mode of ["primary", "shadow"] as const) {
      const nodeId = `node_r16b2_${mode}`;
      const live = startLiveSpineServer({ nodeId, mountMode: mode });
      live.kernel.writer.commitBatch([
        {
          op: "flight.put",
          idem: `r16b2:${mode}:local`,
          record: {
            id: "flight-local",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-local",
            targetAgentId: "agent-local",
            state: "running",
            startedAt: 1_710_000_000_100,
            metadata: {
              supersededByFlightId: "flight-mid",
            },
          },
        },
        {
          op: "flight.put",
          idem: `r16b2:${mode}:mid_missing`,
          record: {
            id: "flight-mid",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-mid",
            targetAgentId: "agent-mid",
            state: "running",
            startedAt: 1_710_000_000_150,
            metadata: {
              supersededByFlightId: "flight-missing",
            },
          },
        },
        {
          op: "flight.put",
          idem: `r16b2:${mode}:new_done`,
          record: {
            id: "flight-new",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-new",
            targetAgentId: "agent-new",
            state: "completed",
            output: "DONE1",
            completedAt: 1_710_000_000_200,
          },
        },
      ]);

      process.env.OPENSCOUT_SPINE_MODE = mode;
      live.seenPaths.length = 0;

      const handoffs: string[] = [];
      const timers: ReturnType<typeof setTimeout>[] = [];
      const waitPromise = waitForScoutFlight(live.baseUrl, "flight-local", {
        useStream: true,
        timeoutSeconds: 2,
        pollIntervalMs: 20,
        onHandoff: (ev) => handoffs.push(`${ev.fromFlightId}->${ev.toFlightId}`),
      });

      // At 35ms: retarget intermediate flight-mid from flight-missing -> flight-new over SSE!
      timers.push(setTimeout(() => {
        live.kernel.writer.commit({
          op: "flight.put",
          idem: `r16b2:${mode}:mid_retarget`,
          record: {
            id: "flight-mid",
            invocationId: "inv-task",
            generation: 1,
            requesterId: "operator",
            targetActorId: "agent-mid",
            targetAgentId: "agent-mid",
            state: "running",
            startedAt: 1_710_000_000_250,
            metadata: {
              supersededByFlightId: "flight-new",
            },
          },
        });
      }, 35));

      let result;
      try {
        result = await waitPromise;
      } finally {
        for (const t of timers) clearTimeout(t);
      }

      expect(result.id).toBe("flight-new");
      expect(result.state).toBe("completed");
      expect(result.output).toBe("DONE1");
      expect(handoffs).toEqual(["flight-local->flight-new"]);
      expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
    }
  });

  test("conversations scope over UDS scales past SOMAXCONN (320 conversations, 640 messages, 334 invocations) with bounded global pagination and 0 ECONNREFUSED", async () => {
    isolateOpenScoutEnv();

    const conversationCount = 320;
    const now = Date.now();

    for (const mode of ["primary", "shadow"] as const) {
      const nodeId = `node_scale_uds_${mode}`;
      const live = startLiveSpineServer({ nodeId, mountMode: mode });

      const batch: Array<Parameters<typeof live.kernel.writer.commit>[0]> = [
        {
          op: "node.put",
          idem: `scale:${mode}:node`,
          record: {
            id: nodeId,
            meshId: "mesh-scale",
            name: "scale-box",
            advertiseScope: "local",
            registeredAt: now - 10_000,
          },
        },
        {
          op: "actor.put",
          idem: `scale:${mode}:operator`,
          record: {
            id: "operator",
            kind: "person",
            displayName: "Operator",
            handle: "operator",
          },
        },
        {
          op: "actor.put",
          idem: `scale:${mode}:agent`,
          record: {
            id: "agent-alpha",
            kind: "agent",
            displayName: "Agent Alpha",
            handle: "alpha",
            agentClass: "general",
            authorityNodeId: nodeId,
            homeNodeId: nodeId,
            capabilities: ["chat", "invoke"],
            wakePolicy: "on_demand",
          },
        },
      ];

      for (let i = 1; i <= conversationCount; i += 1) {
        const convId = `conv-${String(i).padStart(3, "0")}`;
        batch.push({
          op: "conversation.put",
          idem: `scale:${mode}:conv:${i}`,
          record: {
            id: convId,
            kind: "direct",
            title: `Conversation ${i}`,
            visibility: "workspace",
            shareMode: "local",
            authorityNodeId: nodeId,
            participantIds: ["operator", "agent-alpha"],
            updatedAt: now - (conversationCount - i),
          },
        });
        for (let m = 1; m <= 2; m += 1) {
          batch.push({
            op: "message.post",
            idem: `scale:${mode}:msg:${i}:${m}`,
            record: {
              id: `msg-${String(i).padStart(3, "0")}-${m}`,
              conversationId: convId,
              actorId: m === 1 ? "operator" : "agent-alpha",
              originNodeId: nodeId,
              class: "agent",
              body: `Message ${m} in ${convId}`,
              visibility: "workspace",
              policy: "durable",
              createdAt: now - 1000 + m,
            },
          });
        }
        // Seed 15 invocations on conv-001 (with an active running flight on the oldest inv-001-01)
        // to prove newest-12 per-conversation cap + active-flight retention match legacy parity.
        const invCount = i === 1 ? 15 : 1;
        for (let k = 1; k <= invCount; k += 1) {
          const invId = `inv-${String(i).padStart(3, "0")}-${String(k).padStart(2, "0")}`;
          const fltId = `flt-${String(i).padStart(3, "0")}-${String(k).padStart(2, "0")}`;
          const isOldestActive = i === 1 && k === 1;
          batch.push({
            op: "invocation.create",
            idem: `scale:${mode}:inv:${i}:${k}`,
            record: {
              id: invId,
              requesterId: "operator",
              requesterNodeId: nodeId,
              targetActorId: "agent-alpha",
              targetAgentId: "agent-alpha",
              action: "consult",
              task: `Task ${invId}`,
              conversationId: convId,
              ensureAwake: true,
              stream: false,
              createdAt: now - 5000 + k * 10,
            },
          });
          batch.push({
            op: "flight.put",
            idem: `scale:${mode}:flt:${i}:${k}`,
            record: {
              id: fltId,
              invocationId: invId,
              requesterId: "operator",
              targetActorId: "agent-alpha",
              targetAgentId: "agent-alpha",
              state: isOldestActive ? "running" : "completed",
              startedAt: now - 5000 + k * 10,
              ...(isOldestActive ? {} : { completedAt: now - 4900 + k * 10, output: `done-${invId}` }),
            },
          });
        }
      }
      live.kernel.writer.commitBatch(batch);

      process.env.OPENSCOUT_SPINE_MODE = mode;
      process.env.OPENSCOUT_BROKER_PORT = String(live.port);
      process.env.OPENSCOUT_BROKER_SOCKET_PATH = live.socketPath;
      live.seenPaths.length = 0;
      live.seenTransports.length = 0;

      const res = await loadScoutBrokerContextResult(live.baseUrl, { scope: "conversations" });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(Object.keys(res.context.snapshot.conversations).length).toBe(conversationCount);
        expect(Object.keys(res.context.snapshot.messages).length).toBe(conversationCount * 2);
        // 319 conversations * 1 + conv-001 (newest 12 + oldest active inv-001-01 = 13) = 332 invocations & 332 flights
        expect(Object.keys(res.context.snapshot.invocations).length).toBe(332);
        expect(res.context.snapshot.invocations["inv-001-01"]).toBeDefined();
        expect(res.context.snapshot.invocations["inv-001-02"]).toBeUndefined();
        expect(res.context.snapshot.invocations["inv-001-03"]).toBeUndefined();
        expect(res.context.snapshot.invocations["inv-001-04"]).toBeDefined();
        expect(res.context.snapshot.invocations["inv-001-15"]).toBeDefined();
        expect(Object.keys(res.context.snapshot.flights).length).toBe(332);
        expect(res.context.snapshot.flights["flt-001-01"]?.state).toBe("running");
      }

      // All requests routed over UDS, 0 /v1/snapshot, and far fewer total requests than 320 * 2!
      expect(live.seenTransports.length).toBeGreaterThan(0);
      expect(live.seenTransports.every((t) => t === "uds")).toBe(true);
      expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
      expect(live.seenPaths.length).toBeLessThan(30);
    }
  });

  test("unread timestamped participant member rows stay excluded from readCursors while explicit read cursors are preserved", async () => {
    isolateOpenScoutEnv();

    const nodeId = "node_unread_ts_members";
    const live = startLiveSpineServer({ nodeId, mountMode: "primary" });
    const mirror = live.kernel.createShadowMirror({ idemPrefix: "unread-ts-members" });

    const ts = Date.now() - 500;
    const entries: BrokerJournalEntry[] = [
      {
        kind: "node.upsert",
        node: {
          id: nodeId,
          meshId: "mesh-unread",
          name: "unread-box",
          advertiseScope: "local",
          registeredAt: ts,
        },
      },
      {
        kind: "actor.upsert",
        actor: {
          id: "operator",
          kind: "person",
          displayName: "Operator",
          handle: "operator",
        },
      },
      {
        kind: "agent.upsert",
        agent: {
          id: "agent-alpha",
          kind: "agent",
          displayName: "Agent Alpha",
          handle: "alpha",
          definitionId: "alpha",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "on_demand",
          homeNodeId: nodeId,
          authorityNodeId: nodeId,
          advertiseScope: "local",
        },
      },
      // Timestamped conversation causes shadow.ts to stamp updatedAt onto unread member rows!
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv-ts-unread",
          kind: "direct",
          title: "Unread Timestamped",
          visibility: "workspace",
          shareMode: "local",
          authorityNodeId: nodeId,
          participantIds: ["operator", "agent-alpha"],
          updatedAt: ts,
        } as BrokerJournalEntry extends { kind: "conversation.upsert"; conversation: infer C } ? C : never,
      },
    ];
    mirror.mirrorEntries(entries);

    process.env.OPENSCOUT_SPINE_MODE = "primary";
    const res1 = await loadScoutBrokerContextResult(live.baseUrl, { scope: "conversations" });
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect(res1.context.snapshot.conversations["conv-ts-unread"]).toBeDefined();
      expect(res1.context.snapshot.readCursors).toEqual({});
    }

    // Explicit read cursor with lastReadAt > 0 and lastReadSeq: 0 MUST still be preserved.
    mirror.mirrorEntries([
      {
        kind: "conversation.read_cursor.upsert",
        cursor: {
          conversationId: "conv-ts-unread",
          actorId: "operator",
          lastReadAt: ts + 10,
          lastReadSeq: 0,
          updatedAt: ts + 10,
        },
      },
    ]);
    const res2 = await loadScoutBrokerContextResult(live.baseUrl, { scope: "conversations" });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(Object.keys(res2.context.snapshot.readCursors)).toEqual(["conv-ts-unread\u0000operator"]);
      expect(res2.context.snapshot.readCursors["conv-ts-unread\u0000operator"]?.lastReadAt).toBe(ts + 10);
      expect(res2.context.snapshot.readCursors["conv-ts-unread\u0000operator"]?.lastReadSeq).toBe(0);
    }
  });

  test("messageLimit: 0 returns immediately with 0 message list calls even on >16 conversations", async () => {
    isolateOpenScoutEnv();

    const nodeId = "node_msg_limit_zero";
    const live = startLiveSpineServer({ nodeId, mountMode: "primary" });
    const now = Date.now();
    const batch: Array<Parameters<typeof live.kernel.writer.commit>[0]> = [
      {
        op: "node.put",
        idem: "mlz:node",
        record: {
          id: nodeId,
          meshId: "mesh-mlz",
          name: "mlz-box",
          advertiseScope: "local",
          registeredAt: now - 10_000,
        },
      },
      {
        op: "actor.put",
        idem: "mlz:op",
        record: {
          id: "operator",
          kind: "person",
          displayName: "Operator",
          handle: "operator",
        },
      },
    ];
    for (let i = 1; i <= 17; i += 1) {
      const convId = `conv-mlz-${String(i).padStart(2, "0")}`;
      batch.push({
        op: "conversation.put",
        idem: `mlz:conv:${i}`,
        record: {
          id: convId,
          kind: "direct",
          title: `MLZ ${i}`,
          visibility: "workspace",
          shareMode: "local",
          authorityNodeId: nodeId,
          participantIds: ["operator"],
          updatedAt: now - 100 + i,
        },
      });
      batch.push({
        op: "message.post",
        idem: `mlz:msg:${i}`,
        record: {
          id: `msg-mlz-${i}`,
          conversationId: convId,
          actorId: "operator",
          originNodeId: nodeId,
          class: "agent",
          body: `Body ${i}`,
          visibility: "workspace",
          policy: "durable",
          createdAt: now - 50 + i,
        },
      });
    }
    live.kernel.writer.commitBatch(batch);

    const client = createSpineClient({ baseUrl: live.baseUrl });
    for (const scope of ["conversations", undefined] as const) {
      live.seenPaths.length = 0;
      const ctx = await loadSpineScopedContext(client, scope, { messageLimit: 0 });
      expect(Object.keys(ctx.snapshot.conversations)).toHaveLength(17);
      expect(Object.keys(ctx.snapshot.messages)).toHaveLength(0);
      expect(live.seenPaths.some((p) => p.includes("/v1/message"))).toBe(false);
    }
  });
});

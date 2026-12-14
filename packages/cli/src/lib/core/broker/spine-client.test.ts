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
  openSpineKernel,
  resolveMountedSpinePath,
  type SpineKernel,
} from "@openscout/runtime/spine";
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

    // 2. HTTP: scope="agents" -> only head, node, actor (current local agents only).
    live.seenPaths.length = 0;
    const agentsRes = await loadScoutBrokerContextResult(live.baseUrl, { scope: "agents" });
    expect(agentsRes.ok).toBe(true);
    if (agentsRes.ok) {
      expect(Object.keys(agentsRes.context.snapshot.agents)).toEqual(["agent-alpha"]);
    }
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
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

    live.seenPaths.length = 0;
    const completed = await waitForScoutFlight(live.baseUrl, "flt-done", { timeoutSeconds: 2 });
    expect(completed.state).toBe("completed");
    expect(completed.output).toBe("already finished");
    expect(live.seenPaths).toEqual(["GET /v1/flight/flt-done"]);
    expect(live.seenPaths.some((p) => p.includes("/changes/stream") || p.includes("/snapshot"))).toBe(false);

    live.seenPaths.length = 0;
    let failureErr: unknown;
    try {
      await waitForScoutFlight(live.baseUrl, "flt-fail", { timeoutSeconds: 2 });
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

  test("B1 regression: explicit remote or custom-port OPENSCOUT_BROKER_URL never redirects onto OPENSCOUT_BROKER_SOCKET_PATH", async () => {
    isolateOpenScoutEnv();
    const livePrimary = startLiveSpineServer({ nodeId: "node_b1_primary", mountMode: "primary" });
    const liveShadow = startLiveSpineServer({ nodeId: "node_b1_shadow", mountMode: "shadow" });
    seedFixtureTopology(livePrimary.kernel, "node_b1_primary");
    seedFixtureTopology(liveShadow.kernel, "node_b1_shadow");

    // 1. Remote HTTPS OPENSCOUT_BROKER_URL + live local OPENSCOUT_BROKER_SOCKET_PATH -> MUST stay on HTTP (never UDS)
    for (const mode of ["primary", "shadow"] as const) {
      process.env.OPENSCOUT_SPINE_MODE = mode;
      process.env.OPENSCOUT_BROKER_SOCKET_PATH = livePrimary.socketPath;
      process.env.OPENSCOUT_BROKER_URL = "https://remote.example.test";
      delete process.env.OPENSCOUT_BROKER_PORT;

      const remoteClient = createCliSpineClient("https://remote.example.test", { mode });
      expect(remoteClient.transport.socketPath).toBeUndefined();
      expect(remoteClient.transport.baseUrl).toBe(
        mode === "shadow" ? "https://remote.example.test/spine" : "https://remote.example.test",
      );
    }

    // 2. Custom ephemeral-port loopback OPENSCOUT_BROKER_URL + live local OPENSCOUT_BROKER_SOCKET_PATH
    //    (while local daemon brokerPort remains default 43110) -> MUST use HTTP, NOT UDS!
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
  });

  test("B2 regression: exactFlight + invocationId revalidates invocationId on 404 legacy fallback while keeping non-exact handoff", async () => {
    isolateOpenScoutEnv();
    process.env.OPENSCOUT_SPINE_MODE = "primary";

    // Case 1: exactFlight: true + invocationId: "inv-x", Spine 404 -> legacy returns mismatched invocationId "other" -> MUST reject!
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
      }),
    ).rejects.toThrow(/invocationId.*does not match/i);

    // Case 2: non-exact handoff over 404 legacy fallback with matching invocationId -> succeeds!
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
    });
    expect(handedOff.id).toBe("flt-h2");
    expect(handedOff.invocationId).toBe("inv-h");
    expect(handedOff.output).toBe("legacy-handoff-ok");
  });

  test("B3 regression: identity, agents, and conversations scopes match legacy runtime projections identically", async () => {
    isolateOpenScoutEnv();
    const nodeId = "node_b3_local";
    const live = startLiveSpineServer({ nodeId, mountMode: "primary" });
    seedFixtureTopology(live.kernel, nodeId);

    const now = 1_710_000_000_000;
    live.kernel.writer.commitBatch([
      {
        op: "actor.put",
        idem: "b3:remote",
        record: {
          id: "agent-remote",
          kind: "agent",
          displayName: "Remote Agent",
          definitionId: "remote",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "on_demand",
          homeNodeId: "node_peer_2",
          authorityNodeId: "node_peer_2",
          advertiseScope: "mesh",
        },
      },
      {
        op: "actor.put",
        idem: "b3:retired",
        record: {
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
        op: "actor.put",
        idem: "b3:stale",
        record: {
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
        op: "endpoint.put",
        idem: "b3:ep:stale",
        record: {
          id: "ep-stale-1",
          actorId: "agent-stale",
          agentId: "agent-stale",
          nodeId,
          harness: "claude",
          transport: "local_socket",
          state: "offline",
          metadata: { staleLocalRegistration: true },
          updatedAt: now,
        },
      },
    ]);

    const client = createCliSpineClient(live.baseUrl, { mode: "primary", socketPath: null });
    const full = await loadSpineScopedContext(client, undefined, { baseUrl: live.baseUrl });

    // 1. identity scope parity against queryRuntimeIdentitySnapshot
    const spineIdentity = await loadSpineScopedContext(client, "identity", { baseUrl: live.baseUrl });
    const expectedIdentity = queryRuntimeIdentitySnapshot(full.snapshot);
    expect(Object.keys(spineIdentity.snapshot.nodes).sort()).toEqual(Object.keys(expectedIdentity.nodes).sort());
    expect(Object.keys(spineIdentity.snapshot.agents).sort()).toEqual(Object.keys(expectedIdentity.agents).sort());
    expect(Object.keys(spineIdentity.snapshot.agents).sort()).toEqual(["agent-alpha", "agent-remote"]);
    expect(Object.keys(spineIdentity.snapshot.actors).sort()).toEqual(Object.keys(expectedIdentity.actors).sort());
    expect(Object.keys(spineIdentity.snapshot.actors).sort()).toEqual(["agent-alpha", "agent-remote", "operator"]);
    expect(Object.keys(spineIdentity.snapshot.endpoints)).toEqual([]);

    // 2. agents scope parity against legacy currentLocalAgentRecords (local, non-stale, non-retired only)
    const spineAgents = await loadSpineScopedContext(client, "agents", { baseUrl: live.baseUrl });
    expect(Object.keys(spineAgents.snapshot.agents)).toEqual(["agent-alpha"]);
    expect(Object.keys(spineAgents.snapshot.nodes)).toEqual([]);
    expect(Object.keys(spineAgents.snapshot.actors)).toEqual([]);
    expect(Object.keys(spineAgents.snapshot.endpoints)).toEqual([]);

    // 3. conversations scope parity against queryRuntimeRegistrySnapshot(full, { scope: "conversations" })
    const spineConversations = await loadSpineScopedContext(client, "conversations", { baseUrl: live.baseUrl });
    const expectedConversations = queryRuntimeRegistrySnapshot(full.snapshot, { scope: "conversations" });
    expect(Object.keys(spineConversations.snapshot.conversations).sort()).toEqual(
      Object.keys(expectedConversations.conversations).sort(),
    );
    expect(Object.keys(spineConversations.snapshot.messages).sort()).toEqual(
      Object.keys(expectedConversations.messages).sort(),
    );
    expect(Object.keys(spineConversations.snapshot.invocations).sort()).toEqual(
      Object.keys(expectedConversations.invocations).sort(),
    );
    expect(Object.keys(spineConversations.snapshot.flights).sort()).toEqual(
      Object.keys(expectedConversations.flights).sort(),
    );
    expect(Object.keys(spineConversations.snapshot.endpoints).sort()).toEqual(
      Object.keys(expectedConversations.endpoints).sort(),
    );
    expect(Object.keys(spineConversations.snapshot.agents).sort()).toEqual(
      Object.keys(expectedConversations.agents).sort(),
    );
    expect(Object.keys(spineConversations.snapshot.actors).sort()).toEqual(
      Object.keys(expectedConversations.actors).sort(),
    );
    expect(spineConversations.snapshot.messages["msg-1"]?.body).toBe("Hello Alpha");
    expect(spineConversations.snapshot.invocations["inv-1"]?.id).toBe("inv-1");
    expect(live.seenPaths.some((p) => p.includes("/v1/snapshot"))).toBe(false);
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
});

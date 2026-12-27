import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { probeSharedMcpHealth } from "@openscout/runtime/extensions";
import { resolveLocalMcpProfile } from "../local-tool-profile.ts";
import { startSharedScoutMcpServer, type SharedMcpServerHandle } from "./shared-http.ts";
import type { PeerIdentity } from "./peer-process.ts";
import {
  profileRequiresStdioOnlyTools,
  resolveSharedMcpBridgeTarget,
  runStdioToSharedHttpBridge,
} from "./stdio-http-bridge.ts";

function stubIdentity(overrides: Partial<PeerIdentity> = {}): (pid: number) => Promise<PeerIdentity> {
  return async (pid) => ({
    pid,
    harnessPid: pid,
    harness: "antigravity",
    processName: "scout",
    sessionId: "conv-test-1",
    cwd: "/tmp",
    env: { HOME: "/tmp", PATH: process.env.PATH ?? "" },
    ...overrides,
  });
}

function createLineCollector(stream: PassThrough) {
  const frames: Array<Record<string, unknown>> = [];
  let buffer = "";
  const waiters: Array<() => void> = [];
  stream.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        frames.push(JSON.parse(line) as Record<string, unknown>);
      }
      nl = buffer.indexOf("\n");
    }
    for (const notify of waiters.splice(0)) notify();
  });
  return {
    frames,
    waitFor: async (predicate: (items: Array<Record<string, unknown>>) => boolean, timeoutMs = 4_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(frames)) {
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for bridge frame. Saw: ${JSON.stringify(frames)}`);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 25);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

describe("resolveSharedMcpBridgeTarget", () => {
  test("returns target when shared MCP is on and /health matches the requested profile", async () => {
    const target = await resolveSharedMcpBridgeTarget({
      profile: resolveLocalMcpProfile("default"),
      env: {},
      cwd: "/tmp/repo",
      readOptIn: () => ({
        url: "http://127.0.0.1:43115/mcp",
        port: 43115,
        profile: "default",
        enabledAt: 1,
        state: "on",
      }),
      resolveSupportDirectory: () => "/tmp/state",
      probeHealth: async (port) => ({
        reachable: true,
        ok: true,
        version: "0.11.2",
        profile: "default",
        pid: 1234,
        startedAt: "2026-12-23T00:00:00.000Z",
        connections: 2,
        status: 200,
        error: null,
      }),
    });
    expect(target).toEqual({
      url: "http://127.0.0.1:43115/mcp",
      healthUrl: "http://127.0.0.1:43115/health",
      port: 43115,
      profile: "default",
      version: "0.11.2",
    });
  });

  test("falls back to direct stdio on --direct-stdio, profile mismatch, stdio-only board tools, or context-root override", async () => {
    const healthy = async () => ({
      reachable: true,
      ok: true,
      version: "0.11.2",
      profile: "default",
      pid: 100,
      startedAt: "2026-12-23T00:00:00.000Z",
      connections: 0,
      status: 200,
      error: null,
    });
    const optIn = () => ({ url: "http://127.0.0.1:43115/mcp", port: 43115, enabledAt: 1, state: "on" as const });

    expect(profileRequiresStdioOnlyTools(resolveLocalMcpProfile("full"))).toBe(true);
    expect(profileRequiresStdioOnlyTools(resolveLocalMcpProfile("default"))).toBe(false);

    expect(await resolveSharedMcpBridgeTarget({
      profile: resolveLocalMcpProfile("default"),
      env: {},
      directStdio: true,
      readOptIn: optIn,
      resolveSupportDirectory: () => "/tmp",
      probeHealth: healthy,
    })).toBeNull();

    expect(await resolveSharedMcpBridgeTarget({
      profile: resolveLocalMcpProfile("lean"),
      env: {},
      readOptIn: optIn,
      resolveSupportDirectory: () => "/tmp",
      probeHealth: healthy,
    })).toBeNull();

    expect(await resolveSharedMcpBridgeTarget({
      profile: resolveLocalMcpProfile("full"),
      env: {},
      readOptIn: optIn,
      resolveSupportDirectory: () => "/tmp",
      probeHealth: healthy,
    })).toBeNull();

    expect(await resolveSharedMcpBridgeTarget({
      profile: resolveLocalMcpProfile("default"),
      env: {},
      cwd: "/tmp/a",
      explicitContextRoot: "/tmp/b",
      readOptIn: optIn,
      resolveSupportDirectory: () => "/tmp",
      probeHealth: healthy,
    })).toBeNull();
  });
});

describe("sessions that name a runtime", () => {
  const resolveFor = (env: NodeJS.ProcessEnv) => resolveSharedMcpBridgeTarget({
    profile: resolveLocalMcpProfile("default"),
    env,
    readOptIn: () => ({ url: "http://127.0.0.1:43115/mcp", port: 43115, enabledAt: 1, state: "on" }),
    resolveSupportDirectory: () => "/tmp",
    probeHealth: async () => ({
      reachable: true, ok: true, version: "0.11.2", profile: "default", pid: 100,
      startedAt: null, connections: 0, status: 200, error: null,
    }),
  });

  test("uses direct stdio for another runtime and the bridge for this one", async () => {
    const local = new URL(resolveScoutBrokerUrl({}));
    const port = Number(local.port);
    expect(await resolveFor({ OPENSCOUT_BROKER_URL: `http://127.0.0.1:${port + 1}` })).toBeNull();
    expect(await resolveFor({ OPENSCOUT_BROKER_URL: "https://runtime.example.test:43110" })).toBeNull();
    expect(await resolveFor({ OPENSCOUT_BROKER_URL: `http://localhost:${port}` })).not.toBeNull();
  });
});

describe("shared MCP /health and evergreen stdio bridge reconnect", () => {
  const handles: SharedMcpServerHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.stop();
    }
  });

  test("shared HTTP server exposes loopback-only /health with version, profile, pid, and connections", async () => {
    const server = startSharedScoutMcpServer({
      profile: resolveLocalMcpProfile("lean"),
      resolveIdentity: stubIdentity(),
      log: () => {},
    });
    handles.push(server);

    const health = await probeSharedMcpHealth(server.port, 2_000);
    expect(health.reachable).toBe(true);
    expect(health.ok).toBe(true);
    expect(health.profile).toBe("lean");
    expect(typeof health.version).toBe("string");
    expect(health.pid).toBe(process.pid);
    expect(health.connections).toBe(0);

    const foreign = await fetch(`http://127.0.0.1:${server.port}/health`, {
      headers: { origin: "https://evil.example" },
    });
    expect(foreign.status).toBe(403);
  });

  test("transparently re-initializes and emits list_changed notifications when the shared MCP daemon restarts", async () => {
    const first = startSharedScoutMcpServer({
      profile: resolveLocalMcpProfile("lean"),
      resolveIdentity: stubIdentity(),
      log: () => {},
    });
    handles.push(first);
    const port = first.port;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const collector = createLineCollector(stdout);

    const bridgeDone = runStdioToSharedHttpBridge({
      url: first.url,
      healthUrl: `http://127.0.0.1:${port}/health`,
      input: stdin,
      output: stdout,
      enableNotificationStream: false,
      reconnectTimeoutMs: 3_000,
      reconnectBackoffMs: [20, 40, 80],
      log: () => {},
    });

    stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-ide", version: "1.0" } },
    })}\n`);
    await collector.waitFor((items) => items.some((frame) => frame.id === 1));
    const initFrame = collector.frames.find((frame) => frame.id === 1)!;
    expect((initFrame.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe("openscout");

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    await collector.waitFor((items) => items.some((frame) => frame.id === 2));
    expect(Array.isArray((collector.frames.find((f) => f.id === 2)?.result as { tools?: unknown[] })?.tools)).toBe(true);

    // Simulate a live daemon restart on the exact same port.
    await first.stop();
    handles.pop();
    const second = startSharedScoutMcpServer({
      port,
      profile: resolveLocalMcpProfile("lean"),
      resolveIdentity: stubIdentity(),
      log: () => {},
    });
    handles.push(second);

    // Next request hits the new daemon with the old Mcp-Session-Id (404),
    // triggers transparent reconnect + list_changed notifications, and succeeds.
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })}\n`);
    await collector.waitFor((items) => items.some((frame) => frame.id === 3));

    expect(collector.frames.some((frame) => frame.method === "notifications/tools/list_changed")).toBe(true);
    expect(collector.frames.some((frame) => frame.method === "notifications/resources/list_changed")).toBe(true);
    const listAfterRestart = collector.frames.find((frame) => frame.id === 3)!;
    expect(Array.isArray((listAfterRestart.result as { tools?: unknown[] })?.tools)).toBe(true);

    stdin.end();
    const summary = await bridgeDone;
    expect(summary.reconnects).toBe(1);
    expect(typeof summary.lastDaemonVersion).toBe("string");
  });

  test("returns JSON-RPC -32001 instead of double-executing a tools/call after a mid-flight transport drop", async () => {
    let toolCalls = 0;
    let initCalls = 0;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        return Response.json({ ok: true, version: "0.11.3" });
      }
      if (init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown; method?: string };
      if (body.method === "initialize") {
        initCalls += 1;
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "openscout", version: initCalls === 1 ? "0.11.2" : "0.11.3" } },
          },
          { headers: { "mcp-session-id": `sess-${initCalls}` } },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/call") {
        toolCalls += 1;
        throw new Error("socket hang up");
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
    }) as unknown as typeof fetch;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const collector = createLineCollector(stdout);

    const bridgeDone = runStdioToSharedHttpBridge({
      url: "http://127.0.0.1:43115/mcp",
      input: stdin,
      output: stdout,
      fetchImpl: mockFetch,
      enableNotificationStream: false,
      reconnectTimeoutMs: 1_000,
      reconnectBackoffMs: [10],
      log: () => {},
    });

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`);
    await collector.waitFor((items) => items.some((f) => f.id === 1));
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ask", arguments: {} } })}\n`);
    await collector.waitFor((items) => items.some((f) => f.id === 2));

    expect(toolCalls).toBe(1);
    const errFrame = collector.frames.find((f) => f.id === 2)!;
    expect((errFrame.error as { code?: number })?.code).toBe(-32001);

    stdin.end();
    const summary = await bridgeDone;
    expect(summary.reconnects).toBe(1);
    expect(summary.lastDaemonVersion).toBe("0.11.3");
  });

  test("recovers on the next request instead of wedging on -32000 after a slow restart timeout", async () => {
    let daemonOnline = true;
    let initCalls = 0;
    let currentSession = "sess-1";
    let headerlessNonInitSeen = 0;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        if (!daemonOnline) throw new Error("ECONNREFUSED");
        return Response.json({ ok: true, version: "0.12.0" });
      }
      if (init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      const headers = new Headers(init?.headers);
      const sid = headers.get("mcp-session-id");
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown; method?: string };
      if (body.method === "initialize") {
        if (!daemonOnline) throw new Error("ECONNREFUSED");
        initCalls += 1;
        currentSession = `sess-${initCalls}`;
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "openscout", version: "0.12.0" } },
          },
          { headers: { "mcp-session-id": currentSession } },
        );
      }
      if (!sid) {
        headerlessNonInitSeen += 1;
        return Response.json(
          { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: Server not initialized" }, id: null },
          { status: 400 },
        );
      }
      if (!daemonOnline) throw new Error("ECONNREFUSED");
      if (sid !== currentSession) {
        return new Response("unknown session", { status: 404 });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "whoami" }] } });
    }) as unknown as typeof fetch;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const collector = createLineCollector(stdout);

    const bridgeDone = runStdioToSharedHttpBridge({
      url: "http://127.0.0.1:43115/mcp",
      input: stdin,
      output: stdout,
      fetchImpl: mockFetch,
      enableNotificationStream: false,
      reconnectTimeoutMs: 60,
      reconnectBackoffMs: [15],
      log: () => {},
    });

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`);
    await collector.waitFor((items) => items.some((f) => f.id === 1));
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    // Daemon goes down long enough for reconnectSession() to time out, leaving sessionId=null.
    daemonOnline = false;
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    await collector.waitFor((items) => items.some((f) => f.id === 2));
    expect((collector.frames.find((f) => f.id === 2)?.error as { code?: number })?.code).toBe(-32001);

    // Daemon comes back; subsequent call must lazily reconnect instead of hitting HTTP 400 -32000.
    daemonOnline = true;
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })}\n`);
    await collector.waitFor((items) => items.some((f) => f.id === 3));
    const recoveredFrame = collector.frames.find((f) => f.id === 3)!;
    expect(recoveredFrame.error).toBeUndefined();
    expect(Array.isArray((recoveredFrame.result as { tools?: unknown[] })?.tools)).toBe(true);
    expect(headerlessNonInitSeen).toBe(0);

    stdin.end();
    const summary = await bridgeDone;
    expect(summary.reconnects).toBe(1);
  });

  test("serializes concurrent calls across a restart without sending headerless requests", async () => {
    let initCalls = 0;
    let currentSession = "sess-1";
    let headerlessCount = 0;
    let firstListDropped = false;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        await Bun.sleep(25);
        return Response.json({ ok: true, version: "0.12.0" });
      }
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const headers = new Headers(init?.headers);
      const sid = headers.get("mcp-session-id");
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown; method?: string };
      if (body.method === "initialize") {
        initCalls += 1;
        currentSession = `sess-${initCalls}`;
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "openscout", version: "0.12.0" } },
          },
          { headers: { "mcp-session-id": currentSession } },
        );
      }
      if (!sid) {
        headerlessCount += 1;
        return Response.json(
          { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: Server not initialized" }, id: null },
          { status: 400 },
        );
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (!firstListDropped && sid === "sess-1") {
        firstListDropped = true;
        currentSession = "sess-expired";
        return new Response("unknown session", { status: 404 });
      }
      if (sid !== currentSession) return new Response("unknown session", { status: 404 });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { ok: true } });
    }) as unknown as typeof fetch;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const collector = createLineCollector(stdout);

    const bridgeDone = runStdioToSharedHttpBridge({
      url: "http://127.0.0.1:43115/mcp",
      input: stdin,
      output: stdout,
      fetchImpl: mockFetch,
      enableNotificationStream: false,
      reconnectTimeoutMs: 1_000,
      reconnectBackoffMs: [10],
      log: () => {},
    });

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`);
    await collector.waitFor((items) => items.some((f) => f.id === 1));
    // Fire two concurrent requests right as the session expires.
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping", params: {} })}\n`);
    await collector.waitFor((items) => items.some((f) => f.id === 2) && items.some((f) => f.id === 3));

    expect(collector.frames.find((f) => f.id === 2)?.error).toBeUndefined();
    expect(collector.frames.find((f) => f.id === 3)?.error).toBeUndefined();
    expect(headerlessCount).toBe(0);

    stdin.end();
    const summary = await bridgeDone;
    expect(summary.reconnects).toBe(1);
  });
});

import { required } from "../../lib/shared/errors.ts";
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MeshRelayServerTransport,
  classifyTerminalCliBridgeClose,
  shouldUseModernMcpRoute,
  startScoutMeshMcpBridge,
  meshBridgeTokenFilePath,
  parseBridgeBoundEnvelope,
  readKeychainSecret,
  readMode0600TokenFile,
  resolveBridgeTokenFromConfig,
  resolveBridgeWebSocketUrl,
  type McpWorkerBoundEnvelope,
} from "./mesh-bridge.ts";

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { configurable: true, enumerable: true, value: platform });
  const restore = () => {
    if (previous) Object.defineProperty(process, "platform", previous);
  };
  try {
    const result = run();
    if (result instanceof Promise) return result.finally(restore) as T;
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function collectingTransport(): { transport: MeshRelayServerTransport; emitted: McpWorkerBoundEnvelope[] } {
  const transport = new MeshRelayServerTransport();
  const emitted: McpWorkerBoundEnvelope[] = [];
  transport.bindEmitter((envelope) => emitted.push(envelope));
  return { transport, emitted };
}

test("bridge envelope parser rejects foreign frames", () => {
  expect(parseBridgeBoundEnvelope("not json")).toBeNull();
  expect(parseBridgeBoundEnvelope(JSON.stringify({ v: 2, kind: "mcp_request", id: "a" }))).toBeNull();
  expect(parseBridgeBoundEnvelope(JSON.stringify({ v: 1, kind: "mcp_response", id: "a" }))).toBeNull();
  expect(parseBridgeBoundEnvelope(JSON.stringify({ v: 1, kind: "mcp_request", id: "a", payload: "{}" })))
    .toEqual({ v: 1, kind: "mcp_request", id: "a", payload: "{}" });
});

test("requests are correlated back to their relay envelope id", async () => {
  const { transport, emitted } = collectingTransport();
  const seen: unknown[] = [];
  transport.onmessage = (message) => seen.push(message);

  transport.deliver({
    v: 1,
    kind: "mcp_request",
    id: "env-1",
    payload: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "whoami" } }),
  });
  expect(seen).toHaveLength(1);
  expect(emitted).toHaveLength(0);

  await transport.send({ jsonrpc: "2.0", id: 7, result: { ok: true } });
  expect(emitted).toEqual([
    {
      v: 1,
      kind: "mcp_response",
      id: "env-1",
      payload: JSON.stringify({ jsonrpc: "2.0", id: 7, result: { ok: true } }),
    },
  ]);
});

test("notifications are accepted immediately", () => {
  const { transport, emitted } = collectingTransport();
  transport.onmessage = () => {};

  transport.deliver({
    v: 1,
    kind: "mcp_request",
    id: "env-2",
    payload: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  expect(emitted).toEqual([{ v: 1, kind: "mcp_accepted", id: "env-2" }]);
});

test("invalid payloads produce mcp_error envelopes", () => {
  const { transport, emitted } = collectingTransport();
  transport.deliver({ v: 1, kind: "mcp_request", id: "env-3", payload: "{broken" });
  expect(emitted).toEqual([
    { v: 1, kind: "mcp_error", id: "env-3", status: 400, message: "invalid JSON-RPC payload" },
  ]);
});

test("cancel drops the correlation so a late response is not emitted", async () => {
  const { transport, emitted } = collectingTransport();
  transport.onmessage = () => {};

  transport.deliver({
    v: 1,
    kind: "mcp_request",
    id: "env-4",
    payload: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "whoami" } }),
  });
  transport.deliver({ v: 1, kind: "mcp_cancel", id: "env-4" });

  await transport.send({ jsonrpc: "2.0", id: 9, result: {} });
  expect(emitted).toEqual([]);
});

test("server-initiated notifications are forwarded as mcp_notify envelopes", async () => {
  const { transport, emitted } = collectingTransport();
  await transport.send({ jsonrpc: "2.0", method: "notifications/scout/reply", params: { status: "completed" } });
  expect(emitted).toHaveLength(1);
  expect(emitted[0]?.kind).toBe("mcp_notify");
  expect(JSON.parse(emitted[0]?.payload ?? "{}")).toEqual({
    jsonrpc: "2.0",
    method: "notifications/scout/reply",
    params: { status: "completed" },
  });
});

test("bridge websocket url derives from the relay url and never carries the token", () => {
  expect(resolveBridgeWebSocketUrl("https://mesh.oscout.net/v1/mcp"))
    .toBe("wss://mesh.oscout.net/v1/mcp/bridge");
  expect(resolveBridgeWebSocketUrl("http://localhost:8787/v1/mcp?node=mini"))
    .toBe("ws://localhost:8787/v1/mcp/bridge?node=mini");
  expect(resolveBridgeWebSocketUrl("wss://mesh.oscout.net/v1/mcp/bridge?access_token=leak"))
    .toBe("wss://mesh.oscout.net/v1/mcp/bridge");
});

test("readMode0600TokenFile reads a mode-0600 file and rejects a loose file or symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "openscout-mesh-token-mode-"));
  const tokenPath = join(root, "owned.token");
  writeFileSync(tokenPath, "file-token\n", { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  const loosePath = join(root, "loose.token");
  writeFileSync(loosePath, "loose-token\n", { mode: 0o644 });
  chmodSync(loosePath, 0o644);
  symlinkSync(tokenPath, join(root, "linked.token"));
  try {
    expect(readMode0600TokenFile(tokenPath)).toBe("file-token");
    expect(readMode0600TokenFile(loosePath)).toBeNull();
    expect(readMode0600TokenFile(join(root, "linked.token"))).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("linux reads a mode-0600 mesh-bridge token file and does not call security", () => {
  const root = mkdtempSync(join(tmpdir(), "openscout-mesh-token-"));
  const tokenPath = meshBridgeTokenFilePath(root);
  writeFileSync(tokenPath, "file-token\n", { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  const loosePath = join(root, "loose.token");
  writeFileSync(loosePath, "loose-token\n", { mode: 0o644 });
  chmodSync(loosePath, 0o644);
  symlinkSync(tokenPath, join(root, "linked.token"));
  try {
    withPlatform("linux", () => {
      let spawned = false;
      expect(readKeychainSecret("OPENSCOUT_MCP_BRIDGE_TOKEN", () => {
        spawned = true;
        throw new Error("security spawned");
      })).toBeNull();
      expect(spawned).toBe(false);
      expect(resolveBridgeTokenFromConfig(
        { relayUrl: "https://mcp.oscout.net", tokenKeychainService: "OPENSCOUT_MCP_BRIDGE_TOKEN" },
        { supportDirectory: root },
      )).toBe("file-token");
      expect(resolveBridgeTokenFromConfig(
        { relayUrl: "https://mcp.oscout.net", tokenFile: loosePath },
      )).toBeNull();
      expect(readMode0600TokenFile(join(root, "linked.token"))).toBeNull();
      expect(resolveBridgeTokenFromConfig({
        relayUrl: "https://mcp.oscout.net",
        token: " inline ",
        tokenFile: tokenPath,
      })).toBe("inline");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("darwin keychain lookup keeps the security command and ignores the token file", () => {
  const root = mkdtempSync(join(tmpdir(), "openscout-mesh-token-darwin-"));
  const tokenPath = meshBridgeTokenFilePath(root);
  writeFileSync(tokenPath, "file-token\n", { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  try {
    withPlatform("darwin", () => {
      const commands: string[][] = [];
      expect(readKeychainSecret("OPENSCOUT_MCP_BRIDGE_TOKEN", (command) => {
        commands.push(command);
        return { exitCode: 0, stdout: Buffer.from("keychain-token\n") };
      })).toBe("keychain-token");
      expect(commands).toEqual([[
        "security",
        "find-generic-password",
        "-s",
        "OPENSCOUT_MCP_BRIDGE_TOKEN",
        "-w",
      ]]);
      expect(resolveBridgeTokenFromConfig({
        relayUrl: "https://mcp.oscout.net",
        token: " inline ",
        tokenKeychainService: "OPENSCOUT_MCP_BRIDGE_TOKEN",
        tokenFile: tokenPath,
      })).toBe("inline");
      expect(resolveBridgeTokenFromConfig({
        relayUrl: "https://mcp.oscout.net",
        tokenFile: tokenPath,
      }, { supportDirectory: root })).toBeNull();
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("modern bridge routing is gated and legacy or unversioned clients stay legacy", () => {
  for (const protocol of ["2026-07-28", "2026-10-01", "2027-01-01"]) {
    expect(shouldUseModernMcpRoute(protocol, false)).toBe(false);
    expect(shouldUseModernMcpRoute(protocol, true)).toBe(true);
  }
  for (const protocol of [undefined, "", "2024-11-05", "2025-03-26"]) {
    expect(shouldUseModernMcpRoute(protocol, false)).toBe(false);
    expect(shouldUseModernMcpRoute(protocol, true)).toBe(false);
  }
});

test("newer protocol requests use the legacy server when Events is disabled", async () => {
  const { promise: response, resolve: finish } = Promise.withResolvers<McpWorkerBoundEnvelope>();
  const relay = Bun.serve({
    port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname === "/v1/mcp/bridge" && server.upgrade(request)) return;
      return new Response(null, { status: 404 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({
          v: 1, kind: "mcp_request", id: "modern-disabled",
          headers: { "mcp-protocol-version": "2026-10-01" },
          payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } }),
        }));
      },
      message(_ws, data) {
        const envelope = JSON.parse(String(data));
        if (envelope.id === "modern-disabled") finish(envelope);
      },
    },
  });
  const bridge = await startScoutMeshMcpBridge({
    relayUrl: `http://127.0.0.1:${relay.port}/v1/mcp`, token: "test", senderId: "agent:test",
    currentDirectory: process.cwd(), toolNames: [],
    env: { OPENSCOUT_MCP_EVENTS: "0", OPENSCOUT_BROKER_URL: `http://127.0.0.1:${relay.port}` },
  });
  try {
    const result = await response;
    expect(result.kind).toBe("mcp_response");
    expect(JSON.parse(required(result.payload, "result")).result.serverInfo).toBeDefined();
  } finally { await bridge.close(); relay.stop(true); }
});

test("inventory uses an authenticated, fixed read and never relays local account fields", async () => {
  const { BRIDGE_INVENTORY_PATH, HOST_INVENTORY_SCHEMA, mcpCatalogStamp } = await import("@openscout/protocol");
  const catalog = await mcpCatalogStamp();
  const principal = { kind: "oauth", id: "test", node: "default", ownerKey: "owner", agentId: "helper" };
  const sent: unknown[] = [];
  const frames: McpWorkerBoundEnvelope[] = [];
  const relay = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/mcp/bridge" && server.upgrade(request)) return;
      if (path !== BRIDGE_INVENTORY_PATH) return new Response(null, { status: 404 });
      sent.push([request.method, await request.json()]);
      return Response.json({
        schema: HOST_INVENTORY_SCHEMA, summary: { identity: "consistent", catalog, login: "omit" },
        nextAction: null, paths: ["omit"],
      });
    },
    websocket: {
      open(ws) {
        const query = { v: 1, kind: "bridge_inventory", agent: "helper" };
        ws.send(JSON.stringify({ ...query, id: "untrusted" }));
        ws.send(JSON.stringify({ ...query, id: "allowed", principal }));
      },
      message(_ws, data) { frames.push(JSON.parse(String(data))); },
    },
  });
  const bridge = await startScoutMeshMcpBridge({
    relayUrl: relay.url.origin + "/v1/mcp", token: "fixture", senderId: "fallback",
    currentDirectory: process.cwd(), toolNames: [], env: { OPENSCOUT_BROKER_URL: relay.url.origin },
  });
  try {
    for (let i = 0; i < 100 && frames.length < 2; i++) await Bun.sleep(10);
    expect(frames[0]).toMatchObject({ id: "untrusted", status: 403 });
    expect(sent).toEqual([["POST", { principal }]]);
    expect(JSON.parse(required(frames[1].payload, "frames"))).toMatchObject({ bridgeKind: "cli", inventory: { schema: HOST_INVENTORY_SCHEMA } });
    expect(JSON.stringify(frames)).not.toContain("omit");
  } finally { await bridge.close(); relay.stop(true); }
});

test("bridge framing is byte-bounded and rejects non-inventory fields", () => {
  const inventory = { v: 1, kind: "bridge_inventory", id: "one", agent: "helper" };
  for (const extra of [{ path: "/privileged" }, { id: "" }, { agent: "é".repeat(2049) }]) {
    expect(parseBridgeBoundEnvelope(JSON.stringify({ ...inventory, ...extra }))).toBeNull();
  }
  expect(parseBridgeBoundEnvelope(JSON.stringify({
    ...inventory, kind: "mcp_request", payload: "é".repeat(128 * 1024),
  }))).toBeNull();
});

test("bridge limits in-flight reads, drops duplicates and rejects oversized streamed inventory", async () => {
  const { BRIDGE_INVENTORY_PATH, HOST_INVENTORY_SCHEMA, mcpCatalogStamp } = await import("@openscout/protocol");
  const principal = { kind: "oauth", id: "test", node: "default", ownerKey: "owner", agentId: "helper" };
  const frames: McpWorkerBoundEnvelope[] = [];
  let reads = 0;
  let request: ((id: string) => void) | undefined;
  const { promise: pending, resolve: release } = Promise.withResolvers<void>();
  const valid = { schema: HOST_INVENTORY_SCHEMA, summary: { identity: "consistent", catalog: mcpCatalogStamp() }, nextAction: null };
  const relay = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req, server) {
      const path = new URL(req.url).pathname;
      if (path === "/v1/mcp/bridge" && server.upgrade(req)) return;
      if (path !== BRIDGE_INVENTORY_PATH) return new Response(null, { status: 404 });
      const n = ++reads;
      if (n <= 4) { await pending; return Response.json(valid); }
      if (n === 5) return new Response(null, { status: 403 });
      const body = JSON.stringify({ ...valid, extra: "ë".repeat(3000) });
      if (n === 6) return new Response(body);
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body.slice(0, 200)));
          controller.enqueue(new TextEncoder().encode(body.slice(200)));
          controller.close();
        },
      }));
    },
    websocket: {
      open(ws) {
        request = id => { ws.send(JSON.stringify({ v: 1, kind: "bridge_inventory", id, agent: "helper", principal })); };
        for (const id of ["one", "one", "one", "two", "three", "four", "busy"]) request(id);
      },
      message(_ws, data) { frames.push(JSON.parse(String(data))); },
    },
  });
  const bridge = await startScoutMeshMcpBridge({
    relayUrl: relay.url.origin + "/v1/mcp", token: "fixture", senderId: "fallback",
    currentDirectory: process.cwd(), toolNames: ["ask"], env: { OPENSCOUT_BROKER_URL: relay.url.origin },
  });
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(5);
    expect(ok()).toBe(true);
  };
  try {
    await until(() => reads >= 4 && frames.some(f => f.id === "busy"));
    expect(reads).toBe(4);
    expect(frames.find(f => f.id === "busy")?.status).toBe(429);
    release();
    await until(() => frames.length === 5);
    expect(frames.filter(f => f.id === "one")).toHaveLength(1);
    expect(JSON.parse(required(frames.find(f => f.id === "one")?.payload, "payload"))).toMatchObject({ inventory: valid, catalog: { toolCount: 1 } });
    for (const id of ["one", "declared", "streamed"]) {
      const count = frames.length;
      required(request, "request")(id);
      await until(() => frames.length > count);
      expect(JSON.parse(required(frames.at(-1)?.payload, "payload")).inventory).toBeNull();
    }
    expect(reads).toBe(7);
  } finally { release(); await bridge.close(); relay.stop(true); }
});

test("CLI bridge treats 4006 as an expired credential and 4003 as a revoked one", () => {
  const expired = classifyTerminalCliBridgeClose(4006, "Credential expired");
  const revoked = classifyTerminalCliBridgeClose(4003, "Credential revoked");
  expect(expired?.status).toBe("credential_expired");
  expect(expired?.message).toContain("stopping reconnect");
  expect(expired?.message).toContain("Renew it with `scout mesh bridge connect`");
  expect(revoked?.status).toBe("credential_revoked");
  expect(revoked?.message).toContain("Re-link this host with `scout mesh bridge connect`");
  expect(classifyTerminalCliBridgeClose(1006, "")).toBeNull();
});

test("CLI bridge stops on 4006, reports credential_expired once and does not reconnect", async () => {
  const sockets: Array<{ listeners: Map<string, (event: unknown) => void> }> = [];
  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    listeners = new Map<string, (event: unknown) => void>();
    constructor() { sockets.push(this); }
    addEventListener(name: string, listener: (event: unknown) => void) { this.listeners.set(name, listener); }
    send() {}
    close() {}
  }
  const realSocket = globalThis.WebSocket;
  const realFetch = globalThis.fetch;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  // The mailbox watcher and any probe stay off the network.
  globalThis.fetch = (async () => new Response("unavailable", { status: 503 })) as unknown as typeof fetch;
  const lines: string[] = [];
  const closes: Array<{ status: string; code: number }> = [];
  try {
    const handle = await startScoutMeshMcpBridge({
      relayUrl: "https://relay.invalid", token: "fixture-secret", senderId: "fixture", currentDirectory: tmpdir(),
      toolNames: [], env: { OPENSCOUT_BROKER_URL: "http://127.0.0.1:9" }, log: (line) => lines.push(line),
      onTerminalClose: (info) => closes.push({ status: info.status, code: info.code }),
    });
    required(sockets[0].listeners.get("close"), "sockets")({ code: 4006, reason: "Credential expired" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closes).toEqual([{ status: "credential_expired", code: 4006 }]);
    expect(lines.filter((line) => line.includes("credential_expired (4006)"))).toHaveLength(1);
    expect(lines.some((line) => line.includes("reconnecting"))).toBe(false);
    expect(sockets).toHaveLength(1);
    await handle.close();
  } finally {
    globalThis.WebSocket = realSocket;
    globalThis.fetch = realFetch;
  }
});

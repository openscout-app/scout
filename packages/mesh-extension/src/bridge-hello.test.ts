import { describe, expect, test } from "bun:test";
import { computeCoreToolCatalogDigest, SCOUT_MCP_CORE_TOOL_NAMES } from "@openscout/protocol";

import { RuntimeHttpClient } from "./http-client.ts";
import { resolveBridgeWebSocketUrl, startScoutMeshMcpBridge } from "./mesh-bridge.ts";

describe("bridge_hello handshake and upgrade query params", () => {
  test("resolveBridgeWebSocketUrl appends cliVersion, catalogDigest, and toolCount while stripping access_token", () => {
    const url = new URL(
      resolveBridgeWebSocketUrl("https://mcp.openscout.app/v1/mcp?access_token=secret", {
        cliVersion: "0.10.2",
        catalogDigest: "31783d595aa846f7",
        toolCount: 24,
      }),
    );
    expect(url.protocol).toBe("wss:");
    expect(url.pathname).toBe("/v1/mcp/bridge");
    expect(url.searchParams.get("access_token")).toBeNull();
    expect(url.searchParams.get("cliVersion")).toBe("0.10.2");
    expect(url.searchParams.get("catalogDigest")).toBe("31783d595aa846f7");
    expect(url.searchParams.get("toolCount")).toBe("24");
  });

  test("sends bridge_hello with pinned catalogDigest on WebSocket open", async () => {
    const original = globalThis.WebSocket;
    let capturedUrl = "";
    let generation: unknown;
    const sent: Array<Record<string, unknown>> = [];

    class FakeSocket extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      constructor(url: string) {
        super();
        capturedUrl = url;
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(data: string) {
        if (JSON.parse(data).kind === "bridge_hello") this.dispatchEvent(new MessageEvent("message", {
          data: JSON.stringify({v:1,kind:"bridge_ack",bridgeEpoch:17,connectedSince:1234,node:"example"}),
        }));
        sent.push(JSON.parse(data) as Record<string, unknown>);
      }
      close() {
        this.readyState = 3;
      }
    }

    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const client = new RuntimeHttpClient({
      brokerUrl: "http://127.0.0.1:1",
      fetch: (async () => new Response("refused", { status: 503 })) as unknown as typeof fetch,
    });
    let handle: Awaited<ReturnType<typeof startScoutMeshMcpBridge>> | undefined;
    try {
      handle = await startScoutMeshMcpBridge({
        onGeneration: value => { generation = value; },
        relayUrl: "https://mcp.openscout.app/v1/mcp",
        token: "fixture-secret",
        senderId: "bridge",
        currentDirectory: "/tmp",
        client,
        cliVersion: "0.10.2",
        toolNames: [...SCOUT_MCP_CORE_TOOL_NAMES],
      });
      await Bun.sleep(20);
      expect(generation).toEqual({bridgeEpoch:17,connectedSince:1234,node:"example",version:"0.10.2",digest:computeCoreToolCatalogDigest()});
      const parsedUrl = new URL(capturedUrl);
      expect(parsedUrl.searchParams.get("cliVersion")).toBe("0.10.2");
      expect(parsedUrl.searchParams.get("catalogDigest")).toBe("31783d595aa846f7");
      expect(parsedUrl.searchParams.get("toolCount")).toBe(String(SCOUT_MCP_CORE_TOOL_NAMES.length));

      expect(sent[0]).toEqual({
        v: 1,
        kind: "bridge_hello",
        id: "hello",
        cliVersion: "0.10.2",
        catalogDigest: computeCoreToolCatalogDigest(),
        toolCount: SCOUT_MCP_CORE_TOOL_NAMES.length,
      });
      expect(sent[0]?.catalogDigest).toBe("31783d595aa846f7");
    } finally {
      await handle?.close();
      globalThis.WebSocket = original;
    }
  });
});

test("private inventory uses the negotiated catalog, bounds reads and checks consent again", async () => {
  const { BRIDGE_INVENTORY_PATH, mcpCatalogStamp, HOST_INVENTORY_SCHEMA } = await import("@openscout/protocol");
  const principal = { kind: "agent_token", agentId: "helper", node: "node", ownerKey: "owner", id: "grant" };
  const original = globalThis.WebSocket;
  const sent: Array<{ id: string; payload?: string; status?: number; toolCount?: number; catalogDigest?: string }> = [];
  const ready = Promise.withResolvers<FakeSocket>();
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); ready.resolve(this); queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
    send(data: string) { sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    read(id: string) {
      const data = JSON.stringify({ v: 1, kind: "bridge_inventory", id, principal, agent: "helper" });
      this.dispatchEvent(new MessageEvent("message", { data }));
    }
  }
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  const valid = { schema: HOST_INVENTORY_SCHEMA, summary: { identity: "consistent", catalog: mcpCatalogStamp() }, nextAction: null };
  let reads = 0;
  const client = new RuntimeHttpClient({
    brokerUrl: "http://127.0.0.1:1",
    fetch: (async (url: string) => {
      if (new URL(String(url)).pathname !== BRIDGE_INVENTORY_PATH) return new Response(null, { status: 503 });
      reads++;
      if (reads <= 4) return Response.json(valid);
      if (reads === 5) return new Response(null, { status: 403 });
      return Response.json({ ...valid, private: "x".repeat(5000) });
    }) as unknown as typeof fetch,
  });
  let handle: Awaited<ReturnType<typeof startScoutMeshMcpBridge>> | undefined;
  const until = async (n: number) => {
    for (let i = 0; i < 100 && sent.length < n; i++) await Bun.sleep(5);
    expect(sent).toHaveLength(n);
  };
  try {
    handle = await startScoutMeshMcpBridge({
      relayUrl: "https://relay.invalid/v1/mcp", token: "fixture", currentDirectory: process.cwd(), senderId: "bridge",
      client, toolNames: ["ask"], catalogDigest: "0123456789abcdef",
    });
    await until(1);
    const ws = await ready.promise;
    for (const id of ["one", "one", "one", "two", "three", "four", "busy"]) ws.read(id);
    await until(6);
    expect(reads).toBe(4);
    expect(sent.find(f => f.id === "busy")?.status).toBe(429);
    const match = sent.filter(f => f.id === "one");
    expect(match).toHaveLength(1);
    expect(sent[0]).toMatchObject({ toolCount: 1, catalogDigest: "0123456789abcdef" });
    expect(JSON.parse(match[0].payload ?? '')).toMatchObject({
      catalog: { toolCount: sent[0].toolCount, digest: sent[0].catalogDigest }, inventory: valid,
    });
    for (const id of ["one", "large"]) {
      const n = sent.length;
      ws.read(id);
      await until(n + 1);
      expect(JSON.parse(sent.at(-1)?.payload ?? '').inventory).toBeNull();
    }
    expect(reads).toBe(6);
  } finally { await handle?.close(); globalThis.WebSocket = original; }
});

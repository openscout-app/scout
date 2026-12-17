import { describe, expect, test } from "bun:test";
import { computeCoreToolCatalogDigest, SCOUT_MCP_CORE_TOOL_NAMES } from "@openscout/protocol";

import { RuntimeHttpClient } from "./http-client.ts";
import { resolveBridgeWebSocketUrl, startScoutMeshMcpBridge } from "./mesh-bridge.ts";

describe("bridge_hello handshake and upgrade query params", () => {
  test("resolveBridgeWebSocketUrl appends cliVersion, catalogDigest, and toolCount while stripping access_token", () => {
    const url = new URL(
      resolveBridgeWebSocketUrl("https://mcp.openscout.app/v1/mcp?access_token=secret", {
        cliVersion: "0.10.2",
        catalogDigest: "3c11c5e87382a461",
        toolCount: 24,
      }),
    );
    expect(url.protocol).toBe("wss:");
    expect(url.pathname).toBe("/v1/mcp/bridge");
    expect(url.searchParams.get("access_token")).toBeNull();
    expect(url.searchParams.get("cliVersion")).toBe("0.10.2");
    expect(url.searchParams.get("catalogDigest")).toBe("3c11c5e87382a461");
    expect(url.searchParams.get("toolCount")).toBe("24");
  });

  test("sends bridge_hello with pinned catalogDigest on WebSocket open", async () => {
    const original = globalThis.WebSocket;
    let capturedUrl = "";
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
        sent.push(JSON.parse(data) as Record<string, unknown>);
      }
      close() {
        this.readyState = 3;
      }
    }

    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const client = new RuntimeHttpClient({
      brokerUrl: "http://127.0.0.1:1",
      fetch: (async () => new Response("refused", { status: 503 })) as typeof fetch,
    });
    let handle: Awaited<ReturnType<typeof startScoutMeshMcpBridge>> | undefined;
    try {
      handle = await startScoutMeshMcpBridge({
        relayUrl: "https://mcp.openscout.app/v1/mcp",
        token: "fixture-secret",
        senderId: "bridge",
        currentDirectory: "/tmp",
        client,
        cliVersion: "0.10.2",
        toolNames: [...SCOUT_MCP_CORE_TOOL_NAMES],
      });
      await Bun.sleep(20);
      const parsedUrl = new URL(capturedUrl);
      expect(parsedUrl.searchParams.get("cliVersion")).toBe("0.10.2");
      expect(parsedUrl.searchParams.get("catalogDigest")).toBe("3c11c5e87382a461");
      expect(parsedUrl.searchParams.get("toolCount")).toBe(String(SCOUT_MCP_CORE_TOOL_NAMES.length));

      expect(sent[0]).toEqual({
        v: 1,
        kind: "bridge_hello",
        id: "hello",
        cliVersion: "0.10.2",
        catalogDigest: computeCoreToolCatalogDigest(),
        toolCount: SCOUT_MCP_CORE_TOOL_NAMES.length,
      });
      expect(sent[0]?.catalogDigest).toBe("3c11c5e87382a461");
    } finally {
      await handle?.close();
      globalThis.WebSocket = original;
    }
  });
});

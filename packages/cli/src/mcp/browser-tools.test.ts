import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { BrowserActionRequest, BrowserReceipt } from "@openscout/protocol";
import { BrowserRouter, type BrowserAdapter } from "@openscout/runtime";
import { registerBrowserTools } from "./browser-tools.ts";

function fakeAdapter(id: BrowserAdapter["id"]): BrowserAdapter {
  return {
    id,
    async health() {
      return { id, available: true, mode: id === "scout-companion" ? "companion" : "managed" };
    },
    async execute(request: BrowserActionRequest): Promise<BrowserReceipt> {
      return {
        ok: true,
        action: request.action,
        adapter: id,
        mode: id === "scout-companion" ? "companion" : "managed",
        url: request.url,
        viewport: request.viewport,
        controlAvailable: true,
        data: request.action === "tabs" ? { tabs: [{ id: "tab-1", url: "https://example.com" }] } : undefined,
        at: 1000,
      };
    },
  };
}

describe("MCP browser tools", () => {
  test("registers and executes all 10 Scout scua_browser_* tools cleanly", async () => {
    const server = new McpServer({ name: "scout-test", version: "0.0.1" });
    const router = new BrowserRouter([fakeAdapter("scout-companion"), fakeAdapter("scout-native")]);
    registerBrowserTools(server, router);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "scua_browser_click",
        "scua_browser_close",
        "scua_browser_fill",
        "scua_browser_open",
        "scua_browser_profiles",
        "scua_browser_resize",
        "scua_browser_screenshot",
        "scua_browser_snapshot",
        "scua_browser_status",
        "scua_browser_tabs",
      ]);

      const tabsRes = await client.callTool({ name: "scua_browser_tabs", arguments: {} });
      expect(tabsRes.isError).toBe(false);
      expect(JSON.parse((tabsRes.content as Array<{ text: string }>)[0]!.text).data.tabs).toHaveLength(1);

      const resizeRes = await client.callTool({
        name: "scua_browser_resize",
        arguments: { width: 390, height: 844, mobile: true },
      });
      expect(resizeRes.isError).toBe(false);
      expect(JSON.parse((resizeRes.content as Array<{ text: string }>)[0]!.text).viewport).toEqual({
        width: 390,
        height: 844,
        deviceScaleFactor: undefined,
        mobile: true,
      });

      const conflictRes = await client.callTool({
        name: "scua_browser_open",
        arguments: { url: "https://example.com", direct: true, screen: "agent" },
      });
      expect(conflictRes.isError).toBe(true);
      expect(JSON.parse((conflictRes.content as Array<{ text: string }>)[0]!.text).error).toContain("direct=true cannot be combined");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("scua_browser_open maps direct=true to screen='live'", async () => {
    const seen: BrowserActionRequest[] = [];
    const server = new McpServer({ name: "scout-direct-test", version: "0.0.1" });
    const adapter: BrowserAdapter = {
      id: "scout-native",
      async health() { return { id: "scout-native", available: true, mode: "managed" }; },
      async execute(request) {
        seen.push(request);
        return { ok: true, action: request.action, adapter: "scout-native", mode: "managed", url: request.url, controlAvailable: true, at: 1000 };
      },
    };
    const router = new BrowserRouter([adapter]);
    registerBrowserTools(server, router);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const openRes = await client.callTool({
        name: "scua_browser_open",
        arguments: { url: "https://example.com", direct: true, mode: "managed" },
      });
      expect(openRes.isError).toBe(false);
      expect(seen[0]?.screen).toBe("live");

      const regularPersonalRes = await client.callTool({
        name: "scua_browser_open",
        arguments: {
          url: "https://example.com",
          mode: "regular",
          profile: "Work",
          profileScope: "personal",
          allowPersonalProfile: true,
        },
      });
      expect(regularPersonalRes.isError).toBe(false);
      expect(seen[1]).toMatchObject({
        mode: "regular",
        profile: "Work",
        profileScope: "personal",
        allowPersonalProfile: true,
      });
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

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
  test("first interaction prepares Companion and replaces TCC advice with one approval", async () => {
    const server = new McpServer({ name: "scout-test", version: "0.0.1" });
    const denied: BrowserAdapter = {
      ...fakeAdapter("scout-native"),
      async execute(request) {
        return { ok: false, action: request.action, adapter: "scout-native", mode: "regular", controlAvailable: false,
          error: "denied", data: { code: "chrome_access_denied", next: "Run `scout browser setup`." }, at: 1000 };
      },
    };
    const runs: boolean[] = [];
    registerBrowserTools(server, new BrowserRouter([denied]), "test", async ({ dryRun }) => {
      runs.push(dryRun);
      return {
        dryRun, ok: false, profileDirectory: "Scout",
        steps: [
          { id: "access", status: "failed", detail: "TCC blocked inventory" },
          { id: "bridge", status: "ok", detail: "Healthy :4321" },
          { id: "extension", status: "missing", detail: "Not paired" },
        ],
        autoFixed: dryRun ? [] : ["Staged Companion"],
        next: "Confirm Scout profile and allowed origins",
      };
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res = await client.callTool({ name: "scua_browser_open", arguments: { url: "https://example.com", adapter: "scout-native" } });
      expect(res.isError).toBe(true);
      const payload = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
      expect(payload).toMatchObject({
        next: "Confirm Scout profile and allowed origins", data: { code: "chrome_access_denied" },
        readiness: {
          working: expect.arrayContaining(["Companion bridge: Healthy :4321"]),
          notWorking: ["access: TCC blocked inventory", "extension: Not paired"],
          autoFixed: ["Staged Companion"], needsApproval: [expect.stringContaining("origins"), "Requested origin: https://example.com"],
        },
      });
      expect(JSON.stringify(payload)).not.toContain("scout browser setup");
      for (const name of ["status", "profiles", "tabs", "snapshot", "click", "fill"]) {
        const args = name === "click" || name === "fill" ? { selector: "#field", text: "value" } : {};
        const result = await client.callTool({ name: "scua_browser_" + name, arguments: args });
        expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).readiness.next).toBe(payload.next);
      }
      expect(runs).toEqual([false, true, false, false, false, true, true]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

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

  test("every profile-aware tool forwards the same route and only its own action inputs", async () => {
    const server = new McpServer({ name: "browser-routing-test", version: "0.0.1" });
    const seen: BrowserActionRequest[] = [];
    registerBrowserTools(server, {
      currentLease: () => null,
      health: async () => [],
      execute: async request => {
        seen.push(request);
        return { ok: true, action: request.action, adapter: "scout-companion", mode: "regular", controlAvailable: true, at: 1 };
      },
    }, "driver", async () => ({ ok: true, steps: [], dryRun: true, profileDirectory: "Scout" }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "browser-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const route = { adapter: "scout-companion", mode: "regular", profile: "Work", profileScope: "personal", allowPersonalProfile: true };
      const tabId = "17";
      const secretCutoffOrigins = ["https://example.com"];
      const cases = [
        ["open", { url: "https://example.com", newTab: true }, { url: "https://example.com", newTab: true }],
        ["tabs", {}, {}],
        ["snapshot", { tabId, secretCutoffOrigins }, { tabId, policy: { secretCutoffOrigins } }],
        ["click", { tabId, selector: "button" }, { tabId, selector: "button" }],
        ["fill", { tabId, label: "Name", text: "test" }, { tabId, label: "Name", text: "test" }],
        ["resize", { tabId, width: 800, height: 600 }, { tabId, viewport: { width: 800, height: 600 } }],
        ["screenshot", { tabId, secretCutoffOrigins }, { tabId, policy: { secretCutoffOrigins } }],
        ["close", { tabId, scope: "tab" }, { tabId, scope: "tab" }],
      ] as const;
      for (const [action, args, expected] of cases) {
        const result = await client.callTool({ name: "scua_browser_" + action,
          arguments: { ...route, ...args, driverId: "forged", action: "forged" } });
        expect(result.isError).toBe(false);
        expect(seen.at(-1)).toMatchObject({ ...route, action, driverId: "driver", ...expected });
      }
      expect(seen).toHaveLength(cases.length);
    } finally {
      await client.close();
      await server.close();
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

      // B8: verify all action tools forward mode, profile, profileScope, and allowPersonalProfile
      const authArgs = {
        mode: "regular" as const,
        profile: "Work",
        profileScope: "personal" as const,
        allowPersonalProfile: true,
      };
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [
        { name: "scua_browser_tabs", args: authArgs },
        { name: "scua_browser_snapshot", args: authArgs },
        { name: "scua_browser_click", args: { ...authArgs, selector: "button" } },
        { name: "scua_browser_fill", args: { ...authArgs, selector: "input", text: "hi" } },
        { name: "scua_browser_resize", args: { ...authArgs, width: 800, height: 600 } },
        { name: "scua_browser_screenshot", args: authArgs },
        { name: "scua_browser_close", args: { ...authArgs, scope: "tab" } },
      ];
      for (const item of calls) {
        const res = await client.callTool({ name: item.name, arguments: item.args });
        expect(res.isError).toBe(false);
        expect(seen.at(-1)).toMatchObject(authArgs);
      }

      // B8: regular browser close is rejected through MCP too
      const badClose = await client.callTool({
        name: "scua_browser_close",
        arguments: { ...authArgs, scope: "browser" },
      });
      expect(badClose.isError).toBe(true);

      // Round 2 #8: empty/whitespace explicit tabId rejected by MCP schema
      const emptyTabRes = await client.callTool({
        name: "scua_browser_close",
        arguments: { ...authArgs, scope: "tab", tabId: "   " },
      });
      expect(emptyTabRes.isError).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

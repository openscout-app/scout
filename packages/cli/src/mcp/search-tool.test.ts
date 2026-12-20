import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createScoutMcpServer } from "./scout-mcp.ts";

describe("unified MCP search tool", () => {
  test("searches agents and hosts with array queries, flat/nested filters, matchedOn, and coverage", async () => {
    const server = createScoutMcpServer({
      defaultCurrentDirectory: "/tmp/repo",
      dependencies: {
        resolveBrokerUrl: () => "http://127.0.0.1:9",
        resolveSenderId: async () => "agent.caller",
        searchAgents: async () => [
          {
            agentId: "talkie.main.arts-mini",
            label: "@talkie",
            defaultLabel: "@@talkie",
            displayName: "Talkie",
            handle: "talkie",
            selector: "@talkie.main.node:arts-mini",
            defaultSelector: "@talkie",
            state: "active",
            registrationKind: "broker",
            routable: true,
            harness: "claude",
            model: "claude-opus-4-6",
            workspace: "main",
            node: "arts-mini",
            projectRoot: "/Users/dev/talkie",
            transport: "claude_sdk",
            sessionId: null,
          },
          {
            agentId: "scout.main.air",
            label: "@scout-air",
            defaultLabel: "@@scout-air",
            displayName: "Scout Air",
            handle: "scout-air",
            selector: "@scout-air.main.node:air",
            defaultSelector: "@scout-air",
            state: "idle",
            registrationKind: "broker",
            routable: true,
            harness: "codex",
            model: "gpt-6.3-astra",
            workspace: "main",
            node: "air",
            projectRoot: "/Users/dev/scout",
            transport: "codex_app_server",
            sessionId: null,
          },
        ],
        loadMeshOverview: async () => ({
          generatedAt: Date.now(),
          howTo: "Use ask with on and projectPath.",
          machines: [
            {
              host: "air",
              nodeId: "air-local-openscout",
              nodeName: "air.local",
              local: false,
              reach: "answering",
              activity: { agents: 2, working: 1, liveSessions: 1, runningWork: 1 },
              projects: {
                total: 1,
                truncated: false,
                items: [{ name: "scout", root: "/Users/dev/scout", agents: 1, liveSessions: 0 }],
              },
              startWork: "scout ask --on air --project /Users/dev/scout --harness codex",
            },
          ],
        }),
      },
    });

    const client = new Client({ name: "search-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const multi = await client.callTool({
        name: "search",
        arguments: { scope: ["agent", "machine"], query: ["scout", "air"] },
      });
      const data = multi.structuredContent as any;
      expect(data.scopes).toEqual(["agents", "hosts"]);
      expect(data.query).toEqual(["scout", "air"]);
      expect(data.coverage.scopes).toEqual({
        agents: "checked",
        sessions: "not_requested",
        hosts: "checked",
        rooms: "not_requested",
      });
      expect(data.results.some((r: any) => r.kind === "agent" && r.handle === "scout-air" && r.address === "@scout-air.main.node:air")).toBe(true);
      expect(data.results.some((r: any) => r.kind === "host" && r.address === "air" && r.projects.includes("/Users/dev/scout"))).toBe(true);

      const filtered = await client.callTool({
        name: "search",
        arguments: { scope: "agents", filters: { harness: "claude", state: "active" } },
      });
      const filteredData = filtered.structuredContent as any;
      expect(filteredData.results.map((r: any) => r.handle)).toEqual(["talkie"]);
      expect(filteredData.results[0].matchedOn).toContain("harness");
      expect(filteredData.results[0].matchedOn).toContain("state");

      const rooms = await client.callTool({
        name: "search",
        arguments: { scope: "rooms", query: "general" },
      });
      expect((rooms.structuredContent as any).coverage.scopes.rooms).toBe("unavailable");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

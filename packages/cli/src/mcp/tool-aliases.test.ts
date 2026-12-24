import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildTools as buildBoardViewerTools } from "@openscout/board-app/tools";
import {
  SCOUT_MCP_APP_BACKING_TOOLS,
  SCOUT_MCP_LOCAL_OPTIONAL_TOOLS,
  SCOUT_MCP_MODEL_TOOL_NAMES,
  SCOUT_MCP_TOOL_ALIASES,
  findMcpToolNamingViolations,
} from "@openscout/protocol";
import { LOCAL_MCP_TOOL_GROUPS, resolveLocalMcpProfile } from "./local-tool-profile.ts";
import { createScoutMcpServer } from "./scout-mcp.ts";
import { createSharedScoutTools } from "./transport/shared-tools.ts";

type CallResult = { isError?: boolean; content?: Array<{ type: string; text?: string }>; structuredContent?: unknown };

async function withClient<T>(server: McpServer, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "tool-aliases-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try { return await run(client); } finally { await client.close(); await server.close(); }
}

const board = {
  boards: [{ id: "delivery", name: "Delivery", version: 1, isDefault: true }],
  board: { id: "delivery", name: "Delivery", version: 1, hash: "h1", description: null },
  columns: [], transitions: [], cards: [],
};

const flight = {
  id: "flight-1", invocationId: "inv-1", requesterId: "agent.caller", targetAgentId: "agent.worker",
  state: "completed", summary: "done", output: "done", startedAt: 1, completedAt: 2,
};

/** A scout server whose stubbed reads answer without a broker. */
function stubbedServer(profile: string, calls: string[]) {
  return createScoutMcpServer({
    defaultCurrentDirectory: "/tmp",
    env: { HOME: "/tmp" },
    profile: resolveLocalMcpProfile(profile),
    dependencies: {
      resolveBrokerUrl: () => "http://127.0.0.1:9",
      resolveSenderId: async () => "agent.caller",
      // Without this, agent_search asks the runtime on the machine that runs the test.
      loadMeshOverview: async () => ({ machines: [] }) as never,
      searchAgents: async () => { calls.push("agent_search"); return []; },
      waitForFlight: async () => { calls.push("wait"); return flight as never; },
      getFlight: async () => { calls.push("flight_get"); return flight as never; },
      getInvocationLifecycle: async () => null,
      getInvocationContext: async () => null,
      getLocalNode: async () => null,
      readSessionRadar: async () => { calls.push("session_radar"); return { schema: "scout.session-radar/v1", nodeId: "node-1", scannedAt: 1, availability: "available", totalMatched: 0, truncated: false, sessions: [] } as never; },
      readBoard: (async () => { calls.push("board_read"); return board; }) as never,
    },
  });
}

describe("canonical MCP tool names", () => {
  test("the full profile lists exactly the canonical model-facing tools, and no alias", async () => {
    await withClient(createScoutMcpServer({
      defaultCurrentDirectory: "/tmp",
      env: { HOME: "/tmp" },
      profile: resolveLocalMcpProfile("full"),
    }), async (client) => {
      const tools = (await client.listTools()).tools;
      const names = tools.map((tool) => tool.name);
      const appOnly = new Set<string>(SCOUT_MCP_APP_BACKING_TOOLS);
      const boardViewer = new Set(buildBoardViewerTools().map((tool) => tool.name));
      const modelFacing = names.filter((name) => !appOnly.has(name) && !boardViewer.has(name)).sort();

      expect(modelFacing).toEqual([...SCOUT_MCP_MODEL_TOOL_NAMES].sort());
      expect(findMcpToolNamingViolations(modelFacing)).toEqual([]);
      for (const legacy of Object.keys(SCOUT_MCP_TOOL_ALIASES)) expect(names).not.toContain(legacy);
      for (const name of ["query", "wait", "flight_get", "agent_search", "session_radar", "board_read", "artifact_view"]) {
        expect(names).toContain(name);
      }
      // App-only backing tools stay hidden from the model under their wire names.
      for (const tool of tools.filter((entry) => appOnly.has(entry.name))) {
        expect((tool._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(["app"]);
      }
    });
  });

  test("the CLI's optional groups are the protocol's optional tool list", () => {
    const boardViewer = new Set(buildBoardViewerTools().map((tool) => tool.name));
    const grouped = Object.entries(LOCAL_MCP_TOOL_GROUPS)
      .filter(([group]) => group !== "board")
      .flatMap(([, tools]) => tools as readonly string[]);
    expect(grouped.filter((tool) => boardViewer.has(tool))).toEqual([]);
    expect([...grouped].sort()).toEqual([...SCOUT_MCP_LOCAL_OPTIONAL_TOOLS].sort());
  });
});

describe("legacy MCP tool aliases", () => {
  const legacyCalls: Array<[legacy: string, canonical: string, args: Record<string, unknown>]> = [
    ["scout_query", "query", { code: "return 40 + 2;" }],
    ["invocations_wait", "wait", { flightId: "flight-1", timeoutSeconds: 1 }],
    ["invocations_get", "flight_get", { flightId: "flight-1" }],
    ["agents_search", "agent_search", { query: "worker" }],
    ["sessions_radar", "session_radar", {}],
    ["scout_board_read", "board_read", {}],
  ];

  test("tools/call runs the canonical tool when called by a legacy name", async () => {
    const calls: string[] = [];
    await withClient(stubbedServer("default,query,tasks", calls), async (client) => {
      const listed = (await client.listTools()).tools.map((tool) => tool.name);
      for (const [legacy, canonical, args] of legacyCalls) {
        expect(listed).toContain(canonical);
        expect(listed).not.toContain(legacy);

        calls.length = 0;
        const viaCanonical = await client.callTool({ name: canonical, arguments: args }) as CallResult;
        const canonicalCalls = [...calls];
        if (canonical !== "query") expect(canonicalCalls).toContain(canonical);
        calls.length = 0;
        const viaLegacy = await client.callTool({ name: legacy, arguments: args }) as CallResult;

        expect({ legacy, isError: viaLegacy.isError ?? false }).toEqual({ legacy, isError: false });
        expect(JSON.stringify(viaLegacy.content)).not.toMatch(/not found/i);
        expect(calls).toEqual(canonicalCalls);
        expect(viaLegacy.structuredContent).toEqual(viaCanonical.structuredContent);
      }
      calls.length = 0;
      const query = await client.callTool({ name: "scout_query", arguments: { code: "return 40 + 2;" } }) as CallResult;
      expect(query.structuredContent).toMatchObject({ ok: true, value: 42 });
    });
  });

  test("an alias never reaches a tool the active profile leaves out", async () => {
    const calls: string[] = [];
    await withClient(stubbedServer("coordination", calls), async (client) => {
      const listed = (await client.listTools()).tools.map((tool) => tool.name);
      expect(listed).not.toContain("query");
      expect(listed).not.toContain("board_read");
      for (const legacy of ["scout_query", "scout_board_read", "aliases_list"]) {
        const result = await client.callTool({ name: legacy, arguments: {} }) as CallResult;
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain(`Tool ${legacy} not found`);
      }
      expect(calls).toEqual([]);
      // The same profile still answers an alias of a tool it includes.
      const radar = await client.callTool({ name: "sessions_radar", arguments: {} }) as CallResult;
      expect(radar.isError ?? false).toBe(false);
      expect(calls).toEqual(["session_radar"]);
    });
  });

  test("shared connections resolve legacy names too", async () => {
    const shared = createSharedScoutTools({ HOME: "/tmp" }, resolveLocalMcpProfile("lean"));
    const server = shared.connect({
      env: { HOME: "/tmp" },
      currentDirectory: "/tmp",
      scope: {} as never,
    });
    const client = new Client({ name: "tool-aliases-shared", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(["ask", "reply", "wait", "show", "query"]));
      expect(names).not.toContain("scout_query");
      const result = await client.callTool({ name: "scout_query", arguments: { code: "return 1 + 1;" } }) as CallResult;
      expect(result.structuredContent).toMatchObject({ ok: true, value: 2 });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

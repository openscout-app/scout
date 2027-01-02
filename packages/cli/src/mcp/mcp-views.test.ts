import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { A2UI_BASIC_CATALOG_ID, A2UI_MCP_META_KEY } from "@openscout/protocol";
import { SCOUT_VIEW_SCHEMA } from "@openscout/protocol/view-spec";
import { createScoutMcpServer } from "./scout-mcp.ts";
import { SCOUT_BOARD_APP_URI, SCOUT_VIEW_APP_URI, SCOUT_WORK_APP_URI } from "./mcp-apps.ts";

async function withServer<T>(
  options: Parameters<typeof createScoutMcpServer>[0],
  run: (client: Client) => Promise<T>,
  clientCapabilities?: Record<string, unknown>,
) {
  const server = createScoutMcpServer(options);
  const client = new Client(
    { name: "views-test", version: "1" },
    clientCapabilities ? { capabilities: clientCapabilities as never } : undefined,
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(b), client.connect(a)]);
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

const offlineEnv = { OPENSCOUT_BROKER_URL: "http://127.0.0.1:9" };

describe("unified Scout MCP views, prompts, and resource gating", () => {
  test("default and codex profiles expose view, board_read, decision_read, and always-on MCP prompts", async () => {
    for (const profile of ["default", "codex"]) {
      await withServer(
        { defaultCurrentDirectory: "/tmp", env: { ...offlineEnv, OPENSCOUT_MCP_PROFILE: profile } },
        async (client) => {
          const { tools } = await client.listTools();
          const toolNames = new Set(tools.map((t) => t.name));
          expect(toolNames.has("view")).toBe(true);
          expect(toolNames.has("scout_view_snapshot")).toBe(true);
          expect(toolNames.has("board_read")).toBe(true);
          expect(toolNames.has("decision_read")).toBe(true);

          const viewTool = tools.find((t) => t.name === "view")!;
          expect((viewTool._meta as any)?.ui?.resourceUri).toBe(SCOUT_VIEW_APP_URI);

          const { prompts } = await client.listPrompts();
          const promptNames = prompts.map((p) => p.name).sort();
          expect(promptNames).toEqual(["board", "brief", "inbox", "radar", "scout", "show"]);

          const boardPrompt = await client.getPrompt({ name: "board", arguments: { filter: "blocked" } });
          expect(boardPrompt.messages[0]?.content).toMatchObject({ type: "text" });
          expect((boardPrompt.messages[0]?.content as { text: string }).text).toContain('"preset":"board"');
          expect((boardPrompt.messages[0]?.content as { text: string }).text).toContain('"filter":"blocked"');
        },
      );
    }
  });

  test("view tool composes Gen-UI blocks and projects A2UI Basic Catalog when offered", async () => {
    await withServer(
      {
        defaultCurrentDirectory: "/tmp",
        env: offlineEnv,
        dependencies: {
          readBoard: (async () => ({
            boards: [{ id: "default", name: "Default", version: 1, isDefault: true }],
            board: { id: "default", name: "Default", version: 1, hash: "h1", description: null },
            columns: [{ id: "ready", name: "Ready", state: "open", purpose: null }],
            transitions: [],
            cards: [
              {
                workId: "w-1",
                column: "ready",
                revision: 1,
                reviewPending: false,
                next: [],
                title: "Ship unified view",
                summary: null,
                state: "open",
                acceptanceState: "none",
                priority: "high",
                ownerId: null,
                ownerName: "Codex",
                nextMoveOwnerId: null,
                nextMoveOwnerName: null,
                conversationId: null,
                parentId: null,
                parentTitle: null,
                createdAt: 1,
                updatedAt: 2,
                lastMeaningfulAt: 2,
                lastMeaningfulSummary: null,
                source: null,
                activeFlight: null,
                claim: null,
                url: null,
              },
            ],
          })) as never,
          readDecisions: (async () => ({
            decisions: [{ id: "d-1", askedBy: "claude", plain: { question: "Ship now?" } }],
          })) as never,
        },
      },
      async (client) => {
        const res = await client.callTool({
          name: "view",
          arguments: {
            title: "Morning brief",
            layout: "split",
            blocks: [
              { type: "board-list", limit: 5 },
              { type: "decision-card" },
            ],
          },
        });
        expect(res.isError).not.toBe(true);
        const sc = res.structuredContent as Record<string, unknown>;
        expect(sc.schema).toBe(SCOUT_VIEW_SCHEMA);
        expect(sc.preset).toBeNull();
        expect(sc.title).toBe("Morning brief");
        expect(sc.layout).toBe("split");
        expect((sc.blocks as unknown[]).length).toBe(2);

        const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
        expect(text).toContain("# Morning brief");
        expect(text).toContain("Ship unified view");
        expect(text).toContain("Ship now?");

        const a2ui = (res._meta as Record<string, any> | undefined)?.[A2UI_MCP_META_KEY]?.messages;
        expect(Array.isArray(a2ui)).toBe(true);
        expect(a2ui).toHaveLength(3);
      },
      {
        extensions: {
          [A2UI_MCP_META_KEY]: {
            rendererCapabilities: { "1.0": { supportedCatalogIds: [A2UI_BASIC_CATALOG_ID] } },
          },
        },
      },
    );
  });

  test("ui:// resources are strictly gated on exposed tools (no orphaned board or work resources)", async () => {
    await withServer(
      { defaultCurrentDirectory: "/tmp", env: { ...offlineEnv, OPENSCOUT_MCP_PROFILE: "lean" } },
      async (client) => {
        const { resources } = await client.listResources();
        const uris = new Set(resources.map((r) => r.uri));
        expect(uris.has(SCOUT_BOARD_APP_URI)).toBe(false);
        expect(uris.has(SCOUT_WORK_APP_URI)).toBe(false);
        expect(uris.has(SCOUT_VIEW_APP_URI)).toBe(false);
      },
    );

    await withServer(
      { defaultCurrentDirectory: "/tmp", env: { ...offlineEnv, OPENSCOUT_MCP_PROFILE: "default" } },
      async (client) => {
        const { resources } = await client.listResources();
        const uris = new Set(resources.map((r) => r.uri));
        expect(uris.has(SCOUT_VIEW_APP_URI)).toBe(true);
        expect(uris.has(SCOUT_BOARD_APP_URI)).toBe(true);
        // work_read is in optional `work` group, so work.html must not leak into default.
        expect(uris.has(SCOUT_WORK_APP_URI)).toBe(false);
      },
    );
  });

  test("view normalizes fleet radar sessions and includes live asks lifecycle in overview", async () => {
    await withServer(
      {
        defaultCurrentDirectory: "/tmp",
        env: { ...offlineEnv, OPENSCOUT_MCP_PROFILE: "default" },
        dependencies: {
          readSessionFleetRadar: (async () => ({
            mode: "fleet",
            waitingOnOperator: [
              {
                identity: { nodeId: "mini", harness: "claude", nativeSessionId: "sess-1" },
                title: "Fix settling",
                approval: "Permission · Bash",
                activity: { state: "waiting_for_approval", lastActivityAt: 10 },
              },
            ],
            workingNow: [
              {
                identity: { nodeId: "mac", harness: "codex", nativeSessionId: "sess-2" },
                title: "Review PR",
                activity: { state: "working", lastActivityAt: 20 },
              },
            ],
            recentlyFinished: [],
          })) as never,
          listFlights: (async () => ({
            flights: [
              {
                id: "flt-live-1",
                state: "running",
                summary: "Audit MCP views",
                targetAgentId: "opus.local",
                startedAt: 100,
                metadata: { harness: "claude", title: "Audit MCP views" },
              },
            ],
          })) as never,
        },
      },
      async (client) => {
        const fleet = await client.callTool({ name: "view", arguments: { preset: "radar", host: "all" } });
        expect(fleet.isError).not.toBe(true);
        const fleetBlocks = (fleet.structuredContent as { blocks: Array<{ type: string; data: { sessions?: unknown[] } }> }).blocks;
        expect(fleetBlocks[0]?.data.sessions).toHaveLength(2);
        expect((fleet.content as Array<{ text?: string }>)[0]?.text ?? "").toContain("Fix settling");

        const overview = await client.callTool({ name: "view", arguments: { preset: "overview" } });
        expect(overview.isError).not.toBe(true);
        const asks = (overview.structuredContent as { blocks: Array<{ type: string; data: { flights?: Array<{ id: string; phase: string }> } }> }).blocks
          .find((b) => b.type === "asks-list");
        expect(asks?.data.flights?.[0]).toMatchObject({ id: "flt-live-1", phase: "running" });
      },
    );
  });
});

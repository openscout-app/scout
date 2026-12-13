import { expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BoardCard, BoardListResponse, BoardRead, BoardReadQuery, WorkClaimConflict, WorkClaimRequest } from "@openscout/protocol";
import { readBoardForTool, registerBoardTools, type BoardToolDeps } from "./board-tools.ts";
import { describeLocalMcpProfile } from "./local-tool-profile.ts";
import { registerScoutMcpApps, SCOUT_BOARD_APP_URI } from "./mcp-apps.ts";
import { createScoutMcpServer } from "./scout-mcp.ts";

const card: BoardCard = {
  workId: "work-1", column: "doing", revision: 2, reviewPending: false, next: ["review"],
  title: "Ship the board", summary: null, state: "working", acceptanceState: "none", priority: null,
  ownerId: "agent.builder", ownerName: "Builder", ownerHarness: "claude", nextMoveOwnerId: null, nextMoveOwnerName: null,
  conversationId: null, parentId: null, parentTitle: null, createdAt: 1, updatedAt: 2,
  lastMeaningfulAt: 2, lastMeaningfulSummary: null, source: null, activeFlight: null,
  claim: { claimantId: "agent.builder", claimantName: "Builder", claimantHarness: "claude", leaseGeneration: 3, leaseExpiresAt: 900, status: "active" },
};

const board: BoardRead & BoardListResponse = {
  boards: [{ id: "delivery", name: "Delivery", version: 1, isDefault: true }],
  board: { id: "delivery", name: "Delivery", version: 1, hash: "h1", description: null },
  columns: [{ id: "doing", name: "Doing", state: "working", purpose: null }],
  transitions: [{ from: "doing", to: "review", name: null }],
  cards: [card],
};

async function withTools<T>(deps: Partial<BoardToolDeps>, run: (client: Client) => Promise<T>) {
  const server = new McpServer({ name: "test", version: "1" });
  registerBoardTools(server, {
    readBoard: async () => board,
    claim: async request => ({ workId: request.workId, action: request.action ?? "claim", claim: null }),
    resolveSender: async senderId => senderId ?? "agent.builder",
    ...deps,
  });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try { return await run(client); } finally { await client.close(); await server.close(); }
}

test("scout_board_read returns the board with each card's claim and web link, and is read-only", async () => {
  const reads: Array<{ boardId: string; query: BoardReadQuery }> = [];
  await withTools({
    readBoard: async (boardId, query) => { reads.push({ boardId, query }); return board; },
    resolveWorkUrl: workId => `http://scout.test/work/${workId}`,
  }, async client => {
    const tool = (await client.listTools()).tools.find(entry => entry.name === "scout_board_read")!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect((tool._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri).toBe(SCOUT_BOARD_APP_URI);
    const result = await client.callTool({ name: "scout_board_read", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      boards: [{ id: "delivery", isDefault: true }],
      board: { id: "delivery" },
      cards: [{ workId: "work-1", url: "http://scout.test/work/work-1", claim: { claimantName: "Builder", status: "active", leaseGeneration: 3 } }],
    });
    await client.callTool({ name: "scout_board_read", arguments: { boardId: "delivery", column: "doing", perColumn: 5, cursor: "c1" } });
    expect(reads).toEqual([
      { boardId: "default", query: {} },
      { boardId: "delivery", query: { column: "doing", perColumn: 5, cursor: "c1" } },
    ]);
  });
});

test("scout_task_claim, renew and release send one action each as the resolved sender", async () => {
  const sent: WorkClaimRequest[] = [];
  const lease = (leaseGeneration: number, leaseExpiresAt: number) =>
    ({ claimantId: "agent.builder", sessionAddress: "session-9", leaseGeneration, claimedAt: 10, renewedAt: 10, leaseExpiresAt });
  await withTools({
    sessionAddress: () => "session-9",
    claim: async request => {
      sent.push(request);
      if (request.action === "release") return { workId: request.workId, action: "release", claim: null };
      return { workId: request.workId, action: request.action ?? "claim", ownerId: "agent.builder",
        claim: lease(1, request.action === "renew" ? 90_000 : 70_010), ...(request.action === "renew" ? { renewed: true } : {}) };
    },
  }, async client => {
    const names = (await client.listTools()).tools.map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining(["scout_task_claim", "scout_task_renew", "scout_task_release"]));
    expect(names).not.toContain("work_claim");

    const claimed = await client.callTool({ name: "scout_task_claim", arguments: { workId: "work-1", leaseMs: 70_000 } });
    expect(claimed.isError).toBeFalsy();
    expect(claimed.structuredContent).toEqual({
      senderId: "agent.builder", workId: "work-1", action: "claim", ownerId: "agent.builder", renewed: false, claim: lease(1, 70_010),
    });
    const renewed = await client.callTool({ name: "scout_task_renew", arguments: { workId: "work-1", leaseGeneration: 1 } });
    expect(renewed.structuredContent).toMatchObject({ action: "renew", renewed: true, claim: { leaseExpiresAt: 90_000 } });
    const released = await client.callTool({ name: "scout_task_release", arguments: { workId: "work-1", leaseGeneration: 1 } });
    expect(released.structuredContent).toMatchObject({ action: "release", claim: null, ownerId: null });
    expect(sent).toEqual([
      { workId: "work-1", actorId: "agent.builder", action: "claim", leaseMs: 70_000, sessionAddress: "session-9" },
      { workId: "work-1", actorId: "agent.builder", action: "renew", leaseGeneration: 1, sessionAddress: "session-9" },
      { workId: "work-1", actorId: "agent.builder", action: "release", leaseGeneration: 1 },
    ]);
  });
});

test("scout_task_claim reports a held item as a tool error that names the holder", async () => {
  const conflict: WorkClaimConflict = {
    error: "work-1 is held by agent.other", code: "work_claim_held", workId: "work-1", retryAfterMs: 4_000, hint: "Wait for the lease to end.",
    holder: { claimantId: "agent.other", leaseGeneration: 2, claimedAt: 1, renewedAt: 1, leaseExpiresAt: 5_000 },
  };
  await withTools({
    claim: async () => { throw Object.assign(new Error(conflict.error), { conflict }); },
  }, async client => {
    // Listing first makes the client check results against the output schema, as a real host does.
    await client.listTools();
    const result = await client.callTool({ name: "scout_task_claim", arguments: { workId: "work-1" } });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      senderId: "agent.builder", code: "work_claim_held", retryAfterMs: 4_000, holder: { claimantId: "agent.other" },
    });
  });
});

test("scout_task_claim does not hide a failure that is not a claim conflict", async () => {
  await withTools({ claim: async () => { throw new Error("runtime is not reachable"); } }, async client => {
    const result = await client.callTool({ name: "scout_task_claim", arguments: { workId: "work-1" } });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain("runtime is not reachable");
  });
});

test("the board page refreshes through an app-only snapshot that returns the same read", async () => {
  const server = new McpServer({ name: "test", version: "1" });
  registerScoutMcpApps(server, {
    getFlight: async () => null,
    readFlightTail: async () => [],
    listRecentFlights: async () => [],
    listShows: async () => [],
    readBoard: input => readBoardForTool({ readBoard: async boardId => ({ ...board, board: { ...board.board, id: boardId } }) }, input),
  });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const tool = (await client.listTools()).tools.find(entry => entry.name === "scout_board_snapshot")!;
    expect((tool._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(["app"]);
    const result = await client.callTool({ name: "scout_board_snapshot", arguments: { boardId: "delivery" } });
    expect(result.structuredContent).toMatchObject({ board: { id: "delivery" }, cards: [{ workId: "work-1", url: null }] });
  } finally { await client.close(); await server.close(); }
});

test("lean+tasks compositions expose scout_board_read, the board HTML resource, and app-only scout_board_snapshot refresh", async () => {
  for (const profile of ["lean,tasks", "lean,apps,tasks", "lean,board,tasks"]) {
    const env = { OPENSCOUT_MCP_PROFILE: profile, OPENSCOUT_WEB_ORIGIN: "http://127.0.0.1:43120" };
    const server = createScoutMcpServer({
      defaultCurrentDirectory: "/tmp",
      env,
      dependencies: {
        resolveBrokerUrl: () => "http://127.0.0.1:43110",
        readBoard: async (boardId) => ({ ...board, board: { ...board.board, id: boardId ?? board.board.id } }),
      },
    });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const listed = (await client.listTools()).tools;
      const listedNames = listed.map(tool => tool.name).sort();
      expect(listedNames).toEqual(describeLocalMcpProfile(profile, {}).tools);

      const boardReadTool = listed.find(tool => tool.name === "scout_board_read");
      expect((boardReadTool?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri).toBe(SCOUT_BOARD_APP_URI);

      const snapshotTool = listed.find(tool => tool.name === "scout_board_snapshot");
      expect(snapshotTool).toBeDefined();
      expect((snapshotTool?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(["app"]);

      const readResult = await client.callTool({ name: "scout_board_read", arguments: { boardId: "delivery" } });
      expect(readResult.isError).not.toBe(true);
      expect(readResult.structuredContent).toMatchObject({ board: { id: "delivery" }, cards: [{ workId: "work-1" }] });

      const resource = await client.readResource({ uri: SCOUT_BOARD_APP_URI });
      const html = (resource.contents[0] as { text?: string } | undefined)?.text ?? "";
      expect(html).toContain("scout_board_snapshot");

      const refreshResult = await client.callTool({ name: "scout_board_snapshot", arguments: { boardId: "delivery" } });
      expect(refreshResult.isError).not.toBe(true);
      expect(refreshResult.structuredContent).toMatchObject({ board: { id: "delivery" }, cards: [{ workId: "work-1" }] });
    } finally {
      await client.close();
      await server.close();
    }
  }

  // Standalone lean remains strictly five tools without board tools.
  const leanServer = createScoutMcpServer({
    defaultCurrentDirectory: "/tmp",
    env: { OPENSCOUT_MCP_PROFILE: "lean" },
  });
  const leanClient = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([leanServer.connect(a), leanClient.connect(b)]);
  try {
    const leanNames = (await leanClient.listTools()).tools.map(tool => tool.name).sort();
    expect(leanNames).toEqual(["ask", "invocations_wait", "reply", "scout_query", "show"]);
  } finally {
    await leanClient.close();
    await leanServer.close();
  }
});

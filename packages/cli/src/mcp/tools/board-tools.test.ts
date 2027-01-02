import { CHECKPOINT_SCHEMA } from "@openscout/protocol";
import { expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BoardCard, BoardListResponse, BoardRead, BoardReadQuery, WorkClaimConflict, WorkClaimRequest, WorkSwarmPlanResponse, WorkTaskCheckpoint } from "@openscout/protocol";
import { readBoardForTool, registerBoardTools, type BoardToolDeps } from "./board-tools.ts";
import { codexProfile, describeLocalMcpProfile } from "../local-tool-profile.ts";
import { registerScoutMcpApps, SCOUT_BOARD_APP_URI, SCOUT_FLIGHT_TAIL_APP_URI } from "../mcp-apps.ts";
import { createScoutMcpServer } from "../scout-mcp.ts";

const card: BoardCard = {
  workId: "work-1", column: "doing", revision: 2, reviewPending: false, next: ["review"],
  title: "Ship the board", summary: null, state: "working", acceptanceState: "none", priority: null,
  ownerId: "agent.builder", ownerName: "Builder", ownerHarness: "claude", nextMoveOwnerId: null, nextMoveOwnerName: null,
  conversationId: null, parentId: null, parentTitle: null, createdAt: 1, updatedAt: 2,
  lastMeaningfulAt: 2, lastMeaningfulSummary: null, source: null, activeFlight: null,
  claim: { claimantId: "agent.builder", claimantName: "Builder", claimantHarness: "claude", leaseGeneration: 3, leaseExpiresAt: 900, status: "active" },
};

const checkpoint: WorkTaskCheckpoint = {
  id: "cp-1", parentCheckpointId: null, workId: card.workId, leaseGeneration: 3, actorId: "agent.builder",
  createdAt: 100, status: "review", summary: "Ready for review", branch: "topic", headCommit: "a".repeat(40),
  contentSha256: "b".repeat(64), contextPaths: ["src/main.ts"], artifacts: [{ path: "report.txt", sha256: null }],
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
    planWorkSwarm: async () => { throw new Error("Unexpected plan"); },
    checkpointWorkItem: async () => { throw new Error("Unexpected checkpoint"); },
    claim: async request => ({ workId: request.workId, action: request.action ?? "claim", claim: null }),
    resolveSender: async senderId => senderId ?? "agent.builder",
    ...deps,
  });
  return withClient(server, run);
}

async function withClient<T>(server: McpServer, run: (client: Client) => Promise<T>) {
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try { return await run(client); } finally { await client.close(); await server.close(); }
}

async function withBoardBroker(
  respond: (path: string, body: Record<string, unknown>) => Response,
  run: (client: Client) => Promise<void>,
) {
  const broker = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      return respond(new URL(request.url).pathname, await request.json() as Record<string, unknown>);
    },
  });
  try {
    const server = createScoutMcpServer({
      defaultCurrentDirectory: "/tmp",
      env: { OPENSCOUT_MCP_PROFILE: "lean,tasks", CODEX_THREAD_ID: "session-9" },
      dependencies: { resolveBrokerUrl: () => broker.url.origin, resolveSenderId: async () => "agent.builder" },
    });
    await withClient(server, async client => {
      await client.listTools(); // Validate structured successes and errors against the advertised schemas.
      await run(client);
    });
  } finally { broker.stop(true); }
}

test("board_read returns the board with each card's claim and web link, and is read-only", async () => {
  const reads: Array<{ boardId: string; query: BoardReadQuery }> = [];
  await withTools({
    readBoard: async (boardId, query) => { reads.push({ boardId, query }); return board; },
    resolveWorkUrl: workId => `http://scout.test/work/${workId}`,
  }, async client => {
    const tool = (await client.listTools()).tools.find(entry => entry.name === "board_read")!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect((tool._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri).toBe(SCOUT_BOARD_APP_URI);
    const result = await client.callTool({ name: "board_read", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      boards: [{ id: "delivery", isDefault: true }],
      board: { id: "delivery" },
      cards: [{ workId: "work-1", url: "http://scout.test/work/work-1", claim: { claimantName: "Builder", status: "active", leaseGeneration: 3 } }],
    });
    await client.callTool({ name: "board_read", arguments: { boardId: "delivery", column: "doing", perColumn: 5, cursor: "c1" } });
    expect(reads).toEqual([
      { boardId: "default", query: {} },
      { boardId: "delivery", query: { column: "doing", perColumn: 5, cursor: "c1" } },
    ]);
  });
});

test("board_read exposes swarm readiness, lane head, upstream context and attempt history", async () => {
  const swarm: NonNullable<BoardCard["swarm"]> = {
    rootWorkId: "root", key: "build", lane: "cli", stage: "build", needs: ["work-0"], feedsBackTo: [],
    unmetNeeds: ["work-0"], loopTargets: [], readiness: "waiting", preferredHarness: "codex", preferredModel: null,
    contextPaths: ["src/main.ts"], latestCheckpoint: checkpoint, laneHeadCommit: checkpoint.headCommit,
    upstreamContext: [{ workId: "work-0", title: "Design", state: "working", summary: null, checkpointId: null,
      branch: null, headCommit: null, contentSha256: null, contextPaths: ["design.md"] }],
    attempts: [{ leaseGeneration: 3, actorId: "agent.builder", startedAt: 10, endedAt: 100, outcome: "review", checkpointId: "cp-1" }],
  };
  await withTools({ readBoard: async () => ({ ...board, cards: [{ ...card, claim: null, state: "waiting", swarm }] }) }, async client => {
    await client.listTools();
    const result = await client.callTool({ name: "board_read", arguments: {} });
    expect(result.structuredContent).toMatchObject({ cards: [{ swarm }] });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain("readiness=waiting");
    expect(text).toContain("unmetNeeds=work-0");
    expect(text).toContain(`laneHeadCommit=${checkpoint.headCommit}`);
  });
});

test("board_plan posts a single graph and task_checkpoint publishes the caller's fenced review", async () => {
  const plan = {
    title: "Ship", parentId: "outer", requestId: "plan-1", deputizeLead: true,
    tasks: [
      { key: "build", title: "Build", lane: "cli", priority: "high", harness: "codex", contextPaths: ["src/main.ts"] },
      { key: "check", title: "Check", needs: ["build"], feedsBackTo: ["build"] },
    ],
  };
  const planned: WorkSwarmPlanResponse = {
    title: plan.title, rootWorkId: "root", parentWorkId: "outer", deputizeLead: true, readyWorkIds: ["work-1"], backEdges: [],
    tasks: [
      { key: "build", title: "Build", workId: "work-1", lane: "cli", stage: null, readiness: "ready",
        needs: [], unmetNeeds: [], feedsBackTo: [], contextPaths: ["src/main.ts"] },
      { key: "check", title: "Check", workId: "work-2", lane: null, stage: null, readiness: "waiting",
        needs: ["work-1"], unmetNeeds: ["work-1"], feedsBackTo: ["work-1"], contextPaths: [] },
    ],
  };
  const publish = {
    workId: "work-1", requestId: "review-1", leaseGeneration: 3, status: "review", summary: checkpoint.summary,
    expectedHeadCommit: null, headCommit: checkpoint.headCommit, branch: "topic", contextPaths: checkpoint.contextPaths,
    artifacts: checkpoint.artifacts, reopenFeedbackTargets: true,
    verification: {
      schema: CHECKPOINT_SCHEMA, createdAt: 100, assets: [], source: null, note: null, missing: ["base_unknown"],
      subject: { vcs: "git", objectFormat: "sha1", head: checkpoint.headCommit, base: null, remotes: [], branch: "topic", dirty: false },
      checks: [{ command: "bun test", cwd: ".", exitCode: 0, revision: checkpoint.headCommit, evidence: "observed", durationMs: 10 }],
    },
  };
  const receipt = { workId: "work-1", state: "review", checkpoint, claimReleased: true, newlyReadyWorkIds: [], reopenedFeedbackWorkIds: [] };
  const sent: unknown[] = [];
  await withBoardBroker((path, body) => {
    sent.push({ path, body });
    return Response.json(path === "/v1/work/plan" ? planned : receipt);
  }, async client => {
    const result = await client.callTool({ name: "board_plan", arguments: plan });
    // A runtime that cannot list its hosts still gets the plan its receipt.
    const [build, check] = planned.tasks;
    expect(result.structuredContent).toMatchObject({ ...planned, localHost: null, tasks: [
      { ...build, harness: "codex", model: null, summary: null, host: null }, { ...check, harness: null, model: null, summary: null, host: null },
    ] });
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain("build (work-1)");
    expect((await client.callTool({ name: "task_checkpoint", arguments: { ...publish, verification: {} } })).isError).toBe(true);
    const published = await client.callTool({ name: "task_checkpoint", arguments: publish });
    expect(published.isError).not.toBe(true);
    expect(published.structuredContent).toMatchObject(receipt);
    const caller = { actorId: "agent.builder", sessionAddress: "session-9" };
    expect(sent).toEqual([
      { path: "/v1/work/plan", body: { ...plan, ...caller } },
      { path: "/v1/work/checkpoint", body: { ...publish, ...caller } },
    ]);
  });
});

test("board_plan says who does each task, its scope and its host, and opens the plan's card", async () => {
  const request = {
    title: "Ship", summary: "Import old boards.",
    tasks: [
      { key: "design", title: "Design", summary: "Write the spec.", lane: "Workstation.local", harness: "claude", model: "claude-opus-5-6" },
      { key: "build", title: "Build", lane: "build-host", needs: ["design"] },
      { key: "docs", title: "Docs", lane: "writing" },
    ],
  };
  const answer: WorkSwarmPlanResponse = {
    title: "Ship", rootWorkId: "root", parentWorkId: null, deputizeLead: false, readyWorkIds: ["work-1"], backEdges: [],
    tasks: request.tasks.map((task, i) => ({
      key: task.key, title: task.title, workId: `work-${i + 1}`, lane: task.lane, stage: null, readiness: "ready", needs: [], unmetNeeds: [], feedsBackTo: [], contextPaths: [],
    })),
  };
  const nodes = [{ id: "workstation-mesh", meshId: "mesh", name: "Workstation" }, { id: "build-host-mesh", meshId: "mesh", name: "Build host" }];
  const asked: unknown[] = [];
  const planWorkSwarm = async (body: unknown) => { asked.push(body); return answer; };
  await withTools({ planWorkSwarm, readHosts: async () => ({ localId: "workstation-mesh", nodes }) }, async client => {
    const tool = (await client.listTools()).tools.find(entry => entry.name === "board_plan")!;
    expect((tool._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri).toBe(SCOUT_FLIGHT_TAIL_APP_URI);
    const { structuredContent } = await client.callTool({ name: "board_plan", arguments: request });
    expect(structuredContent).toMatchObject({
      rootWorkId: "root", summary: "Import old boards.", localHost: "workstation",
      tasks: [
        { key: "design", workId: "work-1", lane: "Workstation.local", harness: "claude", model: "claude-opus-5-6", summary: "Write the spec.", host: "workstation" },
        { key: "build", harness: null, model: null, summary: null, host: "build-host" },
        { key: "docs", lane: "writing", host: null },
      ],
    });
    expect(asked).toEqual([{ ...request, actorId: "agent.builder" }]);
  });
  // The plan is saved by then, so a failed lookup costs only the host names. Codex has no card for it.
  await withTools({ planWorkSwarm, codex: true, readHosts: async () => { throw new Error("offline"); } }, async client => {
    expect((await client.listTools()).tools.find(entry => entry.name === "board_plan")!._meta).toBeUndefined();
    const { structuredContent, isError } = await client.callTool({ name: "board_plan", arguments: request });
    expect(isError).toBeFalsy();
    expect(structuredContent).toMatchObject({ localHost: null, tasks: [{ host: null }, { host: null }, { host: null }] });
  });
});

test("claim and checkpoint preserve HTTP 409 prerequisites and lane heads, including no published head", async () => {
  const unmet = { code: "work_claim_unmet_needs", unmetNeeds: ["work-0"], workId: "work-1", error: "Waiting", hint: "Finish dependencies." };
  const head = { code: "work_claim_head_conflict", workId: "work-1", error: "Stale head", hint: "Read the board." };
  await withBoardBroker((path, body) => {
    const conflict = path === "/v1/work/claim" || body.requestId === "needs"
      ? unmet
      : { ...head, currentHeadCommit: body.requestId === "empty" ? null : checkpoint.headCommit };
    return Response.json(conflict, { status: 409 });
  }, async client => {
    const claim = await client.callTool({ name: "task_claim", arguments: { workId: "work-1" } });
    expect(claim.isError).toBe(true);
    expect(JSON.parse((claim.content as Array<{ text: string }>)[0]!.text)).toMatchObject(unmet);
    for (const [requestId, conflict] of Object.entries({
      needs: unmet, stale: { ...head, currentHeadCommit: checkpoint.headCommit }, empty: { ...head, currentHeadCommit: null },
    })) {
      const result = await client.callTool({ name: "task_checkpoint", arguments: {
        workId: "work-1", requestId, leaseGeneration: 3, expectedHeadCommit: "c".repeat(40), summary: "Progress",
      } });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject(conflict);
      expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject(conflict);
    }
  });
});

test("task_claim, renew and release send one action each as the resolved sender", async () => {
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
    expect(names).toEqual(expect.arrayContaining(["task_claim", "task_renew", "task_release"]));
    expect(names).not.toContain("work_claim");

    const claimed = await client.callTool({ name: "task_claim", arguments: { workId: "work-1", leaseMs: 70_000, force: true } });
    expect(claimed.isError).toBeFalsy();
    expect(claimed.structuredContent).toEqual({
      senderId: "agent.builder", workId: "work-1", action: "claim", ownerId: "agent.builder", renewed: false, claim: lease(1, 70_010),
    });
    const renewed = await client.callTool({ name: "task_renew", arguments: { workId: "work-1", leaseGeneration: 1 } });
    expect(renewed.structuredContent).toMatchObject({ action: "renew", renewed: true, claim: { leaseExpiresAt: 90_000 } });
    const released = await client.callTool({ name: "task_release", arguments: { workId: "work-1", leaseGeneration: 1 } });
    expect(released.structuredContent).toMatchObject({ action: "release", claim: null, ownerId: null });
    expect(sent).toEqual([
      { workId: "work-1", actorId: "agent.builder", action: "claim", leaseMs: 70_000, force: true, sessionAddress: "session-9" },
      { workId: "work-1", actorId: "agent.builder", action: "renew", leaseGeneration: 1, sessionAddress: "session-9" },
      { workId: "work-1", actorId: "agent.builder", action: "release", leaseGeneration: 1 },
    ]);
  });
});

test("task_claim reports a held item as a tool error that names the holder", async () => {
  const conflict: WorkClaimConflict = {
    error: "work-1 is held by agent.other", code: "work_claim_held", workId: "work-1", retryAfterMs: 4_000, hint: "Wait for the lease to end.",
    holder: { claimantId: "agent.other", leaseGeneration: 2, claimedAt: 1, renewedAt: 1, leaseExpiresAt: 5_000 },
  };
  await withTools({
    claim: async () => { throw Object.assign(new Error(conflict.error), { conflict }); },
  }, async client => {
    // Listing first makes the client check results against the output schema, as a real host does.
    await client.listTools();
    const result = await client.callTool({ name: "task_claim", arguments: { workId: "work-1" } });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      senderId: "agent.builder", code: "work_claim_held", retryAfterMs: 4_000, holder: { claimantId: "agent.other" },
    });
  });
});

test("task_claim does not hide a failure that is not a claim conflict", async () => {
  await withTools({ claim: async () => { throw new Error("runtime is not reachable"); } }, async client => {
    const result = await client.callTool({ name: "task_claim", arguments: { workId: "work-1" } });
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
    readBoard: input => readBoardForTool({ readBoard: async (boardId, query) => {
      expect(query).toEqual({ filter: "claimed", perColumn: 2, column: "doing", cursor: "next" });
      return { ...board, filter: query.filter, board: { ...board.board, id: boardId } };
    } }, input),
  });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const tool = (await client.listTools()).tools.find(entry => entry.name === "scout_board_snapshot")!;
    expect((tool._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(["app"]);
    const result = await client.callTool({ name: "scout_board_snapshot", arguments: { boardId: "delivery", filter: "claimed", perColumn: 2, column: "doing", cursor: "next" } });
    expect(result.structuredContent).toMatchObject({ filter: "claimed", board: { id: "delivery" }, cards: [{ workId: "work-1", url: null }] });
  } finally { await client.close(); await server.close(); }
});

test("lean+tasks compositions expose board_read, the board HTML resource, and app-only scout_board_snapshot refresh", async () => {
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

      const boardReadTool = listed.find(tool => tool.name === "board_read");
      expect((boardReadTool?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri).toBe(SCOUT_BOARD_APP_URI);

      const snapshotTool = listed.find(tool => tool.name === "scout_board_snapshot");
      expect(snapshotTool).toBeDefined();
      expect((snapshotTool?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(["app"]);

      const readResult = await client.callTool({ name: "board_read", arguments: { boardId: "delivery" } });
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
    expect(leanNames).toEqual(["ask", "execute", "query", "reply", "show", "wait"]);
  } finally {
    await leanClient.close();
    await leanServer.close();
  }
});

test("Codex keeps lean handoffs while the directory exposes only the local review and task tools", async () => {
  for (const directory of [true, false]) {
    const server = createScoutMcpServer({
      defaultCurrentDirectory: "/tmp",
      env: {},
      profile: codexProfile(directory),
      dependencies: { resolveBrokerUrl: () => "http://127.0.0.1:1" },
    });
    await withClient(server, async client => {
      const names = (await client.listTools()).tools.map(t => t.name).sort();
      const instructions = client.getInstructions() ?? "";
      if (directory) {
        expect(instructions).not.toContain("scout work --swarm");
        expect(instructions).not.toContain("scout-swarm/SKILL.md");
      } else {
        expect(instructions).toContain("scout work --swarm");
        expect(instructions).toContain("scout-swarm/SKILL.md");
        expect(instructions).not.toContain("work_start");
      }
      const checks = (await client.listTools()).tools.find(t => t.name === "checkpoint_review")!;
      expect(checks.inputSchema.properties).toHaveProperty("workId");
      expect(checks.inputSchema.properties).not.toHaveProperty("showId");
      const daily = describeLocalMcpProfile("codex", {}).tools;
      const optional = [
        "query", "ask", "reply", "wait", "execute",
        "task_handoff", "scout_handoff_snapshot", "scout_handoff_act",
        "view", "scout_view_snapshot", "scout_events_wait", "decision_read", "scout_decisions_snapshot",
      ];
      for (const name of optional) expect(names.includes(name)).toBe(!directory);
      expect(names).toEqual(directory ? daily.filter(name => !optional.includes(name)) : daily);
      expect((await client.listResources()).resources.map(r => r.uri).sort()).toEqual([
        "ui://scout/board.html",
        ...(directory ? [] : ["ui://scout/decision.html", "ui://scout/handoff.html"]),
        "ui://scout/radar.html", "ui://scout/show-preview.html", "ui://scout/verification.html",
        ...(directory ? [] : ["ui://scout/view.html"]),
      ]);
      const preview = await client.callTool({ name: "show", arguments: { title: "Review", content: "Draft plan" } });
      expect(preview.structuredContent).toMatchObject({ initialPreview: { content: "Draft plan" } });
      const ambiguous = await client.callTool({ name: "show", arguments: { title: "Review", path: "plan", content: "Draft" } });
      expect(ambiguous.isError).toBe(true);
    });
  }
});

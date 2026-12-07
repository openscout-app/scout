import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { AgentDefinition, AgentEndpoint, AgentState, NodeDefinition } from "@openscout/protocol";
import {
  AgentsCallService,
  type AgentsCallBoardConnection,
  type AgentsCallBoardPort,
  type AgentsCallRegistry,
  type CallReceivedEvent,
} from "./agents-call-service.js";
import type { AgentLabelProvider, AgentLabelProviderSubject } from "./agent-label-select.js";
import { OperationError } from "./operations/define-operation.js";
import { AGENTS_CALL_OPERATION } from "./operations/agents-call.js";

const LOCAL = "node-local";
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function agent(id: string, labels?: string[], metadata?: Record<string, unknown>): AgentDefinition {
  return {
    id, kind: "agent", displayName: id, definitionId: id, agentClass: "general", capabilities: [], wakePolicy: "on_demand",
    homeNodeId: LOCAL, authorityNodeId: LOCAL, advertiseScope: "local", ...(labels ? { labels } : {}), ...(metadata ? { metadata } : {}),
  } as AgentDefinition;
}
function endpoint(agentId: string, state: AgentState, extra: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return { id: `ep-${agentId}-${state}`, agentId, nodeId: LOCAL, harness: "claude", transport: "claude_stream_json", state,
    projectRoot: "/repos/scout", ...extra } as AgentEndpoint;
}

function fixture(options: { events?: boolean; board?: AgentsCallBoardPort; labelProviders?: AgentLabelProvider[] } = {}) {
  const db = new Database(":memory:");
  cleanup.push(() => db.close());
  let now = 1_800_000_000_000;
  const registry: { nodes: Record<string, NodeDefinition>; agents: Record<string, AgentDefinition>; endpoints: Record<string, AgentEndpoint> } = {
    nodes: {
      [LOCAL]: { id: LOCAL, meshId: "m", name: "mini", advertiseScope: "local" } as NodeDefinition,
      "node-peer": { id: "node-peer", meshId: "m", name: "studio", advertiseScope: "mesh" } as NodeDefinition,
    },
    agents: {},
    endpoints: {},
  };
  const add = (a: AgentDefinition, ...eps: AgentEndpoint[]) => {
    registry.agents[a.id] = a;
    for (const ep of eps) registry.endpoints[ep.id] = ep;
  };
  const events: CallReceivedEvent[] = [];
  let seq = 0;
  const timers: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = [];
  const service = new AgentsCallService({
    db, nodeId: LOCAL, operatorId: "operator",
    registry: () => registry as AgentsCallRegistry,
    emitCallReceived: options.events === false ? undefined : (event) => { events.push(event); },
    ...(options.board ? { board: options.board } : {}),
    ...(options.labelProviders ? { labelProviders: options.labelProviders } : {}),
    schedule: (run, delayMs) => {
      const timer = { run, delayMs, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
    now: () => now,
    createId: () => `call-${++seq}`,
  });
  return { service, registry, add, events, db, timers, advance: (ms: number) => { now += ms; } };
}

type BoardPost = Parameters<AgentsCallBoardPort["post"]>[0];
function fakeBoard(connections: AgentsCallBoardConnection[] = [{ id: "team", url: "https://board.example/b", channels: ["scout/calls"] }]) {
  const posts: BoardPost[] = [];
  const state = { fail: false };
  const board: AgentsCallBoardPort = {
    connections: async () => connections,
    post: async (request) => {
      if (state.fail) throw new Error("board said 503");
      posts.push(request);
      return { messageId: `msg-${posts.length}` };
    },
  };
  return { board, posts, state };
}

const input = (extra: Record<string, unknown>) => AGENTS_CALL_OPERATION.input.parse({ select: "*", body: "Which branch?", ...extra });

async function expectOperationError(promise: Promise<unknown>, code: string) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).code).toBe(code);
    return error as OperationError;
  }
  throw new Error(`expected OperationError ${code}`);
}

describe("AgentsCallService", () => {
  test("resolves a selector, skips unreachable candidates with reasons, and emits one event per validated agent", async () => {
    const f = fixture();
    f.add(agent("a-builder", ["team:studio"], { branch: "feat/x" }), endpoint("a-builder", "idle"));
    f.add(agent("b-reviewer", ["team:studio"]), endpoint("b-reviewer", "offline"));
    f.add(agent("c-remote", ["team:studio"]), endpoint("c-remote", "idle", { nodeId: "node-peer" }));
    f.add(agent("d-ghost", ["team:studio"]), endpoint("d-ghost", "idle", { nodeId: "node-unknown" }));
    f.add(agent("e-other", ["team:infra"]), endpoint("e-other", "idle"));
    f.add(agent("f-retired", ["team:studio"]), endpoint("f-retired", "superseded"));
    f.add(agent("g-caller", ["team:studio"]), endpoint("g-caller", "working"));
    // A live endpoint wins over a stale preferred one.
    f.add(agent("h-codex", ["team:studio"]), endpoint("h-codex", "stopped", { preferred: true }), endpoint("h-codex", "active", { harness: "codex" }));

    const call = await f.service.call(input({ select: "team:studio", from: "g-caller" }));
    expect(call.id).toBe("call-1");
    expect(call.state).toBe("open");
    expect(call.agents.map((a) => [a.agentId, a.state, a.reason ?? ""])).toEqual([
      ["a-builder", "pending", ""],
      ["b-reviewer", "skipped", "endpoint offline"],
      ["c-remote", "skipped", "remote host: direct delivery reaches agents on this host only"],
      ["d-ghost", "skipped", "unknown host node-unknown"],
      ["g-caller", "skipped", "caller: the calling agent is not sent its own call"],
      ["h-codex", "pending", ""],
    ]);
    expect(call.summary).toEqual({ matched: 6, pending: 2, replied: 0, silent: 0, skipped: 4 });
    expect(call.agents[0]).toMatchObject({ host: "mini", harness: "claude", project: "scout" });
    expect(call.agents[0]!.labels).toContain("branch:feat/x");
    expect(call.agents[5]!.harness).toBe("codex");
    expect(f.events.map((e) => e.agentId)).toEqual(["a-builder", "h-codex"]);
    expect(f.events[0]).toMatchObject({ callId: "call-1", select: "team:studio", body: "Which branch?" });
    expect(f.events[0]!.replyWith).toContain("agents_call_reply");

    // Built-in labels select too.
    const byHost = await f.service.call(input({ select: "host:studio", dryRun: true }));
    expect(byHost.agents.map((a) => a.agentId)).toEqual(["c-remote"]);
    // One host label, the node name; the node id still matches.
    expect(byHost.agents[0]!.labels.filter((l) => l.startsWith("host:"))).toEqual(["host:studio"]);
    const byNodeId = await f.service.call(input({ select: "host:node-peer", dryRun: true }));
    expect(byNodeId.agents.map((a) => a.agentId)).toEqual(["c-remote"]);
    // A node with no name is labelled by its id.
    expect(call.agents.find((a) => a.agentId === "d-ghost")!.labels).toContain("host:node-unknown");
  });

  test("dryRun resolves without sending or storing; over-limit selectors are refused", async () => {
    const f = fixture();
    for (const id of ["a", "b", "c"]) f.add(agent(id), endpoint(id, "idle"));
    const dry = await f.service.call(input({ dryRun: true }));
    expect(dry.dryRun).toBe(true);
    expect(dry.summary.matched).toBe(3);
    expect(dry.agents.every((a) => a.state === "pending" && a.deliveredAt === undefined)).toBe(true);
    expect(f.events).toHaveLength(0);
    expect(await f.service.status({ reconcile: false, limit: 20 })).toEqual({ calls: [] });

    const refused = await expectOperationError(f.service.call(input({ limit: 2 })), "selector_too_broad");
    expect(refused.status).toBe(422);
    expect(f.events).toHaveLength(0);
    await expectOperationError(f.service.call(input({ select: "host:" })), "invalid_selector");
    await expectOperationError(f.service.call(input({ via: "room" })), "via_not_available");
    await expectOperationError(f.service.call(input({ via: "board" })), "board_unavailable");
  });

  test("without MCP events a call can only be a dry run", async () => {
    const f = fixture({ events: false });
    f.add(agent("a"), endpoint("a", "idle"));
    await expectOperationError(f.service.call(input({})), "call_events_unavailable");
    expect((await f.service.call(input({ dryRun: true }))).summary.matched).toBe(1);
  });

  test("first reply is the answer, later ones are follow-ups, the window marks the rest silent", async () => {
    const f = fixture();
    for (const id of ["a", "b", "c"]) f.add(agent(id), endpoint(id, "idle"));
    f.add(agent("z"), endpoint("z", "offline"));
    const call = await f.service.call(input({ window: 60 }));

    f.advance(5_000);
    const first = await f.service.reply({ id: call.id, text: "On main.", agentId: "a" });
    expect(first.agents[0]).toMatchObject({ state: "replied", reply: "On main.", repliedAt: call.createdAt + 5_000 });
    f.advance(1_000);
    const again = await f.service.reply({ id: call.id, text: "Pushed now.", agentId: "a" });
    expect(again.agents[0]!.reply).toBe("On main.");
    expect(again.agents[0]!.followUps).toEqual([{ text: "Pushed now.", at: call.createdAt + 6_000 }]);

    await expectOperationError(f.service.reply({ id: call.id, text: "hi" }), "replying_agent_required");
    await expectOperationError(f.service.reply({ id: call.id, text: "hi", agentId: "stranger" }), "not_called");
    await expectOperationError(f.service.reply({ id: call.id, text: "hi", agentId: "z" }), "not_called");
    await expectOperationError(f.service.reply({ id: "call-missing", text: "hi", agentId: "a" }), "call_not_found");

    await f.service.reply({ id: call.id, text: "Feature branch.", agentId: "b" });
    f.advance(60_000);
    const status = await f.service.status({ id: call.id, reconcile: true, limit: 20 });
    if (!("id" in status)) throw new Error("status with an id returns the call record");
    expect(status.state).toBe("closed");
    expect(status.summary).toEqual({ matched: 4, pending: 0, replied: 2, silent: 1, skipped: 1 });
    expect(status.agents.find((a) => a.agentId === "c")!.state).toBe("silent");
    expect(status).not.toHaveProperty("call");
    await expectOperationError(f.service.reply({ id: call.id, text: "late", agentId: "c" }), "call_closed");

    const listed = await f.service.status({ reconcile: false, limit: 20 });
    if (!("calls" in listed)) throw new Error("status without an id lists calls");
    expect(listed.calls.map((c) => c.id)).toEqual([call.id]);
  });

  test("a call that reaches nobody closes at once", async () => {
    const f = fixture();
    f.add(agent("z"), endpoint("z", "offline"));
    const call = await f.service.call(input({}));
    expect(call.state).toBe("closed");
    expect(call.summary).toMatchObject({ matched: 1, skipped: 1 });
  });
});

describe("AgentsCallService via board", () => {
  test("posts one labelled root, pokes agents with the board reference, threads replies, and posts one closing summary", async () => {
    const b = fakeBoard();
    const f = fixture({ board: b.board });
    for (const id of ["a", "b", "c"]) f.add(agent(id), endpoint(id, "idle"));
    f.add(agent("z"), endpoint("z", "offline"));

    const call = await f.service.call(input({ via: "board", window: 60, select: "harness:claude" }));
    expect(b.posts).toHaveLength(1);
    const root = b.posts[0]!;
    expect(root).toMatchObject({ connectionId: "team", channel: "scout/calls", idempotencyKey: "agents-call:call-1:root" });
    expect(root.replyToMessageId).toBeUndefined();
    expect(root.labels).toEqual({ "scout.call": "call-1", "scout.select": "harness:claude" });
    expect(root.text.split("\n")[0]).toBe('Scout call call-1: 4 agents matched "harness:claude"; 3 called, 1 skipped. Replies thread here for 60s.');
    expect(root.text).toEndWith("\n\nWhich branch?");
    expect(call.board).toMatchObject({ connectionId: "team", channel: "scout/calls", messageId: "msg-1", url: "https://board.example/b" });
    expect(f.events.map((e) => e.agentId)).toEqual(["a", "b", "c"]);
    expect(f.events[0]).toMatchObject({ boardRef: "board:team:scout/calls", boardMessageId: "msg-1", boardUrl: "https://board.example/b" });
    // The close timer is armed for the window.
    expect(f.timers.at(-1)!.delayMs).toBe(60_050);

    await f.service.reply({ id: call.id, text: "On feat/x.", agentId: "a" });
    await f.service.reply({ id: call.id, text: "Pushed now.", agentId: "a" });
    expect(b.posts.slice(1).map((post) => [post.replyToMessageId, post.labels, post.idempotencyKey, post.text.split("\n")[0]])).toEqual([
      ["msg-1", { "scout.call": "call-1", "scout.call.agent": "a" }, "agents-call:call-1:a:0", "a replied (call call-1):"],
      ["msg-1", { "scout.call": "call-1", "scout.call.agent": "a" }, "agents-call:call-1:a:1", "a followed up (call call-1):"],
    ]);
    expect(b.posts[1]!.text).toEndWith("\n\nOn feat/x.");

    await f.service.reply({ id: call.id, text: "Main.", agentId: "b" });
    f.advance(60_000);
    // The armed timer closes the call without anyone reading it.
    f.timers.filter((timer) => !timer.cancelled).at(-1)!.run();
    await f.service.settleBoardWrites();
    const closing = b.posts.at(-1)!;
    expect(closing).toMatchObject({ replyToMessageId: "msg-1", labels: { "scout.call": "call-1" }, idempotencyKey: "agents-call:call-1:closed" });
    expect(closing.text).toBe("Scout call call-1 closed: 2 replied, 1 silent, 1 skipped. Silent: c.");
    const count = b.posts.length;
    f.service.reconcile();
    await f.service.status({ id: call.id, reconcile: true, limit: 20 });
    await f.service.settleBoardWrites();
    expect(b.posts).toHaveLength(count);
    const final = f.service.read(call.id)!;
    expect(final.state).toBe("closed");
    expect(final.boardError).toBeUndefined();
  });

  test("a board failure on a reply is recorded, not thrown, and the reply is kept", async () => {
    const b = fakeBoard();
    const f = fixture({ board: b.board });
    f.add(agent("a"), endpoint("a", "idle"));
    const call = await f.service.call(input({ via: "board" }));
    b.state.fail = true;
    const replied = await f.service.reply({ id: call.id, text: "On main.", agentId: "a" });
    expect(replied.agents[0]).toMatchObject({ state: "replied", reply: "On main." });
    expect(replied.boardError).toContain("board said 503");
    expect(b.posts).toHaveLength(1);
  });

  test("a failed root post sends and stores nothing", async () => {
    const b = fakeBoard();
    b.state.fail = true;
    const f = fixture({ board: b.board });
    f.add(agent("a"), endpoint("a", "idle"));
    const error = await expectOperationError(f.service.call(input({ via: "board" })), "board_post_failed");
    expect(error.status).toBe(502);
    expect(f.events).toHaveLength(0);
    expect(await f.service.status({ reconcile: false, limit: 20 })).toEqual({ calls: [] });
  });

  test("dryRun with via board reports the post and posts nothing", async () => {
    const b = fakeBoard();
    const f = fixture({ board: b.board });
    f.add(agent("a"), endpoint("a", "idle"));
    const dry = await f.service.call(input({ via: "board", dryRun: true }));
    expect(b.posts).toHaveLength(0);
    expect(f.events).toHaveLength(0);
    expect(dry.board).toMatchObject({ connectionId: "team", channel: "scout/calls", labels: { "scout.select": "*" } });
    expect(dry.board!.messageId).toBeUndefined();
    expect(dry.board!.text).toStartWith("Scout call call-dry-");
  });

  test("a call that reaches nobody still posts its root and closing summary", async () => {
    const b = fakeBoard();
    const f = fixture({ board: b.board });
    f.add(agent("z"), endpoint("z", "offline"));
    const call = await f.service.call(input({ via: "board" }));
    expect(call.state).toBe("closed");
    expect(b.posts.map((post) => post.text.split("\n")[0])).toEqual([
      'Scout call call-1: 1 agent matched "*"; 0 called, 1 skipped. Replies thread here for 1800s.',
      "Scout call call-1 closed: 0 replied, 0 silent, 1 skipped.",
    ]);
  });

  test("picks the only connection and channel, else refuses with the choices", async () => {
    const two = fakeBoard([
      { id: "team", channels: ["scout/calls", "scout/ops"] },
      { id: "home", channels: ["general"] },
    ]);
    const f = fixture({ board: two.board });
    f.add(agent("a"), endpoint("a", "idle"));
    const required = await expectOperationError(f.service.call(input({ via: "board", dryRun: true })), "board_connection_required");
    expect(required.fix).toContain("team (channels: scout/calls, scout/ops); home (channels: general)");
    await expectOperationError(f.service.call(input({ via: "board", dryRun: true, board: { connectionId: "nope" } })), "board_connection_unknown");
    await expectOperationError(f.service.call(input({ via: "board", dryRun: true, board: { connectionId: "team" } })), "board_channel_required");
    await expectOperationError(f.service.call(input({ via: "board", dryRun: true, board: { connectionId: "team", channel: "x" } })), "board_channel_unknown");
    const home = await f.service.call(input({ via: "board", dryRun: true, board: { connectionId: "home" } }));
    expect(home.board).toMatchObject({ connectionId: "home", channel: "general" });
    await expectOperationError(f.service.call(input({ board: { connectionId: "home" } })), "board_requires_via_board");

    const none = fixture({ board: fakeBoard([]).board });
    none.add(agent("a"), endpoint("a", "idle"));
    await expectOperationError(none.service.call(input({ via: "board", dryRun: true })), "board_not_connected");
  });
});

describe("AgentsCallService label providers", () => {
  function provider(labels: Record<string, Array<[string, string?]>>, warnings: string[] = []) {
    const seen: AgentLabelProviderSubject[][] = [];
    const value: AgentLabelProvider = {
      id: "open-pr",
      keys: ["has", "pr"],
      resolve: async (subjects) => {
        seen.push([...subjects]);
        return { labels: new Map(Object.entries(labels)), warnings };
      },
    };
    return { value, seen };
  }

  test("asks a provider only when the selector names its keys, and only about agents passing the other terms", async () => {
    const p = provider({ a: [["has", "open-pr"], ["pr", "2705"]] }, ["has:open-pr: gh pr list --repo o/r failed (gh missing); its agents get no pr labels."]);
    const f = fixture({ labelProviders: [p.value] });
    f.add(agent("a", undefined, { branch: "feat/x" }), endpoint("a", "idle", { cwd: "/repos/scout-x" }));
    f.add(agent("b"), endpoint("b", "idle"));
    f.add(agent("c"), endpoint("c", "idle", { harness: "codex" }));
    f.add(agent("r"), endpoint("r", "idle", { nodeId: "node-peer" }));

    const plain = await f.service.call(input({ select: "harness:claude", dryRun: true }));
    expect(p.seen).toHaveLength(0);
    expect(plain.warnings).toEqual([]);

    const prs = await f.service.call(input({ select: "has:open-pr harness:claude" }));
    expect(p.seen).toHaveLength(1);
    expect(p.seen[0]!.map((s) => s.agentId).sort()).toEqual(["a", "b", "r"]);
    expect(p.seen[0]!.find((s) => s.agentId === "a")).toMatchObject({ local: true, branch: "feat/x", checkoutPaths: ["/repos/scout-x", "/repos/scout"] });
    expect(p.seen[0]!.find((s) => s.agentId === "r")).toMatchObject({ local: false, checkoutPaths: [] });
    expect(prs.agents.map((a) => a.agentId)).toEqual(["a"]);
    expect(prs.agents[0]!.labels).toEqual(expect.arrayContaining(["has:open-pr", "pr:2705"]));
    expect(prs.warnings).toEqual(["has:open-pr: gh pr list --repo o/r failed (gh missing); its agents get no pr labels."]);
    // Stored with the call.
    expect(f.service.read(prs.id)!.warnings).toEqual(prs.warnings);

    const byNumber = await f.service.call(input({ select: "pr:2705", dryRun: true }));
    expect(byNumber.agents.map((a) => a.agentId)).toEqual(["a"]);
  });

  test("a provider that throws becomes a warning, not a failed call", async () => {
    const f = fixture({
      labelProviders: [{ id: "open-pr", keys: ["has", "pr"], resolve: async () => { throw new Error("boom"); } }],
    });
    f.add(agent("a"), endpoint("a", "idle"));
    const call = await f.service.call(input({ select: "!has:open-pr", dryRun: true }));
    expect(call.agents.map((a) => a.agentId)).toEqual(["a"]);
    expect(call.warnings).toEqual(["open-pr: labels has, pr unavailable (boom)."]);
  });
});

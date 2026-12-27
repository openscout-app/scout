import { describe, expect, test } from "bun:test";

import { WORK_SWARM_NODE_METADATA_KEY, type CollaborationEvent, type CollaborationRecord, type FlightRecord, type InvocationRequest, type WorkItemRecord } from "@openscout/protocol";

import { createInMemoryControlRuntime } from "./broker.js";
import { BrokerBoardService, type BoardRegistryView } from "./broker-boards.js";
import { boardTestStore } from "./test-support/board-store.js";
import { BrokerWorkLifecycleService, WorkLifecycleError, WorkLifecycleRegistry } from "./broker-work-lifecycles.js";

function workItem(input: Partial<WorkItemRecord> = {}): WorkItemRecord {
  return {
    id: "work-1", kind: "work_item", title: "Ship the board", createdById: "operator", ownerId: "agent-1",
    nextMoveOwnerId: "agent-1", state: "open", acceptanceState: "none", createdAt: 100, updatedAt: 100, ...input,
  };
}

function invocation(id: string, workId: string): InvocationRequest {
  return {
    id, origin: { kind: "cli" } as never, requesterId: "operator", requesterNodeId: "node-1", targetAgentId: "agent-1",
    action: "consult", task: "Do it", collaborationRecordId: workId, ensureAwake: false, stream: false, createdAt: 100,
  } as InvocationRequest;
}

async function setup(records: CollaborationRecord[]) {
  const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
  for (const record of records) await runtime.upsertCollaboration(record);
  const durableStore = boardTestStore();
  const registry = new WorkLifecycleRegistry();
  const work = new BrokerWorkLifecycleService({
    registry, durableStore, runtime,
    listEvents: () => [],
    listWorkItems: () => Object.values(runtime.peek().collaborationRecords).filter((r): r is WorkItemRecord => r.kind === "work_item"),
    childrenOf: () => [],
    createId: (prefix) => `${prefix}-1`,
    operatorActorId: "operator",
    now: () => 10_000,
  });
  const view: { hide: Set<string>; actors: BoardRegistryView["actors"]; agents: BoardRegistryView["agents"];
    invocations: Record<string, InvocationRequest>; flights: Record<string, FlightRecord>;
    endpoints: NonNullable<BoardRegistryView["endpoints"]> } = {
    hide: new Set(), actors: {}, agents: {}, invocations: {}, flights: {}, endpoints: {},
  };
  const events: CollaborationEvent[] = [];
  const boards = new BrokerBoardService({
    work,
    defaultLifecycleId: registry.defaultId,
    now: () => 10_000,
    registry: () => ({
      actors: view.actors, agents: view.agents, invocations: view.invocations, flights: view.flights, endpoints: view.endpoints,
      collaborationRecords: Object.fromEntries(Object.entries(runtime.peek().collaborationRecords).filter(([id]) => !view.hide.has(id))),
    }),
    latestEvents: (ids) => {
      const latest = new Map<string, CollaborationEvent>();
      for (const event of events) {
        if (ids.has(event.recordId) && (!latest.get(event.recordId) || event.at >= latest.get(event.recordId)!.at)) latest.set(event.recordId, event);
      }
      return latest;
    },
  });
  return { boards, view, events, runtime };
}

describe("boards", () => {
  test("lists one board per lifecycle and marks the default", async () => {
    const { boards } = await setup([]);
    expect(boards.list()).toEqual({
      boards: [
        { id: "scout.default", name: "Default", version: 1, isDefault: true },
        { id: "scout.design-sweep", name: "Design Sweep", version: 1, isDefault: false },
        { id: "scout.dev-review", name: "Dev Review", version: 1, isDefault: false },
      ],
    });
  });

  test("a board carries its columns, transitions and each card's content", async () => {
    const { boards, view, events } = await setup([
      workItem({ id: "parent-1", title: "The epic", state: "working", createdAt: 10, updatedAt: 50 }),
      workItem({
        summary: "Columns and cards from the runtime", priority: "high", conversationId: "conv-1", parentId: "parent-1",
        updatedAt: 200, ownerId: "agent-1", nextMoveOwnerId: "operator",
        externalContext: { source: { adapterId: "vercel-board", instanceId: "team-1", workItemId: "task-9", url: "https://example.test/t/9" }, observedAt: 150 },
      }),
    ]);
    view.actors = { operator: { displayName: "Art" } };
    view.agents = { "agent-1": { displayName: "Builder" } };
    view.invocations = { "inv-1": invocation("inv-1", "work-1"), "inv-0": invocation("inv-0", "work-1") };
    view.flights = {
      "flt-0": { id: "flt-0", invocationId: "inv-0", requesterId: "operator", targetAgentId: "agent-1", state: "completed", startedAt: 120, completedAt: 180, summary: "First pass done" },
      "flt-1": {
        id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "agent-1", state: "running", startedAt: 300,
        metadata: { sessionTrace: [{ sessionId: "sess-1", harness: "claude", startedAt: 300, lastAcknowledgedAt: 310 }] },
      },
    };
    events.push({ id: "evt-1", recordId: "work-1", recordKind: "work_item", kind: "progressed", actorId: "agent-1", at: 400, summary: "Wrote the join" });

    const read = boards.read("default");
    expect(read.board).toMatchObject({ id: "scout.default", name: "Default", version: 1, description: expect.any(String) });
    expect(typeof read.board.hash).toBe("string");
    expect(read.columns.map((c) => c.id)).toEqual(["backlog", "ready", "doing", "waiting", "review", "done", "dropped"]);
    expect(read.columns[1]).toEqual({ id: "ready", name: "Ready", state: "open", purpose: "Planned and ready to start." });
    expect(read.transitions[0]).toEqual({ from: "backlog", to: "ready", name: null });
    expect(read.transitions).toContainEqual({ from: "review", to: "doing", name: "Send back" });
    // Runtime order: most recently updated first.
    expect(read.cards.map((c) => c.workId)).toEqual(["work-1", "parent-1"]);
    expect(read.cards[0]).toEqual({
      workId: "work-1", column: "ready", revision: 0, reviewPending: false, next: expect.arrayContaining(["doing"]),
      title: "Ship the board", summary: "Columns and cards from the runtime", state: "open", acceptanceState: "none", priority: "high",
      ownerId: "agent-1", ownerName: "Builder", ownerHarness: null, nextMoveOwnerId: "operator", nextMoveOwnerName: "Art",
      conversationId: "conv-1", parentId: "parent-1", parentTitle: "The epic",
      createdAt: 100, updatedAt: 200, lastMeaningfulAt: 400, lastMeaningfulSummary: "Wrote the join",
      source: { adapterId: "vercel-board", instanceId: "team-1", workItemId: "task-9", url: "https://example.test/t/9" },
      activeFlight: { id: "flt-1", state: "running", harness: "claude", sessionId: "sess-1", startedAt: 300 },
      claim: null, filters: [],
    });
    expect(read.cards[1]).toMatchObject({
      workId: "parent-1", column: "doing", parentId: null, parentTitle: null, summary: null, priority: null,
      source: null, activeFlight: null, lastMeaningfulAt: 50, lastMeaningfulSummary: "The epic",
    });
  });

  test("names it cannot resolve are null, and the newest flight beats an older update", async () => {
    const { boards, view } = await setup([workItem({ ownerId: "ghost", nextMoveOwnerId: "ghost-2", parentId: "gone", updatedAt: 100 })]);
    view.invocations = { "inv-1": invocation("inv-1", "work-1") };
    view.flights = { "flt-1": { id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "agent-1", state: "failed", startedAt: 150, completedAt: 160, summary: "Crashed" } };
    const [card] = boards.read("scout.default").cards;
    expect(card).toMatchObject({
      ownerId: "ghost", ownerName: null, nextMoveOwnerId: "ghost-2", nextMoveOwnerName: null, parentId: "gone", parentTitle: null,
      activeFlight: null, lastMeaningfulAt: 160, lastMeaningfulSummary: "Crashed",
    });
  });

  test("a card names who holds the lease and whether it has run out", async () => {
    const claim = (leaseExpiresAt: number) => ({ workClaim: { claimantId: "agent-1", leaseGeneration: 3, claimedAt: 100, renewedAt: 100, leaseExpiresAt } });
    const { boards, view } = await setup([
      workItem({ metadata: claim(20_000) }),
      workItem({ id: "work-2", createdAt: 80, updatedAt: 90, metadata: claim(10_000) }),
      workItem({ id: "work-3", createdAt: 70, updatedAt: 80 }),
    ]);
    view.agents = { "agent-1": { displayName: "Builder" } };
    view.endpoints = {
      "ep-1": { agentId: "agent-1", harness: "claude" },
      "ep-2": { agentId: "agent-1", harness: "codex", preferred: true },
    };
    const cards = boards.read("default").cards;
    expect(cards[0]!.ownerHarness).toBe("codex");
    expect(cards.map((c) => c.claim)).toEqual([
      { claimantId: "agent-1", claimantName: "Builder", claimantHarness: "codex", leaseGeneration: 3, leaseExpiresAt: 20_000, status: "active" },
      { claimantId: "agent-1", claimantName: "Builder", claimantHarness: "codex", leaseGeneration: 3, leaseExpiresAt: 10_000, status: "expired" },
      null,
    ]);
  });

  test("a placement whose record cannot be read is left out", async () => {
    const { boards, view } = await setup([workItem(), workItem({ id: "work-2", title: "Second", updatedAt: 150 })]);
    view.hide.add("work-2");
    expect(boards.read("default").cards.map((c) => c.workId)).toEqual(["work-1"]);
  });

  test("closedSince and limit mean what they mean on the work board", async () => {
    const { boards } = await setup([
      workItem({ id: "open-1", updatedAt: 100 }),
      workItem({ id: "done-old", state: "done", updatedAt: 200 }),
      workItem({ id: "done-new", state: "done", updatedAt: 900 }),
    ]);
    expect(boards.read("default", { closedSince: 500 }).cards.map((c) => c.workId)).toEqual(["done-new", "open-1"]);
    expect(boards.read("default", { closedSince: 1, limit: 1 }).cards.map((c) => c.workId)).toEqual(["done-new"]);
  });

  test("pages each station by time and ID and counts every qualifying card", async () => {
    const closed = Array.from({ length: 500 }, (_, i) => workItem({ id: `done-${String(i).padStart(3, "0")}`, state: "done", updatedAt: 900 }));
    const { boards } = await setup([...closed, workItem({ id: "waiting", state: "waiting", waitingOn: { kind: "condition", label: "Reply" } })]);
    const query = { perColumn: 250, closedSince: 1 };
    const first = boards.read("default", query);
    expect(first.cards).toHaveLength(251);
    expect(first.cards.at(-1)?.workId).toBe("waiting");
    expect(first.page).toMatchObject({ totalCount: 501, columnCounts: { waiting: 1, done: 500 } });
    const cursor = first.page!.nextByColumn.done!;
    const second = boards.read("default", { ...query, column: "done", cursor });
    expect(second.cards.map(c => c.workId)).toEqual(closed.slice(250).map(r => r.id));
    expect(second.page?.nextByColumn).toEqual({});
    expect(() => boards.read("default", { ...query, column: "waiting", cursor })).toThrow("Invalid cursor");
    expect(() => boards.read("default", { ...query, column: "done", cursor: "bad" })).toThrow("Invalid cursor");
  });

  test("filters before paging, scopes cursors and separates station, lease and dependency state", async () => {
    const placement = (station: string, reviewPending = false) => ({ workPlacement: { lifecycleId: "scout.default", station, reviewPending } });
    const claim = (leaseExpiresAt: number) => ({ workClaim: { claimantId: "agent-1", leaseGeneration: 1, claimedAt: 1, renewedAt: 1, leaseExpiresAt } });
    const { boards, view } = await setup([
      workItem({ id: "backlog", metadata: placement("backlog") }),
      workItem({ id: "pending", metadata: placement("ready", true) }),
      workItem({ id: "held", metadata: claim(20_000) }),
      workItem({ id: "flying" }),
      workItem({ id: "review", state: "review" }),
      workItem({ id: "done", state: "done" }),
      workItem({ id: "expired", metadata: claim(9_999), updatedAt: 90, createdAt: 10 }),
      workItem({ id: "open", updatedAt: 90, createdAt: 10 }),
      workItem({ id: "wait", state: "waiting", waitingOn: { kind: "condition", label: "Approval" }, metadata: claim(20_000) }),
    ]);
    view.invocations = { i: invocation("i", "flying") };
    view.flights = { f: { id: "f", invocationId: "i", state: "running" } as FlightRecord };
    const first = boards.read("default", { filter: "ready", perColumn: 1 });
    expect(first.filterCounts).toEqual({ ready: 2, blocked: 1, claimed: 2 });
    expect(first.page).toMatchObject({ totalCount: 2, columnCounts: { ready: 2 } });
    expect(first.cards.map(c => c.workId)).toEqual(["expired"]);
    const next = { column: "ready", cursor: first.page!.nextByColumn.ready!, perColumn: 1 };
    expect(boards.read("default", { ...next, filter: "ready" }).cards.map(c => c.workId)).toEqual(["open"]);
    expect(() => boards.read("default", { ...next, filter: "claimed" })).toThrow("Invalid cursor");
    expect(boards.read("default", { filter: "blocked" }).cards).toMatchObject([{ workId: "wait", waitingOn: "Approval" }]);
    expect(boards.read("default", { filter: "ready", limit: 1 }).cards).toHaveLength(1);
  });

  test("enforces the 24h active session lifecycle: inactive sessions and failed asks are never blocked", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const NOW = 100 * DAY;
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    const records: CollaborationRecord[] = [
      // 1. Legacy failed run parked in `waiting` (must NOT be blocked or on the active board)
      workItem({
        id: "failed-zombie",
        title: "Failed ask from 2 months ago",
        state: "waiting",
        waitingOn: {
          kind: "failed_run",
          cause: "harness_error",
          flightId: "flt-dead",
          retryable: false,
          label: "harness_error: Inspect the failed run",
        } as WorkItemRecord["waitingOn"],
        createdAt: NOW - 60 * DAY,
        updatedAt: NOW - 60 * DAY,
      }),
      // 2. Old `doing` item whose waiting flight has been silent for >24h (aged into history)
      workItem({
        id: "stale-flight-work",
        title: "Stale waiting flight from 5 days ago",
        state: "working",
        createdAt: NOW - 5 * DAY,
        updatedAt: NOW - 5 * DAY,
      }),
      // 3. Live `doing` item with a waiting flight active 10m ago (MUST be blocked)
      workItem({
        id: "live-flight-work",
        title: "Active waiting flight",
        state: "working",
        createdAt: NOW - 20 * 60_000,
        updatedAt: NOW - 10 * 60_000,
      }),
      // 4. Unclaimed `waiting` item with no active session (must NOT be blocked)
      workItem({
        id: "unclaimed-waiting",
        title: "Unclaimed waiting task",
        state: "waiting",
        waitingOn: { kind: "condition", label: "Something vague" },
        createdAt: NOW - 2 * DAY,
        updatedAt: NOW - 2 * DAY,
      }),
      // 5. Active swarm chain: step 2 waits on live step 1 (MUST be blocked)
      workItem({
        id: "swarm-step-2",
        title: "Downstream task on live chain",
        state: "waiting",
        waitingOn: { kind: "condition", label: "Waiting on prerequisite tasks" },
        createdAt: NOW - 15 * 60_000,
        updatedAt: NOW - 5 * 60_000,
        metadata: {
          [WORK_SWARM_NODE_METADATA_KEY]: { rootWorkId: "swarm-root", key: "step-2", needs: ["live-flight-work"] },
        },
      }),
      // 6. Dead swarm chain: waits on a 9-day-old dead prerequisite (must NOT be blocked)
      workItem({
        id: "dead-swarm-step-1",
        title: "Abandoned upstream task",
        state: "working",
        createdAt: NOW - 9 * DAY,
        updatedAt: NOW - 9 * DAY,
      }),
      workItem({
        id: "dead-swarm-step-2",
        title: "Abandoned downstream task",
        state: "waiting",
        waitingOn: { kind: "condition", label: "Waiting on prerequisite tasks" },
        createdAt: NOW - 9 * DAY,
        updatedAt: NOW - 9 * DAY,
        metadata: {
          [WORK_SWARM_NODE_METADATA_KEY]: { rootWorkId: "dead-root", key: "dead-2", needs: ["dead-swarm-step-1"] },
        },
      }),
    ];
    for (const record of records) await runtime.upsertCollaboration(record);
    const durableStore = boardTestStore();
    const lifecycleRegistry = new WorkLifecycleRegistry();
    const work = new BrokerWorkLifecycleService({
      registry: lifecycleRegistry,
      durableStore,
      runtime,
      listEvents: () => [],
      listWorkItems: () => Object.values(runtime.peek().collaborationRecords).filter((r): r is WorkItemRecord => r.kind === "work_item"),
      childrenOf: () => [],
      createId: (prefix) => `${prefix}-1`,
      operatorActorId: "operator",
      now: () => NOW,
    });
    const invocations: Record<string, InvocationRequest> = {
      "inv-stale": invocation("inv-stale", "stale-flight-work"),
      "inv-live": invocation("inv-live", "live-flight-work"),
    };
    const flights: Record<string, FlightRecord> = {
      "flt-stale": { id: "flt-stale", invocationId: "inv-stale", requesterId: "operator", targetAgentId: "agent-1", state: "waiting", startedAt: NOW - 5 * DAY },
      "flt-live": { id: "flt-live", invocationId: "inv-live", requesterId: "operator", targetAgentId: "agent-1", state: "waiting", startedAt: NOW - 10 * 60_000 },
    };
    const boards = new BrokerBoardService({
      work,
      defaultLifecycleId: lifecycleRegistry.defaultId,
      now: () => NOW,
      registry: () => ({
        actors: {},
        agents: {},
        invocations,
        flights,
        endpoints: {},
        collaborationRecords: runtime.peek().collaborationRecords,
      }),
      latestEvents: () => new Map(),
    });

    const blocked = boards.read("default", { filter: "blocked" });
    expect(blocked.filterCounts).toEqual({ ready: 0, blocked: 2, claimed: 0 });
    expect(blocked.cards.map((c) => c.workId).sort()).toEqual(["live-flight-work", "swarm-step-2"]);

    const overview = boards.read("default");
    expect(overview.cards.map((c) => c.workId).sort()).toEqual(["live-flight-work", "swarm-step-2"]);
  });

  test("an unknown board is a 404", async () => {
    const { boards } = await setup([]);
    let error: unknown;
    try { boards.read("nope"); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(WorkLifecycleError);
    expect((error as WorkLifecycleError).status).toBe(404);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { residentRows } from "./registry.js";
import { expect, test } from "bun:test";
import {
  WORK_SWARM_NODE_METADATA_KEY,
  WORK_SWARM_ROOT_METADATA_KEY,
  type CollaborationRecord,
  type FlightRecord,
  type InvocationRequest,
  type WorkItemRecord,
} from "@openscout/protocol";
import { BrokerBoardService } from "./broker-boards.js";
import { BrokerWorkLifecycleService, WorkLifecycleRegistry } from "./broker-work-lifecycles.js";
import {
  BROKER_HOT_RECENCY_HOURS,
  BROKER_HOT_RECENCY_MS,
  BROKER_WARM_RECENCY_HOURS,
  BROKER_WARM_RECENCY_MS,
  resolveBrokerRecencyPolicy,
} from "./broker-cold-registry.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";
import { createInMemoryControlRuntime } from "./broker.js";
import { BrokerResidency } from "./broker-residency.js";
import { queryExactOwnedFlights } from "./broker-brief-read.js";
import { queryFlightsByOrigin } from "./broker-session-graph-read.js";
import { openSpineKernel } from "./spine/index.js";
import { SpineBrokerStore } from "./spine-broker-store.js";
import { MemoryTrim } from "./memory-snapshot.js";

function pair(i: number) {
  const invocation: InvocationRequest = {
    id: "inv-" + i, requesterId: "operator", requesterNodeId: "node", targetAgentId: "agent",
    action: "consult", task: "task " + i, ensureAwake: true, stream: false, createdAt: i,
    origin: { source: "unknown", sessionAddress: "session:local:s" + i },
    metadata: { requesterSessionId: "s" + i, ...(i === 2 ? { returnAddress: { sessionId: "mail" } } : {}) },
  };
  const flight: FlightRecord = { id: "f-" + i, invocationId: invocation.id, requesterId: "operator",
    targetAgentId: "agent", startedAt: i, state: "completed", completedAt: i + 1 };
  return { invocation, flight };
}

test("continuous rotation keeps active work and resolves cold asks, session history and replacements", async () => {
  const kernel = openSpineKernel({ dbPath: ":memory:", nodeId: "node" });
  try {
    const store = new SpineBrokerStore({ kernel, aux: null });
    const runtime = createInMemoryControlRuntime();
    const repo = new BrokerResidency(runtime, store);
    const first = pair(1);
    const old = { ...first.flight, metadata: { supersededByFlightId: "live" } };
    const live: FlightRecord = { ...first.flight, id: "live", state: "running", completedAt: undefined };
    await store.commitEntries([
      { kind: "invocation.record", invocation: first.invocation },
      { kind: "flight.record", flight: old }, { kind: "flight.record", flight: live },
    ]);
    await runtime.commitInvocation(first.invocation, old);
    await runtime.upsertFlight(live);
    for (let start = 2; start < 2202; start += 50) {
      const batch = Array.from({ length: 50 }, (_, i) => pair(start + i));
      await store.commitEntries(batch.flatMap(({ invocation, flight }) => [
        { kind: "invocation.record" as const, invocation }, { kind: "flight.record" as const, flight },
      ]));
      for (const { invocation, flight } of batch) await runtime.commitInvocation(invocation, flight);
    }
    expect(repo.stats().terminalFlights).toBeLessThan(265);
    repo.rotate();
    expect(repo.stats()).toMatchObject({ activeInvocations: 1, terminalInvocations: 512, activeFlights: 1, terminalFlights: 201 });
    expect(runtime.peek().flights[old.id]).toBeDefined();
    expect(runtime.peek().invocations["inv-2"]).toBeUndefined();
    expect(runtime.peek().flights["f-2"]).toBeUndefined();
    expect(repo.get("inv-2")?.task).toBe("task 2");
    expect(repo.flight("f-2")?.state).toBe("completed");
    expect([...repo.listRelevantForRecovery()].map(inv => inv.id)).toEqual(["inv-1", "inv-2"]);
    expect([...repo.listForSession("s2")].map(inv => inv.id)).toEqual(["inv-2"]);
    const deps = { knownInvocations: repo, flights: runtime.peek().flights,
      flightForInvocation: (id: string) => runtime.flightForInvocation(id) };
    expect(queryFlightsByOrigin(deps, { requesterSessionId: "s2" }).flights[0]?.id).toBe("f-2");
    expect(queryExactOwnedFlights(deps, { requesterSessionId: "s2" }).flights[0]?.id).toBe("f-2");
    const done = { ...first.flight, id: live.id };
    await store.commitEntries({ kind: "flight.record", flight: done });
    await runtime.upsertFlight(done);
    repo.rotate();
    expect(runtime.peek().flights[old.id]).toBeUndefined();
    expect(runtime.flight(old.id)?.metadata?.supersededByFlightId).toBe(runtime.flightForInvocation("inv-1")?.id);
    expect(repo.stats().terminalFlights).toBe(200);
    const big = pair(2300);
    big.invocation.task = "x".repeat(8 * 1024 * 1024);
    await runtime.commitInvocation(big.invocation, { ...big.flight, state: "running" });
    expect([...repo.active()][0]?.id).toBe(big.invocation.id);
    await runtime.upsertFlight(big.flight);
    expect(runtime.peek().invocations[big.invocation.id]).toBeUndefined();
    expect(repo.stats().terminalInvocationBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
  } finally { kernel.close(); }
}, 30000);

test("trim needs both verified operator and Unix ingress, rejects reentry and observes cooldown", () => {
  const kernel = openSpineKernel({ dbPath: ":memory:", nodeId: "node" });
  try {
    const store = new SpineBrokerStore({ kernel, aux: null });
    let calls = 0;
    const trim = new MemoryTrim(() => ({ flights: 4 }), () => {
      calls++;
      expect(trim.run("nested")).toBeUndefined();
      store.shrinkMemory();
    });
    const admin = { transport: "unix-socket", operator: true } as const;
    expect(trim.request(false, admin).status).toBe(403);
    expect(trim.request(true, { transport: "unix-socket" }).status).toBe(403);
    expect(trim.request(true, { transport: "remote", operator: true }).status).toBe(403);
    expect(trim.request(true, { transport: "loopback", operator: true }).status).toBe(403);
    expect(trim.request(true, admin)).toMatchObject({ status: 200, body: {
      reason: "local-admin", beforeRssMb: expect.any(Number), afterRssMb: expect.any(Number),
      beforeHeapMb: expect.any(Number), afterHeapMb: expect.any(Number), durationMs: expect.any(Number),
      evicted: { flights: 4 },
    } });
    expect(trim.request(true, admin).status).toBe(429);
    expect(calls).toBe(1);
  } finally { kernel.close(); }
});

test("session index backfills pre-upgrade rows and reads a page and its current siblings in one seek plan", async () => {
  const { Database } = await import("bun:sqlite");
  const { installSessionIndex } = await import("./spine/session-index.js");
  const { assertAction } = await import("./sql-gate.js");
  const { initializeSpineSchema } = await import("./spine/schema.js");
  const db = new Database(":memory:");
  try {
    initializeSpineSchema(db, { nodeId: "node" });
    db.exec("DROP TABLE invocation_ref");
    const { invocation } = pair(1);
    db.query(`INSERT INTO invocation(id, requester_id, requester_node_id, target_actor_id, action, created_at, rev, data_json)
      VALUES (?, 'operator', 'node', 'agent', 'consult', 1, 1, ?)`).run(invocation.id, JSON.stringify(invocation));
    installSessionIndex(db);
    const store = new SpineBrokerStore({ kernel: { createShadowMirror: () => ({}), reader: { readInternal: (fn: Function) => fn(db) } } as never, aux: null });
    for (const [key, requester] of [["session:s1", false], ["operator", true], [undefined, false]] as const) {
      const ids = assertAction(db, () => Array.from(store.invocationsForRef(key, requester), inv => inv.id),
        { statements: 1, rows: 1, bytes: 1024 });
      expect(ids).toEqual(["inv-1"]);
    }
  } finally { db.close(); }
});

test("cold conversations and messages leave RAM only, with pins and active collaboration ancestors intact", async () => {
  const kernel = openSpineKernel({ dbPath: ":memory:", nodeId: "node" });
  try {
    const store = new SpineBrokerStore({ kernel, aux: null });
    const conversation = { id: "old", title: "History", visibility: "private", kind: "direct",
      authorityNodeId: "node", participantIds: ["operator"], shareMode: "local", createdAt: 1 } as const;
    const message = { id: "m", conversationId: "old", body: "kept on disk", actorId: "operator",
      originNodeId: "node", class: "agent", visibility: "private", policy: "durable", createdAt: 2 } as const;
    await store.commitEntries([
      { kind: "conversation.upsert", conversation: { ...conversation, participantIds: ["operator"] } },
      { kind: "message.record", message },
    ]);
    await store.commitEntries({ kind: "conversation.read_cursor.upsert", cursor: {
      conversationId: "old", actorId: "operator", lastReadAt: 2, updatedAt: 2, lastReadSeq: 1,
    } });
    const initial = store.hydrateWorkingSnapshot();
    expect(Object.keys(initial.readCursors)).toHaveLength(1);
    initial.messages.m = message;
    for (let i = 1; i <= 2001; i++) {
      const id = "c" + i;
      initial.conversations[id] = { ...conversation, id, participantIds: [], createdAt: i + 2, metadata: { pinned: i === 1 } };
      initial.messages[id] = { ...message, id, conversationId: id, createdAt: i + 3, metadata: { pinned: i === 1 } };
    }
    for (let i = 0; i < 503; i++) {
      const id = "work" + i;
      initial.collaborationRecords[id] = {
        id, kind: "work_item", title: id, createdById: "operator", requestedById: "operator",
        createdAt: 1, updatedAt: i + 1, acceptanceState: "none",
        ...(i === 502 ? { state: "working", parentId: "work0", ownerId: "agent" } : { state: "done" }),
      };
    }
    const runtime = createInMemoryControlRuntime(initial);
    const repo = new BrokerResidency(runtime, store);
    let events = 0;
    runtime.subscribe(() => events++);
    expect(repo.rotate(120000)).toMatchObject({ messages: 1, conversations: 1873, collaborationRecords: 1 });
    expect(events).toBe(0);
    expect(runtime.peek().messages.m).toBeUndefined();
    expect(residentRows(runtime.peek().conversations).some(c => c.id === "old")).toBeFalse();
    expect(runtime.peek().conversations.old?.title).toBe("History");
    expect(Object.keys(runtime.peek().readCursors)).toHaveLength(0);
    expect(runtime.readCursor("old", "operator")?.lastReadSeq).toBe(1);
    expect(runtime.peek().conversations.c1).toBeDefined();
    expect(runtime.peek().messages.c1).toBeDefined();
    expect(runtime.peek().collaborationRecords.work0).toBeDefined();
    expect(runtime.peek().collaborationRecords.work1).toBeUndefined();
    expect(runtime.conversation("old")?.title).toBe("History");
    expect((await runtime.readMessage("m"))?.body).toBe("kept on disk");
  } finally { kernel.close(); }
});

test("two-tier 24h/72h recency constants cool old records and fetch cold history fresh from SQLite", async () => {
  expect(BROKER_HOT_RECENCY_HOURS).toBe(24);
  expect(BROKER_WARM_RECENCY_HOURS).toBe(72);
  expect(resolveBrokerRecencyPolicy({ env: {} })).toEqual({
    hotWindowMs: BROKER_HOT_RECENCY_MS,
    warmWindowMs: BROKER_WARM_RECENCY_MS,
  });
  expect(resolveBrokerRecencyPolicy({
    env: { OPENSCOUT_BROKER_HOT_RECENCY_HOURS: "12", OPENSCOUT_BROKER_WARM_RECENCY_HOURS: "36" },
  })).toEqual({
    hotWindowMs: 12 * 60 * 60 * 1000,
    warmWindowMs: 36 * 60 * 60 * 1000,
  });
  // Warm window never shrinks below hot window.
  expect(resolveBrokerRecencyPolicy({
    env: { OPENSCOUT_BROKER_HOT_RECENCY_HOURS: "48", OPENSCOUT_BROKER_WARM_RECENCY_HOURS: "24" },
  })).toEqual({
    hotWindowMs: 48 * 60 * 60 * 1000,
    warmWindowMs: 48 * 60 * 60 * 1000,
  });

  const dir = mkdtempSync(join(tmpdir(), "broker-recency-"));
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node" });
  const aux = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"));
  try {
    const store = new SpineBrokerStore({ kernel, aux });
    const now = Date.UTC(2027, 0, 5, 12, 0, 0);
    const hour = 60 * 60 * 1000;
    const recentAt = now - 2 * hour; // inside 24h hot window
    const warmAt = now - 48 * hour; // between 24h and 72h
    const coldAt = now - 96 * hour; // beyond 72h warm window

    const makeAgent = (id: string, lastSeenAt: number) => ({
      id,
      displayName: id,
      kind: "agent" as const,
      definitionId: id,
      homeNodeId: "node",
      authorityNodeId: "node",
      agentClass: "general" as const,
      capabilities: [],
      wakePolicy: "on_demand" as const,
      advertiseScope: "local" as const,
      createdAt: lastSeenAt,
      metadata: { source: "scout-managed", lastSeenAt },
    });
    const makeConv = (id: string, updatedAt: number) => ({
      id,
      title: `Conversation ${id}`,
      visibility: "private" as const,
      kind: "direct" as const,
      authorityNodeId: "node",
      participantIds: ["operator"],
      shareMode: "local" as const,
      createdAt: updatedAt,
      metadata: { updatedAt },
    });
    const makeWork = (
      id: string,
      state: "working" | "review" | "done" | "open",
      updatedAt: number,
      metadata?: Record<string, unknown>,
      ownerId?: string,
    ): CollaborationRecord => ({
      id,
      kind: "work_item",
      title: `Work ${id}`,
      createdById: "operator",
      requestedById: "operator",
      createdAt: updatedAt,
      updatedAt,
      acceptanceState: "none",
      state,
      ...(ownerId ? { ownerId } : {}),
      ...(metadata ? { metadata } : {}),
    });

    await store.commitEntries([
      { kind: "agent.upsert", agent: makeAgent("agent-hot", recentAt) },
      { kind: "agent.upsert", agent: makeAgent("agent-working", coldAt) },
      { kind: "agent.upsert", agent: makeAgent("agent-cold", coldAt) },
      { kind: "agent.upsert", agent: makeAgent("agent-warm-review", coldAt) },
      {
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep-hot", agentId: "agent-hot", state: "idle", nodeId: "node",
          harness: "codex", transport: "tmux", metadata: { lastSeenAt: recentAt },
        },
      },
      {
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep-hot-stale-sibling", agentId: "agent-hot", state: "idle", nodeId: "node",
          harness: "codex", transport: "tmux", metadata: { lastSeenAt: coldAt },
        },
      },
      {
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep-working-stale", agentId: "agent-working", state: "idle", nodeId: "node",
          harness: "codex", transport: "tmux", metadata: { lastSeenAt: coldAt },
        },
      },
      {
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep-cold", agentId: "agent-cold", state: "idle", nodeId: "node",
          harness: "codex", transport: "tmux", metadata: { lastSeenAt: coldAt },
        },
      },
      { kind: "conversation.upsert", conversation: makeConv("conv-hot", recentAt) },
      { kind: "conversation.upsert", conversation: makeConv("conv-cold", coldAt) },
      { kind: "conversation.upsert", conversation: makeConv("conv-active-old", coldAt) },
      {
        kind: "message.record",
        message: {
          id: "msg-fresh", conversationId: "conv-active-old", body: "still active",
          actorId: "operator", originNodeId: "node", class: "agent",
          visibility: "private", policy: "durable", createdAt: recentAt,
        },
      },
      {
        kind: "invocation.record",
        invocation: {
          id: "inv-hot", requesterId: "operator", requesterNodeId: "node", targetAgentId: "agent-hot",
          action: "consult", task: "recent task", ensureAwake: true, stream: false,
          createdAt: recentAt, origin: { source: "unknown" },
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt-hot", invocationId: "inv-hot", requesterId: "operator", targetAgentId: "agent-hot",
          startedAt: recentAt, completedAt: recentAt + 1000, state: "completed",
        },
      },
      {
        kind: "invocation.record",
        invocation: {
          id: "inv-long-just-done", requesterId: "operator", requesterNodeId: "node", targetAgentId: "agent-hot",
          action: "consult", task: "long running task", ensureAwake: true, stream: false,
          createdAt: now - 30 * hour, origin: { source: "unknown" },
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt-long-just-done", invocationId: "inv-long-just-done", requesterId: "operator", targetAgentId: "agent-hot",
          startedAt: now - 30 * hour, completedAt: recentAt, state: "completed",
        },
      },
      {
        kind: "invocation.record",
        invocation: {
          id: "inv-cold", requesterId: "operator", requesterNodeId: "node", targetAgentId: "agent-cold",
          action: "consult", task: "cold task", ensureAwake: true, stream: false,
          createdAt: coldAt, origin: { source: "unknown" },
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt-cold", invocationId: "inv-cold", requesterId: "operator", targetAgentId: "agent-cold",
          startedAt: coldAt, completedAt: coldAt + 1000, state: "completed",
        },
      },
      { kind: "agent.upsert", agent: makeAgent("agent-dormant-review", coldAt) },
      { kind: "collaboration.record", record: makeWork("work-working-old", "working", coldAt, undefined, "agent-working") },
      { kind: "collaboration.record", record: makeWork("work-review-warm", "review", warmAt, undefined, "agent-warm-review") },
      { kind: "collaboration.record", record: makeWork("work-review-cold", "review", coldAt) },
      { kind: "collaboration.record", record: makeWork("work-dormant-cold", "review", coldAt, { dormantAt: coldAt }, "agent-dormant-review") },
      {
        kind: "collaboration.record",
        record: makeWork("work-swarm-root", "open", warmAt, {
          [WORK_SWARM_ROOT_METADATA_KEY]: {
            version: 1,
            leadActorId: "operator",
            deputizeLead: false,
            parentWorkId: null,
            taskWorkIds: ["work-prereq-done-old", "work-lane-done-old", "work-dependent-open"],
          },
        }),
      },
      { kind: "collaboration.record", record: makeWork("work-prereq-done-old", "done", coldAt) },
      { kind: "collaboration.record", record: makeWork("work-lane-done-old", "done", coldAt) },
      {
        kind: "collaboration.record",
        record: makeWork("work-dependent-open", "open", warmAt, {
          [WORK_SWARM_NODE_METADATA_KEY]: {
            version: 1,
            rootWorkId: "work-swarm-root",
            key: "dependent",
            lane: "lane-a",
            stage: null,
            needs: ["work-prereq-done-old"],
            feedsBackTo: [],
            contextPaths: [],
            preferredHarness: null,
          },
        }),
      },
      { kind: "collaboration.record", record: makeWork("work-done-hot", "done", recentAt) },
      { kind: "collaboration.record", record: makeWork("work-done-cold", "done", coldAt) },
    ]);

    const snapshot = store.hydrateWorkingSnapshot({ now });
    const runtime = createInMemoryControlRuntime(snapshot);
    const residency = new BrokerResidency(runtime, store);
    const view = runtime.peek();

    // Hot (<= 24h) agents, endpoints, conversations (including old ones with recent lastMessageAt),
    // and terminal flights/invocations (aged by completion time) stay hot in RAM.
    // Ordinary sibling endpoints age independently of their hot agent (ep-hot-stale-sibling stays cold),
    // while mandatory live participants (agent-working owning work-working-old) keep their active-field endpoints hot.
    // Warm-window review participants are pinned hot while dormant/cold agents stay out of hot RAM.
    expect(residentRows(view.agents).map(a => a.id)).toContain("agent-hot");
    expect(residentRows(view.agents).map(a => a.id)).toContain("agent-working");
    expect(residentRows(view.agents).map(a => a.id)).toContain("agent-warm-review");
    expect(residentRows(view.agents).map(a => a.id)).not.toContain("agent-cold");
    expect(residentRows(view.agents).map(a => a.id)).not.toContain("agent-dormant-review");
    expect(residentRows(view.endpoints).map(e => e.id)).toContain("ep-hot");
    expect(residentRows(view.endpoints).map(e => e.id)).toContain("ep-working-stale");
    expect(residentRows(view.endpoints).map(e => e.id)).not.toContain("ep-hot-stale-sibling");
    expect(residentRows(view.endpoints).map(e => e.id)).not.toContain("ep-cold");
    expect(residentRows(view.conversations).map(c => c.id)).toContain("conv-hot");
    expect(residentRows(view.conversations).map(c => c.id)).toContain("conv-active-old");
    expect(residentRows(view.conversations).map(c => c.id)).not.toContain("conv-cold");
    expect(view.flights["flt-hot"]).toBeDefined();
    expect(view.flights["flt-long-just-done"]).toBeDefined();
    expect(view.flights["flt-cold"]).toBeUndefined();
    expect(view.invocations["inv-hot"]).toBeDefined();
    expect(view.invocations["inv-long-just-done"]).toBeDefined();
    expect(view.invocations["inv-cold"]).toBeUndefined();

    // Non-terminal work (including dormant items so children_settled and includeDormant stay authoritative)
    // plus completed `needs` & swarm-lane `taskWorkIds` stay resident; unreferenced terminal records past 24h cool to disk.
    expect(view.collaborationRecords["work-working-old"]).toBeDefined();
    expect(view.collaborationRecords["work-review-warm"]).toBeDefined();
    expect(view.collaborationRecords["work-review-cold"]).toBeDefined();
    expect(view.collaborationRecords["work-dormant-cold"]).toBeDefined();
    expect(view.collaborationRecords["work-prereq-done-old"]).toBeDefined();
    expect(view.collaborationRecords["work-lane-done-old"]).toBeDefined();
    expect(view.collaborationRecords["work-dependent-open"]).toBeDefined();
    expect(view.collaborationRecords["work-done-hot"]).toBeDefined();
    expect(view.collaborationRecords["work-done-cold"]).toBeUndefined();

    // Cold records beyond 24h/72h remain reachable via fresh SQLite fetch without promoting into hot RAM.
    expect(runtime.agent("agent-cold")?.displayName).toBe("agent-cold");
    expect(runtime.endpoint("ep-hot-stale-sibling")?.agentId).toBe("agent-hot");
    expect(runtime.endpoint("ep-cold")?.agentId).toBe("agent-cold");
    expect(runtime.conversation("conv-cold")?.title).toBe("Conversation conv-cold");
    expect(runtime.flight("flt-cold")?.state).toBe("completed");
    expect(runtime.invocation("inv-cold")?.task).toBe("cold task");
    expect(runtime.collaborationRecord("work-done-cold")?.title).toBe("Work work-done-cold");
    // Fresh cold fetches did not re-promote cold rows back into hot memory.
    expect(residentRows(view.agents).map(a => a.id)).not.toContain("agent-cold");
    expect(residentRows(view.endpoints).map(e => e.id)).not.toContain("ep-hot-stale-sibling");
    expect(residentRows(view.conversations).map(c => c.id)).not.toContain("conv-cold");

    // Gentle pressure trim respects the 24h hot window AND never blocks an immediate full tripwire trim.
    const trim = new MemoryTrim((clear = true) => residency.rotate(now, clear), () => {});
    const admin = { transport: "unix-socket", operator: true } as const;
    const gentleRes = trim.request(true, admin, { gentle: true });
    expect(gentleRes.status).toBe(200);
    expect(view.invocations["inv-hot"]).toBeDefined();
    expect(view.invocations["inv-long-just-done"]).toBeDefined();
    expect(residentRows(view.conversations).map(c => c.id)).toContain("conv-active-old");
    // Second gentle trim within cooldown is rate-limited, but a full tripwire trim still runs immediately.
    expect(trim.request(true, admin, { gentle: true }).status).toBe(429);
    const fullRes = trim.request(true, admin);
    expect(fullRes.status).toBe(200);
    expect(view.invocations["inv-hot"]).toBeUndefined();
    expect(trim.request(true, admin).status).toBe(429);

    // Shifting the two constants tighter (e.g., 1h hot / 24h warm) immediately rotates records past the new cutoffs.
    const tighter = new BrokerResidency(runtime, store, {
      recency: { hotWindowMs: 1 * hour, warmWindowMs: 24 * hour },
    });
    const evicted = tighter.rotate(now);
    expect(evicted.flights).toBeGreaterThanOrEqual(2);
    expect(evicted.collaborationRecords).toBeGreaterThanOrEqual(1); // work-done-hot
    expect(view.collaborationRecords["work-prereq-done-old"]).toBeDefined(); // still needed by work-dependent-open
    expect(view.collaborationRecords["work-lane-done-old"]).toBeDefined(); // still tracked by work-swarm-root
    expect(view.collaborationRecords["work-done-hot"]).toBeUndefined();
    expect(runtime.collaborationRecord("work-done-hot")?.title).toBe("Work work-done-hot");
    expect(tighter.stats().recencyWindows).toEqual({ hotHours: 1, warmHours: 24 });
    expect(residency.stats().recencyWindows).toEqual({ hotHours: 24, warmHours: 72 });
  } finally {
    aux.close();
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BrokerBoardService reads cold closed cards with parent context, preserves dormant children, and pages cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broker-board-cold-closed-"));
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node" });
  const aux = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"));
  try {
    const store = new SpineBrokerStore({ kernel, aux });
    const now = Date.UTC(2027, 0, 15, 12, 0, 0);
    const hour = 60 * 60 * 1000;
    const closed48hAt = now - 48 * hour; // cold (>24h hot window), inside 7d board closedSince
    const closed10dAt = now - 10 * 24 * hour; // cold and outside 7d board closedSince
    const openAt = now - 2 * hour;

    const workItem = (
      id: string,
      state: "open" | "done" | "review",
      updatedAt: number,
      extra: Partial<WorkItemRecord> = {},
    ): WorkItemRecord => ({
      id,
      kind: "work_item",
      title: `Card ${id}`,
      createdById: "operator",
      requestedById: "operator",
      createdAt: updatedAt,
      updatedAt,
      acceptanceState: state === "done" ? "accepted" : "none",
      state,
      ...extra,
    });

    await store.commitEntries([
      { kind: "collaboration.record", record: workItem("work-open", "open", openAt) },
      { kind: "collaboration.record", record: workItem("work-dormant-child", "review", closed10dAt, { parentId: "work-open", metadata: { dormantAt: closed10dAt } }) },
      { kind: "collaboration.record", record: workItem("work-cold-parent", "done", closed10dAt) },
      { kind: "collaboration.record", record: workItem("work-closed-48h", "done", closed48hAt, { parentId: "work-cold-parent" }) },
      { kind: "collaboration.record", record: workItem("work-closed-49h", "done", closed48hAt - hour) },
      { kind: "collaboration.record", record: workItem("work-closed-50h", "done", closed48hAt - 2 * hour) },
      {
        kind: "collaboration.record",
        record: workItem("work-other-lifecycle-done", "done", closed48hAt + 1000, {
          metadata: { workLifecycleId: "scout.dev-review" },
        }),
      },
      { kind: "collaboration.record", record: workItem("work-closed-10d", "done", closed10dAt) },
    ]);

    const runtime = createInMemoryControlRuntime(store.hydrateWorkingSnapshot({ now }));
    const residency = new BrokerResidency(runtime, store);
    residency.rotate(now);
    // Cold closed cards are not resident in RAM; dormant non-terminal child stays resident.
    expect(runtime.peek().collaborationRecords["work-open"]).toBeDefined();
    expect(runtime.peek().collaborationRecords["work-dormant-child"]).toBeDefined();
    expect(runtime.peek().collaborationRecords["work-closed-48h"]).toBeUndefined();
    expect(runtime.peek().collaborationRecords["work-closed-49h"]).toBeUndefined();
    expect(runtime.peek().collaborationRecords["work-closed-50h"]).toBeUndefined();
    expect(runtime.peek().collaborationRecords["work-cold-parent"]).toBeUndefined();
    expect(runtime.peek().collaborationRecords["work-closed-10d"]).toBeUndefined();

    const registry = new WorkLifecycleRegistry();
    const work = new BrokerWorkLifecycleService({
      registry,
      durableStore: store,
      runtime,
      listEvents: options => store.listCollaborationEvents(options),
      childrenOf: recordId => Object.values(runtime.peek().collaborationRecords).filter(r => r.parentId === recordId),
      listWorkItems: () => Object.values(runtime.peek().collaborationRecords)
        .filter((r): r is WorkItemRecord => r.kind === "work_item"),
      queryClosedWork: query => store.queryBoardClosedWork(query),
      durableWorkItem: workId => store.getCollaborationRecord(workId),
      durableWorkItems: workIds => store.getWorkItems(workIds),
      createId: prefix => `${prefix}-test`,
      operatorActorId: "operator",
      now: () => now,
    });

    const boards = new BrokerBoardService({
      work,
      defaultLifecycleId: registry.defaultId,
      registry: () => runtime.peek(),
      latestEvents: () => new Map(),
      durableWorkItems: workIds => store.getWorkItems(workIds),
      now: () => now,
    });

    const board = boards.read("default");
    const ids = board.cards.map(card => card.workId);
    expect(ids).toContain("work-open");
    expect(ids).toContain("work-closed-48h");
    expect(ids).toContain("work-closed-49h");
    expect(ids).toContain("work-closed-50h");
    expect(ids).not.toContain("work-other-lifecycle-done");
    expect(ids).not.toContain("work-closed-10d");
    expect(ids).not.toContain("work-dormant-child");
    const coldCard = board.cards.find(card => card.workId === "work-closed-48h");
    expect(coldCard?.title).toBe("Card work-closed-48h");
    expect(coldCard?.parentTitle).toBe("Card work-cold-parent");

    // Keyset pagination (perColumn=1) walks all 3 cold done cards across 3 pages with authoritative counts,
    // without another lifecycle's closed card consuming budget or skewing counts.
    const page1 = boards.read("default", { perColumn: 1 });
    expect(page1.page?.columnCounts.done).toBe(3);
    expect(page1.page?.totalCount).toBe(4);
    expect(page1.cards.filter(c => c.column === "done").map(c => c.workId)).toEqual(["work-closed-48h"]);
    expect(page1.page?.nextByColumn.done).toBeTruthy();

    const page2 = boards.read("default", { column: "done", perColumn: 1, cursor: page1.page!.nextByColumn.done! });
    expect(page2.cards.map(c => c.workId)).toEqual(["work-closed-49h"]);
    expect(page2.page?.columnCounts.done).toBe(3);
    expect(page2.page?.nextByColumn.done).toBeTruthy();

    const page3 = boards.read("default", { column: "done", perColumn: 1, cursor: page2.page!.nextByColumn.done! });
    expect(page3.cards.map(c => c.workId)).toEqual(["work-closed-50h"]);
    expect(page3.page?.columnCounts.done).toBe(3);
    expect(page3.page?.nextByColumn.done).toBeUndefined();

    // Counted-work check: paging a single cold closed card runs in fixed SQL statements
    // and hydrates O(perColumn) rows regardless of total closed history.
    const { assertBudget, counted } = await import("./sql-gate.js");
    const readDb = (aux as unknown as { readDb: import("bun:sqlite").Database }).readDb;
    const { result: countedBoard, tally } = counted(
      readDb,
      () => boards.read("default", { column: "done", perColumn: 1 }),
    );
    assertBudget(tally, { statements: 6, rows: 12, bytes: 65536 });
    expect(countedBoard.cards.map(c => c.workId)).toEqual(["work-closed-48h"]);
    expect(countedBoard.page?.columnCounts.done).toBe(3);

    // Explicit includeDormant=true still surfaces dormant non-terminal work after rotation.
    const withDormant = boards.read("default", { includeDormant: true });
    expect(withDormant.cards.map(card => card.workId)).toContain("work-dormant-child");
  } finally {
    aux.close();
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

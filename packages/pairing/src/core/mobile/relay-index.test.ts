import { expect, test } from "bun:test";
import { createRuntimeRegistrySnapshot } from "../../../../runtime/src/registry.ts";
import { buildMobileAgentPage, buildMobileAgentSummary } from "./service.ts";

function roster() {
  const snapshot = createRuntimeRegistrySnapshot();
  for (const id of ["mixed", "busy", "z", "a", "absent", "hidden", "retired"]) {
    snapshot.agents[id] = {
      id, kind: "agent", definitionId: id, displayName: "Same",
      agentClass: "general", capabilities: [], wakePolicy: "manual", homeNodeId: "local",
      authorityNodeId: "local", advertiseScope: "local", metadata: { retiredFromFleet: id === "retired" },
    };
  }
  const base = {
    agentId: "mixed", nodeId: "local", harness: "codex", transport: "http", state: "offline",
  } as const;
  snapshot.endpoints = {
    hidden: { ...base, id: "hidden", agentId: "hidden", metadata: { staleLocalRegistration: true } },
    stale: { ...base, id: "stale", preferred: true, state: "active",
      metadata: { retiredFromFleet: true, lastSeenAt: 1_900_000_000 } },
    preferred: { ...base, id: "preferred", preferred: true, sessionId: "chosen" },
    live: { ...base, id: "live", state: "active", metadata: { lastSeenAt: 1_700_000_000 } },
    z: { ...base, id: "z", agentId: "z", metadata: { startedAt: 1_700_000_000_000 } },
    a: { ...base, id: "a", agentId: "a", metadata: { startedAt: 1_700_000_000 } },
  };
  snapshot.flights.busy = {
    id: "busy", targetAgentId: "busy", invocationId: "ask", requesterId: "operator",
    state: "waiting", startedAt: 1_700_000_000_001,
  };
  return snapshot;
}

test("relay pages match standalone hydration, preserving visibility and stable rank ties", async () => {
  const snapshot = roster();
  const attention = new Map([["busy", { ask: "Proceed?", updatedAt: 1, permissionRequestId: "request" }]]);
  const expected = ["busy", "mixed", "z", "a", "absent"].map(id =>
    buildMobileAgentSummary(snapshot, snapshot.agents[id]!, attention));
  for (const limit of [0, 1, 3, undefined]) {
    expect(await buildMobileAgentPage(snapshot, limit, attention)).toEqual({
      agents: expected.slice(0, limit), agentTotal: limit === 0 ? 0 : expected.length,
    });
  }
  expect(expected[1]).toMatchObject({ state: "available", sessionId: "chosen" });
  expect(expected[4]).toMatchObject({ state: "offline", lastActiveAt: null });
});

test("rank, hydration and consult fallback share one traversal per collection", async () => {
  const snapshot = roster();
  for (const id of ["old", "new"]) {
    snapshot.conversations[id] = {
      id, kind: "direct", visibility: "workspace", shareMode: "shared",
      authorityNodeId: "local", participantIds: ["z", "other"],
    };
  }
  for (let i = 0; i < 10_000; i++) {
    const id = String(i);
    snapshot.messages[id] = {
      id, actorId: i === 0 ? "z" : "other", conversationId: i === 0 ? "old" : "new",
      originNodeId: "local", class: "operator", body: "", policy: "durable", visibility: "workspace",
      createdAt: i === 0 ? 1_800_000_000 : 1_800_000_000_001,
    };
  }
  const expected = buildMobileAgentSummary(snapshot, snapshot.agents.z!);
  expect(expected).toMatchObject({ conversationId: "new", lastActiveAt: 1_800_000_000_000 });
  const scans = { endpoints: 0, flights: 0, messages: 0 };
  for (const key of ["endpoints", "flights", "messages"] as const) {
    Object.assign(snapshot, { [key]: new Proxy(snapshot[key], {
      ownKeys(target) { scans[key]++; return Reflect.ownKeys(target); },
    }) });
  }
  expect((await buildMobileAgentPage(snapshot, 1)).agents).toEqual([expected]);
  expect(scans).toEqual({ endpoints: 1, flights: 1, messages: 1 });
});

test("oversized rosters still rank before taking a bounded page", async () => {
  const snapshot = roster();
  for (let i = 0; i < 2100; i++) {
    const id = String(i);
    snapshot.agents[id] = { ...snapshot.agents.absent!, id };
  }
  expect(await buildMobileAgentPage(snapshot, 1)).toEqual({
    agents: [buildMobileAgentSummary(snapshot, snapshot.agents.busy!)], agentTotal: 2105,
  });
});

import { describe, expect, test } from "bun:test";

import type {
  ActorIdentity,
  AgentDefinition,
  AgentEndpoint,
  ConversationDefinition,
  FlightRecord,
  InvocationRequest,
  MessageRecord,
} from "@openscout/protocol";

import {
  ColdRegistry,
  agentDirectory,
  createRuntimeRegistrySnapshot,
  endpointDirectory,
  isAgentOnActiveField,
  isEndpointOnActiveField,
  queryRuntimeRegistrySnapshot,
  queryRuntimeRegistrySnapshotAsync,
  queryRuntimeNotificationRouting,
  type RuntimeRegistrySnapshot,
} from "./registry.js";

const DAY_MS = 24 * 60 * 60 * 1_000;

test("notification routing retains idle participants and active invocation routing without payloads", () => {
  const snapshot = createRuntimeRegistrySnapshot({
    actors: { builder: { ...actor("builder"), createdAt: 100 } },
    conversations: { old: conversation("old", ["builder", "operator"], 1000) },
    invocations: {
      active: { ...invocation("active", "builder", 1000), conversationId: "old", task: "private prompt", metadata: { replyMode: "notify", private: "secret" } },
      done: invocation("done", "builder", 1000),
    },
    flights: { active: flight("active", "active", "builder", "running"), done: flight("done", "done", "builder", "completed") },
  });
  Object.defineProperty(snapshot, "messages", { get: () => { throw new Error("must not read message history"); } });
  expect(queryRuntimeNotificationRouting(snapshot)).toEqual({
    actors: { builder: actor("builder") },
    conversations: { old: { id: "old", title: "old", participantIds: ["builder", "operator"] } },
    invocations: { active: { id: "active", requesterId: "operator", conversationId: "old", metadata: { replyMode: "notify" } } },
  });
});

function actor(id: string): ActorIdentity {
  return { id, kind: "person", displayName: id };
}

function agent(id: string, metadata: Record<string, unknown> = {}): AgentDefinition {
  return {
    id,
    kind: "agent",
    displayName: id,
    definitionId: `definition.${id}`,
    agentClass: "general",
    capabilities: ["chat"],
    wakePolicy: "manual",
    homeNodeId: "node-1",
    authorityNodeId: "node-1",
    advertiseScope: "local",
    ownerId: "operator",
    metadata,
  };
}

function endpoint(
  id: string,
  agentId: string,
  state: AgentEndpoint["state"],
  metadata: Record<string, unknown> = {},
): AgentEndpoint {
  return {
    id,
    agentId,
    nodeId: "node-1",
    harness: "codex",
    transport: "codex_app_server",
    state,
    metadata,
  };
}

function conversation(id: string, participantIds: string[], createdAt?: number): ConversationDefinition {
  return {
    id,
    kind: "direct",
    title: id,
    visibility: "private",
    shareMode: "local",
    authorityNodeId: "node-1",
    participantIds,
    ...(createdAt !== undefined ? { metadata: { createdAt } } : {}),
  };
}

function message(id: string, conversationId: string, actorId: string, createdAt: number): MessageRecord {
  return {
    id,
    conversationId,
    actorId,
    originNodeId: "node-1",
    class: "agent",
    body: id,
    visibility: "private",
    policy: "durable",
    createdAt,
  };
}

function invocation(id: string, targetAgentId: string, createdAt: number): InvocationRequest {
  return {
    id,
    requesterId: "operator",
    requesterNodeId: "node-1",
    targetAgentId,
    action: "execute",
    task: id,
    ensureAwake: true,
    stream: false,
    createdAt,
  };
}

function flight(
  id: string,
  invocationId: string,
  targetAgentId: string,
  state: FlightRecord["state"],
  completedAt?: number,
): FlightRecord {
  return {
    id,
    invocationId,
    requesterId: "operator",
    targetAgentId,
    state,
    completedAt,
  };
}

describe("queryRuntimeRegistrySnapshot", () => {
  test("returns only agents for mesh roster synchronization", () => {
    const snapshot = createRuntimeRegistrySnapshot({
      actors: { participant: actor("participant") },
      agents: { participant: agent("participant") },
      endpoints: {
        "endpoint-participant": endpoint("endpoint-participant", "participant", "active"),
      },
      conversations: {
        recent: conversation("recent", ["participant"], 10),
      },
      messages: {
        recent: message("recent", "recent", "participant", 10),
      },
    });

    const result = queryRuntimeRegistrySnapshot(snapshot, { scope: "agents" });

    expect(result.agents).toEqual(snapshot.agents);
    expect(result.agents).not.toBe(snapshot.agents);
    expect(result.actors).toEqual({});
    expect(result.endpoints).toEqual({});
    expect(result.conversations).toEqual({});
    expect(result.messages).toEqual({});
  });

  test("identity scope keeps nodes, actors, and agents and drops history", () => {
    const snapshot = createRuntimeRegistrySnapshot({
      nodes: {
        "node-1": {
          id: "node-1",
          meshId: "mesh-1",
          name: "node",
          advertiseScope: "local",
          registeredAt: 1,
          lastSeenAt: 1,
        },
      },
      actors: { participant: actor("participant") },
      agents: { participant: agent("participant") },
      endpoints: {
        "endpoint-participant": endpoint("endpoint-participant", "participant", "active"),
      },
      conversations: {
        recent: conversation("recent", ["participant"], 10),
      },
      messages: {
        recent: message("recent", "recent", "participant", 10),
      },
      invocations: { "inv-1": invocation("inv-1", "participant", 1) },
      flights: { "flt-1": flight("flt-1", "inv-1", "participant", "running") },
    });

    const result = queryRuntimeRegistrySnapshot(snapshot, { scope: "identity" });
    expect(result.nodes).toEqual(snapshot.nodes);
    expect(result.actors).toEqual(snapshot.actors);
    expect(result.agents).toEqual(snapshot.agents);
    expect(result.agents).not.toBe(snapshot.agents);
    expect(result.endpoints).toEqual({});
    expect(result.conversations).toEqual({});
    expect(result.messages).toEqual({});
    expect(result.invocations).toEqual({});
    expect(result.flights).toEqual({});
    expect(result.collaborationRecords).toEqual({});
    expect(result.bindings).toEqual({});
    expect(result.readCursors).toEqual({});
  });

  test("conversation scope omits unrelated current agent registrations", () => {
    const snapshot = createRuntimeRegistrySnapshot({
      actors: {
        operator: actor("operator"),
        participant: agent("participant"),
        unrelated: agent("unrelated"),
      },
      agents: {
        participant: agent("participant"),
        unrelated: agent("unrelated"),
      },
      endpoints: {
        "endpoint-participant": endpoint("endpoint-participant", "participant", "active"),
        "endpoint-unrelated": endpoint("endpoint-unrelated", "unrelated", "active"),
      },
      conversations: {
        recent: conversation("recent", ["operator", "participant"], 10),
      },
      messages: {
        recent: message("recent", "recent", "participant", 10),
      },
    });

    const result = queryRuntimeRegistrySnapshot(snapshot, {
      since: 1,
      scope: "conversations",
    });

    expect(Object.keys(result.agents)).toEqual(["participant"]);
    expect(Object.keys(result.endpoints)).toEqual(["endpoint-participant"]);
    expect(Object.keys(result.actors).sort()).toEqual(["operator", "participant"]);
  });

  test("keeps a coherent current and recent working set", () => {
    const now = 10 * DAY_MS;
    const since = now - DAY_MS;
    const snapshot = createRuntimeRegistrySnapshot({
      nodes: {
        "node-1": {
          id: "node-1",
          meshId: "mesh-1",
          name: "Node 1",
          advertiseScope: "local",
          registeredAt: 1,
        },
      },
      actors: {
        operator: actor("operator"),
        current: agent("current"),
        stale: agent("stale", { staleLocalRegistration: true }),
        recent: agent("recent", { staleLocalRegistration: true }),
      },
      agents: {
        current: agent("current"),
        stale: agent("stale", { staleLocalRegistration: true }),
        recent: agent("recent", { staleLocalRegistration: true }),
      },
      endpoints: {
        "endpoint-current": endpoint("endpoint-current", "current", "active", { lastSeenAt: 1 }),
        "endpoint-stale": endpoint("endpoint-stale", "stale", "offline", {
          staleLocalRegistration: true,
          lastSeenAt: 1,
        }),
      },
      conversations: {
        recent: conversation("recent", ["operator", "recent"], since + 1),
        old: conversation("old", ["operator", "stale"], since - 1),
      },
      messages: {
        recent: message("recent", "recent", "recent", since + 1),
        old: message("old", "old", "stale", since - 1),
      },
      invocations: {
        active: invocation("active", "recent", since - 1),
        old: invocation("old", "stale", since - 1),
      },
      flights: {
        active: flight("active", "active", "recent", "running"),
        old: flight("old", "old", "stale", "completed", since - 1),
      },
    });

    const result = queryRuntimeRegistrySnapshot(snapshot, { since });

    expect(Object.keys(result.agents).sort()).toEqual(["current", "recent"]);
    expect(Object.keys(result.endpoints)).toEqual(["endpoint-current"]);
    expect(Object.keys(result.messages)).toEqual(["recent"]);
    expect(Object.keys(result.conversations)).toEqual(["recent"]);
    expect(Object.keys(result.invocations)).toEqual(["active"]);
    expect(Object.keys(result.flights)).toEqual(["active"]);
    expect(Object.keys(result.actors).sort()).toEqual(["current", "operator", "recent"]);
  });

  test("returns the full snapshot when no cutoff is supplied", () => {
    const snapshot = createRuntimeRegistrySnapshot();
    expect(queryRuntimeRegistrySnapshot(snapshot)).toBe(snapshot);
  });

  test("retains conversations that carry no timestamp at all", () => {
    // Records written before timestamps were stamped must stay visible to
    // incremental snapshots or every send to them fails downstream.
    const since = 10 * DAY_MS;
    const snapshot = createRuntimeRegistrySnapshot({
      actors: { operator: actor("operator") },
      conversations: {
        legacy: conversation("legacy", ["operator", "legacy"]),
        old: conversation("old", ["operator", "old"], since - 1),
      },
    });

    const result = queryRuntimeRegistrySnapshot(snapshot, { since });

    expect(Object.keys(result.conversations)).toEqual(["legacy"]);
  });

  test("keeps active-flight invocations beyond the per-conversation history cap", () => {
    const activeInvocation = {
      ...invocation("active", "participant", 1),
      conversationId: "channel",
    };
    const completedInvocations = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => {
        const id = `completed-${index}`;
        return [id, {
          ...invocation(id, "participant", index + 2),
          conversationId: "channel",
        }];
      }),
    );
    const completedFlights = Object.fromEntries(
      Object.keys(completedInvocations).map((id, index) => [
        id,
        flight(id, id, "participant", "completed", index + 2),
      ]),
    );
    const snapshot = createRuntimeRegistrySnapshot({
      actors: { operator: actor("operator"), participant: agent("participant") },
      agents: { participant: agent("participant") },
      conversations: {
        channel: {
          ...conversation("channel", ["operator", "participant"], 1),
          kind: "channel",
        },
      },
      invocations: { active: activeInvocation, ...completedInvocations },
      flights: {
        active: flight("active", "active", "participant", "running"),
        ...completedFlights,
      },
    });

    const result = queryRuntimeRegistrySnapshot(snapshot, { since: 1, scope: "conversations" });

    expect(result.invocations.active?.id).toBe("active");
    expect(result.flights.active?.state).toBe("running");
    expect(Object.keys(result.invocations)).toHaveLength(13);
  });

  test("keeps live channel participants beyond the rich-roster cap", () => {
    const participantIds = ["operator", ...Array.from({ length: 33 }, (_, index) => `agent-${index}`)];
    const liveAgentId = participantIds.at(-1)!;
    const participantAgents = Object.fromEntries(
      participantIds.slice(1).map((id) => [id, agent(id)]),
    );
    const snapshot = createRuntimeRegistrySnapshot({
      actors: { operator: actor("operator"), ...participantAgents },
      agents: participantAgents,
      endpoints: {
        live: endpoint("live", liveAgentId, "active"),
      },
      conversations: {
        channel: {
          ...conversation("channel", participantIds, 1),
          kind: "channel",
        },
      },
      messages: {
        recent: message("recent", "channel", "operator", 2),
      },
    });

    const result = queryRuntimeRegistrySnapshot(snapshot, { since: 1, scope: "conversations" });

    expect(result.actors[liveAgentId]?.id).toBe(liveAgentId);
    expect(result.agents[liveAgentId]?.id).toBe(liveAgentId);
    expect(result.endpoints.live?.agentId).toBe(liveAgentId);
  });
});

test("old open and answered questions survive the rolling conversation snapshot", () => {
  const base = { kind: "question" as const, title: "Old question", acceptanceState: "none" as const, createdById: "maya", nextMoveOwnerId: "alex", conversationId: "room", createdAt: 1, updatedAt: 1 };
  const snapshot = createRuntimeRegistrySnapshot({ collaborationRecords: {
    open: { ...base, id: "open", state: "open" },
    answered: { ...base, id: "answered", state: "answered", answer: "Two" },
    closed: { ...base, id: "closed", state: "closed" },
  } });
  const selected = queryRuntimeRegistrySnapshot(snapshot, { since: 10 * DAY_MS, scope: "conversations" });
  expect(Object.keys(selected.collaborationRecords).sort()).toEqual(["answered", "open"]);
});

test("scope=identity excludes stale and retired agents and their ghost actors while preserving current agents and non-agent actors", () => {
  const activeAgent = agent("active-agent");
  const staleAgent = { ...agent("stale-agent"), metadata: { staleLocalRegistration: true } };
  const retiredAgent = { ...agent("retired-agent"), metadata: { retiredFromFleet: true } };
  const human = actor("operator");
  const snapshot = createRuntimeRegistrySnapshot({
    actors: {
      operator: human,
      "active-agent": activeAgent,
      "stale-agent": staleAgent,
      "retired-agent": retiredAgent,
    },
    agents: {
      "active-agent": activeAgent,
      "stale-agent": staleAgent,
      "retired-agent": retiredAgent,
    },
  });
  const identity = queryRuntimeRegistrySnapshot(snapshot, { scope: "identity" });
  expect(Object.keys(identity.agents)).toEqual(["active-agent"]);
  expect(Object.keys(identity.actors).sort()).toEqual(["active-agent", "operator"]);
});

test("conversations carrying top-level createdAt older than since are excluded when idle", () => {
  const snapshot = createRuntimeRegistrySnapshot({
    conversations: {
      old: {
        id: "old",
        kind: "direct",
        title: "Old DM",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node-1",
        participantIds: ["operator"],
        createdAt: 100,
      },
      fresh: {
        id: "fresh",
        kind: "direct",
        title: "Fresh DM",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node-1",
        participantIds: ["operator"],
        createdAt: 5_000,
      },
    },
  });
  const selected = queryRuntimeRegistrySnapshot(snapshot, { since: 1_000, scope: "conversations" });
  expect(Object.keys(selected.conversations)).toEqual(["fresh"]);
});

/** The same rows with none resident, and the size of each store read by collection. */
function coldCopy(full: RuntimeRegistrySnapshot) {
  const reads = { actors: [] as number[], agents: [] as number[], endpoints: [] as number[], conversations: [] as number[] };
  const load = <K extends keyof typeof reads>(kind: K) => (ids: string[]) => {
    reads[kind].push(ids.length);
    return new Map(ids.map(id => [id, full[kind][id]!])) as Map<string, RuntimeRegistrySnapshot[K][string]>;
  };
  const registry = new ColdRegistry({
    actors: load("actors"), agents: load("agents"), endpoints: load("endpoints"), conversations: load("conversations"),
  });
  for (const row of Object.values(full.actors)) registry.actors.add(row, false);
  for (const row of Object.values(full.agents)) registry.agents.add(row, false);
  for (const row of Object.values(full.endpoints)) registry.endpoints.add(row, false);
  for (const row of Object.values(full.conversations)) registry.conversations.add(row, false);
  const snapshot = { ...full };
  registry.attach(snapshot);
  return { snapshot, reads };
}

describe("a registry whose rows are cold", () => {
  test("index rows give the same active-field answer as full rows, without keeping their payload", () => {
    const states: Record<string, Record<string, unknown>> = {
      active: {},
      stale: { staleLocalRegistration: true },
      retired: { retiredFromFleet: true },
      inactive: { inactiveAt: 5 },
      archived: { archivedAt: 5 },
      // Only a numeric stamp takes a record off the field.
      unstamped: { inactiveAt: "5", archivedAt: null },
    };
    const entries = Object.entries(states).map(([id, metadata]) => [id, { ...metadata, profile: { prompt: "private" } }] as const);
    const { snapshot, reads } = coldCopy(createRuntimeRegistrySnapshot({
      agents: Object.fromEntries(entries.map(([id, metadata]) => [id, agent(id, metadata)])),
      endpoints: Object.fromEntries(entries.map(([id, metadata]) => [id, { ...endpoint(id, id, "idle", metadata), updatedAt: 7 }])),
    }));
    const agents = agentDirectory(snapshot.agents);
    const endpoints = endpointDirectory(snapshot.endpoints);

    expect(Object.keys(states).filter(id => isAgentOnActiveField(agents[id]))).toEqual(["active", "unstamped"]);
    expect(Object.keys(states).filter(id => isEndpointOnActiveField(endpoints[id]))).toEqual(["active", "unstamped"]);
    expect(endpoints.active).toMatchObject({ updatedAt: 7 });
    expect(JSON.stringify([agents, endpoints])).not.toContain("private");
    expect(reads).toEqual({ actors: [], agents: [], endpoints: [], conversations: [] });
  });

  test("the agents scope reads cold agents in pages", async () => {
    const full = createRuntimeRegistrySnapshot({
      agents: Object.fromEntries(Array.from({ length: 600 }, (_, i) => ["agent-" + i, agent("agent-" + i)])),
    });
    for (const query of [queryRuntimeRegistrySnapshot, queryRuntimeRegistrySnapshotAsync]) {
      const { snapshot, reads } = coldCopy(full);
      expect((await query(snapshot, { scope: "agents" })).agents).toEqual(full.agents);
      expect(reads.agents).toEqual([256, 256, 88]);
    }
  });

  test("a conversation window reads each current endpoint once and no row alone", () => {
    const ids = Array.from({ length: 300 }, (_, i) => "agent-" + i);
    const full = createRuntimeRegistrySnapshot({
      actors: { operator: actor("operator"), ...Object.fromEntries(ids.map(id => [id, agent(id)])) },
      agents: Object.fromEntries(ids.map(id => [id, agent(id)])),
      // Every third registration is stale, which the index alone can tell.
      endpoints: Object.fromEntries(ids.map((id, i) => [id, endpoint(id, id, "idle", { staleLocalRegistration: i % 3 === 0 })])),
      conversations: { room: { ...conversation("room", [...ids, "operator"], 10), kind: "channel" } },
      messages: { recent: message("recent", "room", "operator", 10) },
    });
    const { snapshot, reads } = coldCopy(full);
    const query = { since: 1, scope: "conversations" } as const;
    expect(queryRuntimeRegistrySnapshot(snapshot, query)).toEqual(queryRuntimeRegistrySnapshot(full, query));
    expect(reads.endpoints).toEqual([200]);
    expect(reads.actors).toHaveLength(1);
    expect(reads.agents).toHaveLength(1);
  });
});

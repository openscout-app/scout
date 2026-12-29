import { describe, expect, test } from "bun:test";

import {
  namedChannelNaturalKey,
  type ActorIdentity,
  type AgentDefinition,
  type AgentEndpoint,
  type ConversationDefinition,
  type FlightRecord,
} from "@openscout/protocol";

import { BrokerHomeService } from "./broker-home-service.js";
import { brokerActorDisplayName } from "./broker-conversation-helpers.js";
import { homeEndpointForAgent } from "./broker-endpoint-selection.js";
import { ColdRegistry, agentDirectory, endpointDirectory, createRuntimeRegistrySnapshot, type RuntimeRegistrySnapshot } from "./registry.js";
import { repoWatchHintsFromBrokerSnapshot } from "./repo-watch/index.js";
import type { ActivityItem } from "./sqlite-store.js";

function actor(input: Partial<ActorIdentity> = {}): ActorIdentity {
  return {
    id: "operator",
    kind: "person",
    displayName: "Operator",
    handle: "operator",
    labels: [],
    metadata: {},
    ...input,
  };
}

function agent(input: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "agent-1",
    kind: "agent",
    definitionId: "agent-1",
    displayName: "Agent One",
    handle: "agent-one",
    selector: "@agent-one",
    defaultSelector: "@agent-one",
    labels: [],
    metadata: {},
    agentClass: "general",
    capabilities: ["chat", "invoke", "deliver"],
    wakePolicy: "manual",
    homeNodeId: "node-local",
    authorityNodeId: "node-local",
    advertiseScope: "local",
    ...input,
  };
}

function endpoint(input: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id: "endpoint-1",
    agentId: "agent-1",
    nodeId: "node-local",
    harness: "codex",
    transport: "tmux",
    state: "idle",
    sessionId: "session-1",
    projectRoot: "/repo",
    metadata: {},
    ...input,
  };
}

function flight(input: Partial<FlightRecord> = {}): FlightRecord {
  return {
    id: "flight-1",
    invocationId: "invocation-1",
    requesterId: "operator",
    targetAgentId: "worker",
    state: "running",
    startedAt: 9_500,
    ...input,
  };
}

function conversation(input: Partial<ConversationDefinition> = {}): ConversationDefinition {
  return {
    id: "channel.shared",
    kind: "channel",
    title: "shared",
    visibility: "workspace",
    shareMode: "shared",
    authorityNodeId: "node-local",
    participantIds: ["operator", "agent-1"],
    metadata: { channel: "shared", naturalKey: namedChannelNaturalKey("shared") },
    ...input,
  };
}

function activity(input: Partial<ActivityItem> = {}): ActivityItem {
  return {
    id: "activity-1",
    kind: "agent_message",
    ts: 1_000,
    messageId: "msg-1",
    actorId: "agent-1",
    conversationId: "channel.shared",
    title: "Agent update",
    summary: "Done",
    ...input,
  };
}

function createService(input: {
  snapshot: RuntimeRegistrySnapshot;
  activityItems?: ActivityItem[];
  projectionState?: "ready" | "warming" | "degraded" | "disabled";
  operatorDisplayName?: string;
  now?: number;
}) {
  const listActivityCalls: Array<{ limit: number }> = [];
  const service = new BrokerHomeService({
    runtimeSnapshot: () => input.snapshot,
    listActivityItems: async (options) => {
      listActivityCalls.push(options);
      return input.activityItems ?? [];
    },
    projectionStatus: () => ({
      state: input.projectionState ?? "ready",
      detail: null,
    }),
    actorDisplayName: (snapshot, actorId) => brokerActorDisplayName(snapshot, actorId, {
      operatorActorId: "operator",
      operatorDisplayName: () => input.operatorDisplayName ?? "Operator",
    }),
    operatorActorId: "operator",
    now: () => input.now ?? 10_000,
  });
  return { service, listActivityCalls };
}

describe("broker home service", () => {
  test("builds ordered agent cards and excludes inactive local registrations", async () => {
    const snapshot = createRuntimeRegistrySnapshot({
      agents: {
        worker: agent({
          id: "worker",
          displayName: "Worker",
          metadata: { role: "reviewer", summary: "Reviews code" },
        }),
        helper: agent({ id: "helper", displayName: "Helper" }),
        offline: agent({
          id: "offline",
          displayName: "Offline",
          metadata: { projectRoot: "/offline-repo" },
        }),
        stale: agent({
          id: "stale",
          displayName: "Stale",
          metadata: { staleLocalRegistration: true },
        }),
        retired: agent({
          id: "retired",
          displayName: "Retired",
          metadata: { retiredFromFleet: true },
        }),
      },
      endpoints: {
        worker: endpoint({
          id: "worker-endpoint",
          agentId: "worker",
          state: "active",
          projectRoot: "/worker-repo",
          metadata: { lastStartedAt: 9_000 },
        }),
        helper: endpoint({
          id: "helper-endpoint",
          agentId: "helper",
          state: "idle",
          projectRoot: undefined,
          cwd: "/helper-repo",
          metadata: { lastStartedAt: 8_000 },
        }),
      },
      flights: {
        worker: flight(),
      },
    });
    const { service } = createService({ snapshot });

    const home = await service.read();

    expect(home.updatedAt).toBe(10_000);
    expect(home.activitySource).toBe("sqlite_projection");
    expect(home.activityState).toBe("ready");
    expect(home.agents.map((agentCard) => agentCard.id)).toEqual([
      "worker",
      "helper",
      "offline",
    ]);
    expect(home.agents[0]).toEqual(expect.objectContaining({
      title: "Worker",
      role: "reviewer",
      summary: "Reviews code",
      projectRoot: "/worker-repo",
      state: "working",
      reachable: true,
      statusLabel: "Working",
      lastSeenAt: 9_000,
    }));
    expect(home.agents[1]).toEqual(expect.objectContaining({
      projectRoot: "/helper-repo",
      state: "available",
      statusLabel: "Available",
    }));
    expect(home.agents[2]).toEqual(expect.objectContaining({
      projectRoot: "/offline-repo",
      state: "offline",
      reachable: false,
      statusLabel: "Offline",
    }));
  });

  test("Home batches cold cards and Repo Watch needs only the resident paths", async () => {
    const snapshot = createRuntimeRegistrySnapshot();
    const cold = createRuntimeRegistrySnapshot();
    const batches: string[][] = [];
    function load<T>(rows: Record<string, T>, ids: string[]) {
      batches.push(ids);
      return new Map(ids.map(id => [id, rows[id]!]));
    }
    const registry = new ColdRegistry({
      agents: ids => load(snapshot.agents, ids),
      endpoints: ids => load(snapshot.endpoints, ids),
      actors: ids => load(snapshot.actors, ids),
      conversations: () => new Map(),
    });
    registry.attach(cold);
    for (let i = 0; i < 400; i++) {
      const id = "card" + i;
      const card = agent({ id, displayName: i ? id : "", metadata: {
        staleLocalRegistration: i >= 40, role: "reviewer", summary: id,
        workspaceRoot: "/repos/workspace" + i, cwd: i === 2 ? "/repos/cwd" : undefined,
      } });
      snapshot.agents[id] = card;
      registry.agents.add(card, false);
      if (i === 1 || i === 2) continue;
      const ep = endpoint({ id, agentId: id, state: "idle", projectRoot: undefined, cwd: undefined,
        metadata: { lastStartedAt: 42, projectRoot: "/repos/endpoint" + i } });
      snapshot.endpoints[id] = ep;
      registry.endpoints.add(ep, false);
    }
    snapshot.actors.card0 = actor({ id: "card0", displayName: "Actor fallback" });
    registry.actors.add(snapshot.actors.card0, false);
    const expected = await createService({ snapshot }).service.read();
    expect(await createService({ snapshot: cold }).service.read()).toEqual(expected);
    expect(batches.map(batch => batch.length)).toEqual([38, 40]);
    expect(repoWatchHintsFromBrokerSnapshot({
      agents: agentDirectory(cold.agents), endpoints: endpointDirectory(cold.endpoints),
    })).toEqual(repoWatchHintsFromBrokerSnapshot(snapshot));
    expect(batches).toHaveLength(2);
  });

  test("does not keep an attached agent working after its flight completes", async () => {
    const snapshot = createRuntimeRegistrySnapshot({
      agents: {
        worker: agent({ id: "worker", displayName: "Worker" }),
      },
      endpoints: {
        worker: endpoint({
          id: "worker-endpoint",
          agentId: "worker",
          state: "active",
        }),
      },
      flights: {
        worker: flight({
          targetAgentId: "worker",
          state: "completed",
          completedAt: 9_900,
        }),
      },
    });
    const { service } = createService({ snapshot });

    const home = await service.read();

    expect(home.agents[0]).toEqual(expect.objectContaining({
      id: "worker",
      state: "available",
      reachable: true,
      statusLabel: "Available",
    }));
  });

  test("projects flight state for agent rows beyond the old 24-card home cutoff", async () => {
    const agents = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => {
        const id = `agent-${String(index).padStart(2, "0")}`;
        return [id, agent({ id, displayName: `Agent ${index}` })];
      }),
    );
    const endpoints = Object.fromEntries(
      Object.keys(agents).map((id) => [
        id,
        endpoint({
          id: `${id}-endpoint`,
          agentId: id,
          state: "active",
        }),
      ]),
    );
    const snapshot = createRuntimeRegistrySnapshot({ agents, endpoints });
    const { service } = createService({ snapshot });

    const home = await service.read();

    expect(home.agents).toHaveLength(30);
    expect(home.agents.every((entry) => entry.state === "available")).toBe(true);
  });

  test("preserves canonical home endpoint preference while indexing the roster", async () => {
    const snapshot = createRuntimeRegistrySnapshot({
      agents: {
        preferred: agent({ id: "preferred", displayName: "Preferred" }),
        state: agent({ id: "state", displayName: "State" }),
        lifecycle: agent({ id: "lifecycle", displayName: "Lifecycle" }),
      },
      endpoints: {
        "preferred-stale": endpoint({
          id: "preferred-stale",
          agentId: "preferred",
          preferred: true,
          state: "active",
          projectRoot: "/wrong-stale",
          metadata: { staleLocalRegistration: true, lastStartedAt: 50_000 },
        }),
        "preferred-offline": endpoint({
          id: "preferred-offline",
          agentId: "preferred",
          preferred: true,
          state: "offline",
          projectRoot: "/preferred",
          metadata: { lastCompletedAt: 1_000 },
        }),
        "preferred-active": endpoint({
          id: "preferred-active",
          agentId: "preferred",
          state: "active",
          projectRoot: "/wrong-active",
          metadata: { lastStartedAt: 40_000 },
        }),
        "state-active": endpoint({
          id: "state-active",
          agentId: "state",
          state: "active",
          projectRoot: "/state",
          metadata: { lastStartedAt: 1_000 },
        }),
        "state-idle": endpoint({
          id: "state-idle",
          agentId: "state",
          state: "idle",
          projectRoot: "/wrong-idle",
          metadata: { lastStartedAt: 40_000 },
        }),
        "lifecycle-old": endpoint({
          id: "lifecycle-old",
          agentId: "lifecycle",
          state: "idle",
          projectRoot: "/wrong-old",
          metadata: { lastStartedAt: 1_000 },
        }),
        "lifecycle-new": endpoint({
          id: "lifecycle-new",
          agentId: "lifecycle",
          state: "idle",
          projectRoot: "/lifecycle",
          metadata: { lastStartedAt: 2_000 },
        }),
      },
    });
    const canonicalEndpointIds = Object.keys(snapshot.agents).map((agentId) =>
      homeEndpointForAgent(snapshot, agentId)?.id
    );
    const { service } = createService({ snapshot });

    const home = await service.read();

    expect(canonicalEndpointIds).toEqual([
      "preferred-offline",
      "state-active",
      "lifecycle-new",
    ]);
    expect(Object.fromEntries(home.agents.map((entry) => [entry.id, entry.projectRoot]))).toEqual({
      preferred: "/preferred",
      state: "/state",
      lifecycle: "/lifecycle",
    });
  });

  test("enumerates the endpoint registry once for a multi-agent home read", async () => {
    const agents = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => {
        const id = `agent-${index}`;
        return [id, agent({ id, displayName: `Agent ${index}` })];
      }),
    );
    const snapshot = createRuntimeRegistrySnapshot({
      agents,
      endpoints: Object.fromEntries(Object.keys(agents).map((agentId) => [
        `${agentId}-endpoint`,
        endpoint({ id: `${agentId}-endpoint`, agentId }),
      ])),
    });
    let endpointEnumerations = 0;
    snapshot.endpoints = new Proxy(snapshot.endpoints, {
      ownKeys(target) {
        endpointEnumerations += 1;
        return Reflect.ownKeys(target);
      },
    });
    const { service } = createService({ snapshot });

    const home = await service.read();

    expect(home.agents).toHaveLength(40);
    expect(endpointEnumerations).toBe(1);
  });

  test("shapes recent message activity and filters non-home rows", async () => {
    const snapshot = createRuntimeRegistrySnapshot({
      actors: {
        operator: actor({ displayName: "Configured Operator" }),
      },
      agents: {
        "agent-1": agent(),
      },
      conversations: {
        "channel.shared": conversation(),
        "channel.docs": conversation({
          id: "channel.docs",
          title: "docs",
          metadata: { channel: "docs", naturalKey: namedChannelNaturalKey("docs") },
        }),
      },
    });
    const { service, listActivityCalls } = createService({
      snapshot,
      operatorDisplayName: "Arach",
      activityItems: [
        activity({
          id: "stale-flight",
          kind: "flight_updated",
          messageId: "msg-stale",
          summary: "Stale running flight reconciled: endpoint disappeared",
        }),
        activity({
          id: "no-message",
          kind: "invocation_recorded",
          messageId: undefined,
        }),
        activity({
          id: "status-row",
          kind: "status_message",
          messageId: "msg-status",
          title: "Stored",
          summary: "Will deliver when online.",
        }),
        activity({
          id: "operator-row",
          actorId: undefined,
          conversationId: "channel.docs",
          messageId: "msg-operator",
          title: undefined,
          summary: "Manual update",
          ts: 2_000,
        }),
      ],
    });

    const home = await service.read();

    expect(listActivityCalls).toEqual([{ limit: 96 }]);
    expect(home.activity).toEqual([
      {
        id: "msg-status",
        kind: "system",
        actorId: "agent-1",
        actorName: "Agent One",
        title: "Stored",
        detail: "Will deliver when online.",
        conversationId: "channel.shared",
        channel: "shared",
        timestamp: 1_000,
      },
      {
        id: "msg-operator",
        kind: "message",
        actorId: "operator",
        actorName: "Arach",
        title: "Arach",
        detail: "Manual update",
        conversationId: "channel.docs",
        channel: "docs",
        timestamp: 2_000,
      },
    ]);
  });

  test("returns runtime message activity without waiting for a warming projection", async () => {
    const snapshot = createRuntimeRegistrySnapshot({
      actors: {
        operator: actor({ displayName: "Configured Operator" }),
      },
      conversations: {
        "channel.shared": conversation(),
      },
      messages: {
        older: {
          id: "older",
          conversationId: "channel.shared",
          actorId: "operator",
          originNodeId: "node-local",
          class: "agent",
          body: "Earlier update",
          visibility: "workspace",
          policy: "durable",
          createdAt: 1_000,
        },
        newer: {
          id: "newer",
          conversationId: "channel.shared",
          actorId: "operator",
          originNodeId: "node-local",
          class: "status",
          body: "Restoring recent activity",
          visibility: "workspace",
          policy: "durable",
          createdAt: 2_000,
        },
      },
    });
    const { service, listActivityCalls } = createService({
      snapshot,
      projectionState: "warming",
      activityItems: [activity()],
      operatorDisplayName: "Arach",
    });

    const home = await service.read();

    expect(listActivityCalls).toEqual([]);
    expect(home.activitySource).toBe("runtime_snapshot");
    expect(home.activityState).toBe("warming");
    expect(home.activity.map((item) => item.id)).toEqual(["newer", "older"]);
    expect(home.activity[0]).toEqual(expect.objectContaining({
      kind: "system",
      actorName: "Arach",
      channel: "shared",
      detail: "Restoring recent activity",
    }));
  });
});

import { describe, expect, test } from "bun:test";

import type { ScoutBrokerProjectionStatus, ScoutBrokerStorageStatus } from "./broker-api.js";
import { createBrokerCoreService, readLocalAgentRecords } from "./broker-core-service.js";
import { withRosterTags } from "./agent-roster-service.js";
import type { ConversationDefinition } from "@openscout/protocol";
import { createRuntimeRegistrySnapshot, markRoutingRegistryVersion, type RuntimeRegistrySnapshot } from "./registry.js";
import type { ActivityItem } from "./sqlite-store.js";

test("notification routing uses metadata peek without creating a history snapshot", async () => {
  const calls: string[] = [];
  const snapshot = createRuntimeRegistrySnapshot();
  Object.defineProperty(snapshot, "messages", { get: () => { throw new Error("must not capture history"); } });
  const service = createReadOnlyBrokerCoreService(snapshot, undefined, undefined, calls);
  expect(await service.readNotificationRouting!()).toEqual({ conversations: {}, invocations: {} });
  expect(calls).toEqual(["peek"]);
});

function createReadOnlyBrokerCoreService(
  snapshot: RuntimeRegistrySnapshot,
  projectionStatus?: ScoutBrokerProjectionStatus,
  startupStatus?: { state: "restoring" | "ready"; mutationsAdmitted: boolean; historyReady?: boolean },
  runtimeCalls?: string[],
  storageStatus?: ScoutBrokerStorageStatus,
  readConversation?: (id: string) => Promise<ConversationDefinition | undefined>,
) {
  return createBrokerCoreService({
    baseUrl: "http://broker.test",
    nodeId: "node-1",
    meshId: "mesh-1",
    localNode: {
      id: "node-1",
      meshId: "mesh-1",
      name: "node-1",
      advertiseScope: "local",
      registeredAt: 1,
      lastSeenAt: 1,
    },
    runtime: {
      snapshot: () => {
        runtimeCalls?.push("snapshot");
        return snapshot;
      },
      peek: () => {
        runtimeCalls?.push("peek");
        return snapshot;
      },
    },
    projection: {
      listActivityItems: async () => [],
    },
    journal: {
      listCollaborationRecords: () => [],
      listCollaborationEvents: () => [],
      listDeliveries: () => [],
      listDeliveryAttempts: () => [],
      listScoutDispatches: () => [],
    },
    threadEvents: {
      replay: async () => [],
      snapshot: async (conversationId) => ({
        conversation: {
          id: conversationId,
          kind: "direct",
          authorityNodeId: "node-1",
          participantIds: [],
          visibility: "private",
          createdAt: 1,
          updatedAt: 1,
        },
        latestSeq: 0,
        messages: [],
        collaboration: [],
        activeFlights: [],
      }),
      openWatch: async (request) => ({
        watchId: `${request.watcherId}-watch`,
        conversationId: request.conversationId,
        authorityNodeId: "node-1",
        acceptedAfterSeq: request.afterSeq ?? 0,
        latestSeq: 0,
        leaseExpiresAt: 999,
        mode: "snapshot_then_stream",
      }),
      renewWatch: async (request) => ({
        watchId: request.watchId,
        leaseExpiresAt: 999,
      }),
      closeWatch: async () => {},
    },
    isReconciledStaleFlightActivityItem: () => false,
    ...(projectionStatus
      ? { readProjectionStatus: () => projectionStatus }
      : {}),
    ...(startupStatus
      ? { readStartupStatus: () => startupStatus }
      : {}),
    ...(storageStatus
      ? { readStorageStatus: () => storageStatus }
      : {}),
    ...(readConversation ? { readConversation } : {}),
    executeCommand: async () => ({ ok: true }),
  });
}

test("conversation lookup by id finds conversations only the durable store holds", async () => {
  const live: ConversationDefinition = {
    id: "chn-live", kind: "channel", title: "live", visibility: "workspace",
    shareMode: "local", authorityNodeId: "node-1", participantIds: ["operator"],
  };
  const stored: ConversationDefinition = { ...live, id: "chn-stored", title: "stored" };
  const snapshot = createRuntimeRegistrySnapshot({ conversations: { [live.id]: live } });
  const durable = new Map([[stored.id, stored]]);
  const service = createReadOnlyBrokerCoreService(
    snapshot, undefined, undefined, undefined, undefined,
    async (id) => (Object.hasOwn(snapshot.conversations, id) ? snapshot.conversations[id] : undefined) ?? durable.get(id),
  );

  expect(await service.readConversationById!("chn-live")).toEqual(live);
  expect(await service.readConversationById!("chn-stored")).toEqual(stored);
  expect(await service.readConversationById!("chn-unknown")).toBeNull();
  expect(await service.readConversationById!("constructor")).toBeNull();
});

describe("createBrokerCoreService", () => {
  test("serves only current locally authoritative agents without cloning the full registry", async () => {
    const calls: string[] = [];
    const snapshot = createRuntimeRegistrySnapshot({
      agents: {
        "agent-1": {
          id: "agent-1",
          kind: "agent",
          definitionId: "agent-1",
          displayName: "Agent One",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "on_demand",
          homeNodeId: "node-1",
          authorityNodeId: "node-1",
          advertiseScope: "local",
        },
        "agent-local-stale": {
          id: "agent-local-stale",
          kind: "agent",
          definitionId: "agent-local-stale",
          displayName: "Stale Local Agent",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "on_demand",
          homeNodeId: "node-1",
          authorityNodeId: "node-1",
          advertiseScope: "local",
          metadata: { staleLocalRegistration: true },
        },
        "agent-local-retired": {
          id: "agent-local-retired",
          kind: "agent",
          definitionId: "agent-local-retired",
          displayName: "Retired Local Agent",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "on_demand",
          homeNodeId: "node-1",
          authorityNodeId: "node-1",
          advertiseScope: "local",
          metadata: { retiredFromFleet: true },
        },
        "agent-transitive": {
          id: "agent-transitive",
          kind: "agent",
          definitionId: "agent-transitive",
          displayName: "Transitive Peer Agent",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "on_demand",
          homeNodeId: "node-2",
          authorityNodeId: "node-2",
          advertiseScope: "mesh",
        },
      },
      messages: {
        "message-1": {
          id: "message-1",
          conversationId: "conversation-1",
          actorId: "agent-1",
          originNodeId: "node-1",
          class: "agent",
          body: "large history that must stay out of peer discovery",
          visibility: "private",
          policy: "durable",
          createdAt: 1,
        },
      },
    });

    const result = await createReadOnlyBrokerCoreService(
      snapshot,
      undefined,
      undefined,
      calls,
    ).readSnapshot({ scope: "agents" });

    expect(calls).toEqual(["peek"]);
    expect(Object.keys(result.agents)).toEqual(["agent-1"]);
    expect(result.messages).toEqual({});
  });

  test("filters local agent records once per registry version and shares the frozen view", () => {
    const local = (id: string, homeNodeId: string, metadata?: Record<string, unknown>) => ({
      id, kind: "agent" as const, definitionId: id, displayName: id, agentClass: "general" as const,
      capabilities: ["chat" as const], wakePolicy: "on_demand" as const, homeNodeId, authorityNodeId: homeNodeId,
      advertiseScope: "local" as const, ...(metadata ? { metadata } : {}),
    });
    const registry = createRuntimeRegistrySnapshot({
      agents: {
        "agent-1": local("agent-1", "node-1"),
        "agent-stale": local("agent-stale", "node-1", { staleLocalRegistration: true }),
        "agent-remote": local("agent-remote", "node-2"),
      },
    });
    markRoutingRegistryVersion(registry);

    const first = readLocalAgentRecords(registry, "node-1");
    expect(Object.keys(first)).toEqual(["agent-1"]);
    expect(Object.isFrozen(first)).toBe(true);
    expect(first["agent-1"]).toBe(registry.agents["agent-1"]);
    expect(readLocalAgentRecords(registry, "node-1")).toBe(first);
    expect(Object.keys(readLocalAgentRecords(registry, "node-2"))).toEqual(["agent-remote"]);

    registry.agents["agent-2"] = local("agent-2", "node-1");
    markRoutingRegistryVersion(registry);
    const next = readLocalAgentRecords(registry, "node-1");
    expect(next).not.toBe(first);
    expect(Object.keys(next)).toEqual(["agent-1", "agent-2"]);

    // An unversioned view is filtered on every read.
    const unversioned = createRuntimeRegistrySnapshot({ agents: { ...registry.agents } });
    expect(readLocalAgentRecords(unversioned, "node-1")).not.toBe(readLocalAgentRecords(unversioned, "node-1"));
  });

  test("encodes the mesh snapshot body once per registry version", async () => {
    const local = (id: string, homeNodeId: string, metadata?: Record<string, unknown>) => ({
      id, kind: "agent" as const, definitionId: id, displayName: id, agentClass: "general" as const,
      capabilities: ["chat" as const], wakePolicy: "on_demand" as const, homeNodeId, authorityNodeId: homeNodeId,
      advertiseScope: "local" as const, ...(metadata ? { metadata } : {}),
    });
    const registry = createRuntimeRegistrySnapshot({
      agents: {
        "agent-1": { ...local("agent-1", "node-1"), roster: { number: 1, projectCode: "OS" } } as never,
        "agent-stale": local("agent-stale", "node-1", { staleLocalRegistration: true }),
        "agent-remote": local("agent-remote", "node-2"),
      },
    });
    markRoutingRegistryVersion(registry);
    const service = createReadOnlyBrokerCoreService(registry);

    const stringify = JSON.stringify;
    let encodes = 0;
    JSON.stringify = ((...args: Parameters<typeof stringify>) => { encodes += 1; return stringify(...args); }) as typeof stringify;
    let first: Buffer;
    let repeats: Buffer[];
    try {
      first = service.readMeshSnapshotBody!();
      repeats = [service.readMeshSnapshotBody!(), service.readMeshSnapshotBody!(), service.readMeshSnapshotBody!()];
    } finally {
      JSON.stringify = stringify;
    }
    // One encode for the version; every repeat poll is the same bytes.
    expect(encodes).toBe(1);
    for (const body of repeats) expect(body).toBe(first);

    // The bytes are what the route sent before: the agents scope, roster tags stripped.
    const legacy = withRosterTags(await service.readSnapshot({ scope: "agents" }), new Map());
    expect(first.toString("utf8")).toBe(JSON.stringify(legacy));
    expect(Object.keys(JSON.parse(first.toString("utf8")).agents)).toEqual(["agent-1"]);
    expect(JSON.parse(first.toString("utf8")).agents["agent-1"].roster).toBeUndefined();

    // A registry mutation advances the version and the body.
    registry.agents["agent-2"] = local("agent-2", "node-1");
    markRoutingRegistryVersion(registry);
    const next = service.readMeshSnapshotBody!();
    expect(next).not.toBe(first);
    expect(Object.keys(JSON.parse(next.toString("utf8")).agents)).toEqual(["agent-1", "agent-2"]);
    expect(service.readMeshSnapshotBody!()).toBe(next);

    // An unversioned registry is encoded on every read.
    const unversioned = createReadOnlyBrokerCoreService(createRuntimeRegistrySnapshot({ agents: { ...registry.agents } }));
    expect(unversioned.readMeshSnapshotBody!()).not.toBe(unversioned.readMeshSnapshotBody!());
  });

  test("includes projection status in broker health without changing broker readiness", async () => {
    const projection = {
      state: "degraded",
      detail: "database schema is newer than this runtime",
    } satisfies ScoutBrokerProjectionStatus;

    const health = await createReadOnlyBrokerCoreService(
      createRuntimeRegistrySnapshot(),
      projection,
    ).readHealth();

    expect(health.ok).toBe(true);
    expect(health.projection).toEqual(projection);
  });

  test("reports whether startup recovery still gates normal traffic", async () => {
    const startup = {
      state: "restoring",
      mutationsAdmitted: false,
    } as const;

    const health = await createReadOnlyBrokerCoreService(
      createRuntimeRegistrySnapshot(),
      undefined,
      startup,
    ).readHealth();

    expect(health.ok).toBe(true);
    expect(health.startup).toEqual(startup);
  });

  test("reports failing journal writes as storage status while the broker stays live", async () => {
    const storage = {
      journal: {
        state: "failing",
        since: 10,
        lastFailedAt: 20,
        failures: 3,
        code: "ENOSPC",
        error: "ENOSPC: no space left on device, write",
      },
    } satisfies ScoutBrokerStorageStatus;

    const health = await createReadOnlyBrokerCoreService(
      createRuntimeRegistrySnapshot(),
      undefined,
      undefined,
      undefined,
      storage,
    ).readHealth();

    expect(health.ok).toBe(true);
    expect(health.storage).toEqual(storage);
    expect(health.legacyMigration).toBeUndefined();
  });

  test("surfaces failed legacy journal migration on /health while keeping ok true", async () => {
    const failedMigration = {
      status: "failed" as const,
      error: 'Unsupported legacy journal entry kind "future.unknown".',
      attempted: true,
      migrated: false,
      renamedTo: null,
    };
    const storage = {
      spine: {
        mode: "primary",
        migration: failedMigration,
        migrationReport: failedMigration,
        migrationError: failedMigration.error,
      },
      legacyMigration: failedMigration,
    } satisfies ScoutBrokerStorageStatus;

    const health = await createReadOnlyBrokerCoreService(
      createRuntimeRegistrySnapshot(),
      undefined,
      undefined,
      undefined,
      storage,
    ).readHealth();

    expect(health.ok).toBe(true);
    expect(health.legacyMigration).toEqual(failedMigration);
    expect(health.storage?.legacyMigration).toEqual(failedMigration);

    const skippedHealth = await createReadOnlyBrokerCoreService(
      createRuntimeRegistrySnapshot(),
      undefined,
      undefined,
      undefined,
      {
        legacyMigration: {
          status: "skipped",
          error: null,
          attempted: false,
          migrated: false,
          renamedTo: null,
        },
      },
    ).readHealth();
    expect(skippedHealth.ok).toBe(true);
    expect(skippedHealth.legacyMigration).toBeUndefined();
  });

  test("builds broker reads around runtime state and delegates writes", async () => {
    const snapshot = createRuntimeRegistrySnapshot({
      messages: {
        "msg-1": {
          id: "msg-1",
          conversationId: "conv-1",
          actorId: "agent-1",
          originNodeId: "node-1",
          class: "agent",
          body: "hello",
          visibility: "workspace",
          policy: "durable",
          createdAt: 100,
        },
      },
      collaborationRecords: {
        "rec-1": {
          id: "rec-1",
          kind: "task",
          title: "Investigate",
          createdById: "agent-1",
          createdAt: 100,
          updatedAt: 100,
        },
      },
    });

    const activityItems: ActivityItem[] = [
      {
        id: "act-1",
        kind: "message_posted",
        ts: 100,
        agentId: "agent-1",
        messageId: "msg-1",
        title: "hello",
      },
      {
        id: "act-2",
        kind: "flight_updated",
        ts: 101,
        flightId: "flt-1",
      },
    ];
    const commands: unknown[] = [];
    const delivered: string[] = [];
    let capabilitiesQuery: { force?: boolean } | undefined;

    const service = createBrokerCoreService({
      baseUrl: "http://broker.test",
      nodeId: "node-1",
      meshId: "mesh-1",
      localNode: {
        id: "node-1",
        meshId: "mesh-1",
        name: "node-1",
        advertiseScope: "local",
        registeredAt: 1,
        lastSeenAt: 1,
      },
      runtime: {
        snapshot: () => snapshot,
        peek: () => snapshot,
      },
      projection: {
        listActivityItems: async () => activityItems,
      },
      journal: {
        listCollaborationRecords: () => Object.values(snapshot.collaborationRecords),
        listCollaborationEvents: () => [],
        listDeliveries: () => [],
        listDeliveryAttempts: () => [],
        listScoutDispatches: () => [],
      },
      threadEvents: {
        replay: async () => [],
        snapshot: async () => ({
          conversation: {
            id: "conv-1",
            kind: "direct",
            authorityNodeId: "node-1",
            participantIds: ["agent-1"],
            visibility: "workspace",
            createdAt: 100,
            updatedAt: 100,
          },
          latestSeq: 0,
          messages: [],
          collaboration: [],
          activeFlights: [],
        }),
        openWatch: async (request) => ({
          watchId: `${request.watcherId}-watch`,
          conversationId: request.conversationId,
          authorityNodeId: "node-1",
          acceptedAfterSeq: request.afterSeq ?? 0,
          latestSeq: 0,
          leaseExpiresAt: 999,
          mode: "snapshot_then_stream",
        }),
        renewWatch: async (request) => ({
          watchId: request.watchId,
          leaseExpiresAt: 999,
        }),
        closeWatch: async () => {},
      },
      isReconciledStaleFlightActivityItem: (item) => item.id === "act-2",
      build: {
        packageName: "@openscout/runtime",
        version: "0.test",
        commit: "abc123",
        branch: "lane-c",
        buildNumber: "42",
        mode: "dev",
      },
      readChildServices: () => ({
        web: {
          managed: true,
          managedBy: "broker",
          state: "running",
          pid: 4242,
          port: 43120,
          url: "http://127.0.0.1:43120",
          healthy: null,
        },
      }),
      readCapabilities: async (query) => {
        capabilitiesQuery = query;
        return {
          generatedAt: 123,
          scope: { machineId: "node-1" },
          sources: [{
            kind: "harness_adapter",
            id: "codex",
            capturedAt: 123,
          }],
          capabilities: [],
          warnings: [],
        };
      },
      executeCommand: async (command) => {
        commands.push(command);
        return { ok: true };
      },
      deliver: async (request) => {
        delivered.push(request.id);
        return {
          kind: "delivery",
          accepted: true,
          routeKind: "dm",
          conversation: {
            id: "conv-1",
            kind: "direct",
            title: "Conversation",
            visibility: "private",
            shareMode: "local",
            authorityNodeId: "node-1",
            participantIds: ["agent-1"],
          },
          message: {
            id: "msg-deliver-1",
            conversationId: "conv-1",
            actorId: request.requesterId,
            originNodeId: request.requesterNodeId,
            class: "agent",
            body: request.body,
            visibility: "private",
            policy: "durable",
            createdAt: request.createdAt,
          },
          targetAgentId: request.targetAgentId,
        };
      },
    });

    const health = await service.readHealth();
    const capabilities = await service.readCapabilities?.({ force: true });
    const capabilityAvailability = await service.readCapabilityAvailability?.({
      capabilityId: "cap:missing",
      methodName: "call",
      requireReady: true,
      force: true,
    });
    const messages = await service.readMessages?.({ limit: 10 });
    const activity = await service.readActivity?.({ limit: 10 });
    const records = await service.readCollaborationRecords?.({ limit: 10 });
    const closeWatch = await service.closeThreadWatch?.({ watchId: "watch-1" });
    const delivery = await service.deliver?.({
      id: "deliver-1",
      requesterId: "agent-1",
      requesterNodeId: "node-1",
      body: "deliver this",
      intent: "tell",
      targetAgentId: "agent-2",
      createdAt: 102,
    });
    const post = await service.postConversationMessage?.({
      id: "msg-2",
      conversationId: "conv-1",
      actorId: "agent-1",
      originNodeId: "node-1",
      class: "agent",
      body: "next",
      visibility: "workspace",
      policy: "durable",
      createdAt: 101,
    });

    expect(health.counts?.messages).toBe(1);
    expect(health.counts?.collaborationRecords).toBe(1);
    expect(health.build).toEqual({
      packageName: "@openscout/runtime",
      version: "0.test",
      commit: "abc123",
      branch: "lane-c",
      buildNumber: "42",
      mode: "dev",
    });
    expect(health.services?.web).toEqual({
      managed: true,
      managedBy: "broker",
      state: "running",
      pid: 4242,
      port: 43120,
      url: "http://127.0.0.1:43120",
      healthy: null,
    });
    expect(capabilities).toEqual({
      generatedAt: 123,
      scope: { machineId: "node-1" },
      sources: [{
        kind: "harness_adapter",
        id: "codex",
        capturedAt: 123,
      }],
      capabilities: [],
      warnings: [],
    });
    expect(capabilitiesQuery).toEqual({ force: true });
    expect(capabilityAvailability).toEqual({
      decision: "deny",
      capabilityId: "cap:missing",
      reason: "capability_missing",
      detail: "Capability is not present in the current matrix snapshot.",
    });
    expect(messages?.map((message) => message.id)).toEqual(["msg-1"]);
    expect(activity?.map((item) => item.id)).toEqual(["act-1"]);
    expect(records).toEqual(Object.values(snapshot.collaborationRecords));
    expect(closeWatch).toEqual({ ok: true, watchId: "watch-1" });
    expect(delivery).toEqual(expect.objectContaining({
      kind: "delivery",
      targetAgentId: "agent-2",
    }));
    expect(post).toEqual({ ok: true });
    expect(delivered).toEqual(["deliver-1"]);
    expect(commands).toEqual([
      {
        kind: "conversation.post",
        message: expect.objectContaining({ id: "msg-2" }),
      },
    ]);
  });

  test("keeps requester wait timeouts out of message reads but exposes the flight as a warning", async () => {
    const snapshot = createRuntimeRegistrySnapshot({
      agents: {
        "agent-1": {
          id: "agent-1",
          kind: "agent",
          definitionId: "agent-1",
          displayName: "Agent One",
          agentClass: "general",
          capabilities: ["chat", "invoke"],
          wakePolicy: "on_demand",
          homeNodeId: "node-1",
          authorityNodeId: "node-1",
          advertiseScope: "local",
        },
      },
      conversations: {
        "conv-1": {
          id: "conv-1",
          kind: "direct",
          title: "Agent One",
          authorityNodeId: "node-1",
          participantIds: ["operator", "agent-1"],
          visibility: "private",
          shareMode: "local",
        },
      },
      messages: {
        "msg-1": {
          id: "msg-1",
          conversationId: "conv-1",
          actorId: "operator",
          originNodeId: "node-1",
          class: "agent",
          body: "please review this",
          audience: { notify: ["agent-1"] },
          visibility: "private",
          policy: "durable",
          createdAt: 100,
        },
        "msg-timeout": {
          id: "msg-timeout",
          conversationId: "conv-1",
          actorId: "scout",
          originNodeId: "node-1",
          class: "status",
          body: "Agent One is still working; Scout stopped waiting for a synchronous result after 300000ms.",
          replyToMessageId: "msg-1",
          visibility: "private",
          policy: "durable",
          createdAt: 150,
          metadata: {
            source: "broker",
            invocationId: "inv-1",
            flightId: "flight-1",
          },
        },
      },
      invocations: {
        "inv-1": {
          id: "inv-1",
          requesterId: "operator",
          requesterNodeId: "node-1",
          targetAgentId: "agent-1",
          action: "execute",
          task: "review this",
          conversationId: "conv-1",
          messageId: "msg-1",
          ensureAwake: true,
          stream: false,
          createdAt: 110,
        },
      },
      flights: {
        "flight-1": {
          id: "flight-1",
          invocationId: "inv-1",
          requesterId: "operator",
          targetAgentId: "agent-1",
          state: "waiting",
          summary: "Agent One is still working; Scout stopped waiting for a synchronous result after 300000ms.",
          startedAt: 120,
          metadata: {
            requesterTimedOut: true,
            timeoutScope: "requester_wait",
          },
        },
      },
    });
    const service = createReadOnlyBrokerCoreService(snapshot);

    const messages = await service.readMessages?.({ conversationId: "conv-1", limit: 10 });
    const feed = await service.readAgentBrokerFeed?.({ agentId: "agent-1", limit: 10 });

    expect(messages?.map((message) => message.id)).toEqual(["msg-1"]);
    expect(feed?.items).toContainEqual(expect.objectContaining({
      kind: "flight",
      severity: "warning",
      flightId: "flight-1",
    }));
    expect(feed?.items).not.toContainEqual(expect.objectContaining({
      messageId: "msg-timeout",
    }));
    expect(feed?.counts.errors).toBe(0);
    expect(feed?.counts.warnings).toBeGreaterThanOrEqual(1);
  });

  test("splits top-level agent counts from raw registration records", async () => {
    const makeAgent = (
      id: string,
      input: {
        homeNodeId?: string;
        authorityNodeId?: string;
        metadata?: Record<string, unknown>;
      } = {},
    ) => ({
      id,
      kind: "agent" as const,
      displayName: id,
      definitionId: id.split(".")[0] ?? id,
      agentClass: "general" as const,
      capabilities: ["chat" as const],
      wakePolicy: "on_demand" as const,
      homeNodeId: input.homeNodeId ?? "node-1",
      authorityNodeId: input.authorityNodeId ?? input.homeNodeId ?? "node-1",
      advertiseScope: "local" as const,
      metadata: input.metadata,
    });
    const snapshot = createRuntimeRegistrySnapshot({
      agents: {
        "configured.main.node-1": makeAgent("configured.main.node-1", {
          metadata: { source: "relay-agent-registry" },
        }),
        "persistent-card.main.node-1": makeAgent("persistent-card.main.node-1", {
          metadata: {
            source: "relay-agent-registry",
            cardLifecycle: { kind: "persistent" },
          },
        }),
        "reply-card.main.node-1": makeAgent("reply-card.main.node-1", {
          metadata: {
            source: "relay-agent-registry",
            cardLifecycle: { kind: "one_time" },
          },
        }),
        "managed.main.node-1": makeAgent("managed.main.node-1", {
          metadata: { source: "scout-managed", externalSource: "card_create" },
        }),
        "pairing-session.main.node-1": makeAgent("pairing-session.main.node-1", {
          metadata: { source: "scout-managed", externalSource: "pairing-session" },
        }),
        "remote.main.node-2": makeAgent("remote.main.node-2", {
          homeNodeId: "node-2",
          authorityNodeId: "node-2",
          metadata: { source: "relay-agent-registry" },
        }),
        "stale.main.node-1": makeAgent("stale.main.node-1", {
          metadata: {
            source: "relay-agent-registry",
            staleLocalRegistration: true,
            replacedByAgentId: "configured.main.node-1",
          },
        }),
        "retired.main.node-1": makeAgent("retired.main.node-1", {
          metadata: { source: "relay-agent-registry", retiredFromFleet: true },
        }),
      },
    });

    const health = await createReadOnlyBrokerCoreService(snapshot).readHealth();

    expect(health.counts).toMatchObject({
      agents: 3,
      configuredAgents: 2,
      scoutManagedAgents: 1,
      currentAgentRegistrations: 6,
      localAgentRegistrations: 5,
      remoteAgentRegistrations: 1,
      staleAgentRegistrations: 1,
      retiredAgentRegistrations: 1,
      oneTimeAgentCards: 1,
      persistentAgentCards: 1,
      agentRecords: 8,
      rawAgentRecords: 8,
    });
  });

  test("builds an agent broker feed from messages, status, and broker error records", async () => {
    const snapshot = createRuntimeRegistrySnapshot({
      agents: {
        "agent-1": {
          id: "agent-1",
          kind: "agent",
          definitionId: "agent-1",
          displayName: "Agent One",
          agentClass: "general",
          capabilities: ["chat", "invoke"],
          wakePolicy: "on_demand",
          homeNodeId: "node-1",
          authorityNodeId: "node-1",
          advertiseScope: "local",
        },
      },
      endpoints: {
        "endpoint-1": {
          id: "endpoint-1",
          agentId: "agent-1",
          nodeId: "node-1",
          harness: "claude",
          transport: "tmux",
          state: "offline",
          metadata: {
            lastError: "composer did not submit",
            lastFailureStage: "dispatch_stalled",
            lastFailedAt: 180,
          },
        },
      },
      conversations: {
        "conv-1": {
          id: "conv-1",
          kind: "direct",
          title: "Agent One DM",
          authorityNodeId: "node-1",
          participantIds: ["operator", "agent-1"],
          visibility: "workspace",
          shareMode: "local",
        },
      },
      messages: {
        "msg-1": {
          id: "msg-1",
          conversationId: "conv-1",
          actorId: "operator",
          originNodeId: "node-1",
          class: "agent",
          body: "please take this",
          audience: { notify: ["agent-1"] },
          visibility: "workspace",
          policy: "durable",
          createdAt: 110,
        },
      },
      invocations: {
        "inv-1": {
          id: "inv-1",
          requesterId: "operator",
          requesterNodeId: "node-1",
          targetAgentId: "agent-1",
          action: "execute",
          task: "do the work",
          conversationId: "conv-1",
          messageId: "msg-1",
          ensureAwake: true,
          stream: false,
          createdAt: 120,
        },
      },
      flights: {
        "flight-1": {
          id: "flight-1",
          invocationId: "inv-1",
          requesterId: "operator",
          targetAgentId: "agent-1",
          state: "failed",
          summary: "Dispatch stalled",
          error: "composer did not submit",
          startedAt: 130,
          completedAt: 140,
        },
      },
    });

    const service = createBrokerCoreService({
      baseUrl: "http://broker.test",
      nodeId: "node-1",
      meshId: "mesh-1",
      localNode: {
        id: "node-1",
        meshId: "mesh-1",
        name: "node-1",
        advertiseScope: "local",
        registeredAt: 1,
        lastSeenAt: 1,
      },
      runtime: {
        snapshot: () => snapshot,
        peek: () => snapshot,
      },
      projection: {
        listActivityItems: async () => [
          {
            id: "activity:status:1",
            kind: "ask_failed",
            ts: 150,
            agentId: "agent-1",
            actorId: "agent-1",
            flightId: "flight-1",
            title: "Dispatch stalled",
            summary: "composer did not submit",
            payload: { state: "failed" },
          },
        ],
      },
      journal: {
        listCollaborationRecords: () => [],
        listCollaborationEvents: () => [],
        listDeliveries: () => [
          {
            id: "delivery-1",
            messageId: "msg-1",
            invocationId: "inv-1",
            targetId: "agent-1",
            targetKind: "agent",
            transport: "tmux",
            reason: "invocation",
            policy: "durable",
            status: "accepted",
          },
        ],
        listDeliveryAttempts: () => [
          {
            id: "attempt-1",
            deliveryId: "delivery-1",
            attempt: 1,
            status: "failed",
            error: "tmux pane was stale",
            createdAt: 155,
          },
        ],
        listScoutDispatches: () => [
          {
            id: "dispatch-1",
            kind: "unavailable",
            askedLabel: "@agent-1",
            detail: "No online endpoint",
            candidates: [],
            target: {
              agentId: "agent-1",
              displayName: "Agent One",
              reason: "manual_wake_required",
              detail: "Manual wake required",
              endpointState: "offline",
              transport: "tmux",
            },
            dispatchedAt: 170,
            dispatcherNodeId: "node-1",
            requesterId: "operator",
            conversationId: "conv-1",
            invocationId: "inv-1",
          },
        ],
      },
      threadEvents: {
        replay: async () => [],
        snapshot: async () => ({
          conversation: snapshot.conversations["conv-1"]!,
          latestSeq: 0,
          messages: [],
          collaboration: [],
          activeFlights: [],
        }),
        openWatch: async (request) => ({
          watchId: `${request.watcherId}-watch`,
          conversationId: request.conversationId,
          authorityNodeId: "node-1",
          acceptedAfterSeq: request.afterSeq ?? 0,
          latestSeq: 0,
          leaseExpiresAt: 999,
          mode: "snapshot_then_stream",
        }),
        renewWatch: async (request) => ({
          watchId: request.watchId,
          leaseExpiresAt: 999,
        }),
        closeWatch: async () => {},
      },
      isReconciledStaleFlightActivityItem: () => false,
      executeCommand: async () => ({ ok: true }),
    });

    const feed = await service.readAgentBrokerFeed?.({
      agentId: "agent-1",
      limit: 20,
    });

    expect(feed?.status).toMatchObject({
      agentId: "agent-1",
      displayName: "Agent One",
      found: true,
      lastError: "No online endpoint",
    });
    expect(feed?.status.pendingDeliveryIds).toEqual(["delivery-1"]);
    expect(feed?.counts.errors).toBeGreaterThanOrEqual(2);
    expect(feed?.items.map((item) => item.kind)).toEqual(
      expect.arrayContaining(["message", "invocation", "flight", "delivery", "delivery_attempt", "dispatch"]),
    );
    expect(feed?.items.find((item) => item.kind === "flight")).toMatchObject({
      severity: "error",
      summary: "composer did not submit",
    });
  });
});


test("health does not report an empty history while coverage is pending", async () => {
  const service = createReadOnlyBrokerCoreService(createRuntimeRegistrySnapshot(), undefined,
    { state: "restoring", mutationsAdmitted: false, historyReady: false });
  expect((await service.readHealth()).counts?.messages).toBeNull();
});

test("health reports durable store totals when RAM snapshot has zero historical messages", async () => {
  const snapshot = createRuntimeRegistrySnapshot();
  const baseDeps = {
    baseUrl: "http://broker.test",
    nodeId: "node-1",
    meshId: "mesh-1",
    localNode: {
      id: "node-1",
      meshId: "mesh-1",
      name: "node-1",
      advertiseScope: "local" as const,
      registeredAt: 1,
      lastSeenAt: 1,
    },
    runtime: {
      snapshot: () => snapshot,
      peek: () => snapshot,
    },
    projection: {
      listActivityItems: async () => [],
    },
    journal: {
      listCollaborationRecords: () => [],
      listCollaborationEvents: () => [],
      listDeliveries: () => [],
      listDeliveryAttempts: () => [],
      listScoutDispatches: () => [],
      readDurableCounts: () => ({
        conversations: 14,
        messages: 420,
        flights: 37,
        collaborationRecords: 19,
      }),
    },
    threadEvents: {
      replay: async () => [],
      snapshot: async (conversationId: string) => ({
        conversation: snapshot.conversations[conversationId]!,
        latestSeq: 0,
        messages: [],
        collaboration: [],
        activeFlights: [],
      }),
      openWatch: async (request: { watcherId: string; conversationId: string; afterSeq?: number }) => ({
        watchId: `${request.watcherId}-watch`,
        conversationId: request.conversationId,
        authorityNodeId: "node-1",
        acceptedAfterSeq: request.afterSeq ?? 0,
        latestSeq: 0,
        leaseExpiresAt: 999,
        mode: "snapshot_then_stream" as const,
      }),
      renewWatch: async (request: { watchId: string }) => ({
        watchId: request.watchId,
        leaseExpiresAt: 999,
      }),
      closeWatch: async () => {},
    },
    isReconciledStaleFlightActivityItem: () => false,
    executeCommand: async () => ({ ok: true }),
  };

  const service = createBrokerCoreService(baseDeps);
  const health = await service.readHealth();
  expect(health.counts).toMatchObject({
    conversations: 14,
    messages: 420,
    flights: 37,
    collaborationRecords: 19,
  });

  // Still suppresses message count while startup history coverage is pending.
  const restoringService = createBrokerCoreService({
    ...baseDeps,
    readStartupStatus: () => ({ state: "restoring", mutationsAdmitted: false, historyReady: false }),
  });
  expect((await restoringService.readHealth()).counts).toMatchObject({
    conversations: 14,
    messages: null,
    flights: 37,
    collaborationRecords: 19,
  });
});

test("collaboration history rejects partial or unstable cursors", async () => {
  const service = createReadOnlyBrokerCoreService(createRuntimeRegistrySnapshot());
  for (const query of [
    { afterCreatedAt: NaN, afterId: "q", orderByCreatedAt: true },
    { afterCreatedAt: 1, afterId: "q" },
    { afterId: "q", orderByCreatedAt: true },
    { afterCreatedAt: 1, afterId: " ", orderByCreatedAt: true },
  ]) await expect(service.readCollaborationRecords!(query)).rejects.toThrow("creation-order cursor");
  expect(await service.readCollaborationRecords!({ afterCreatedAt: 1, afterId: "q", orderByCreatedAt: true })).toEqual([]);

  for (const query of [
    { orderByCreatedAt: true, orderByUpdatedAt: true },
    { afterUpdatedAt: NaN, afterId: "q", orderByUpdatedAt: true },
    { afterUpdatedAt: Infinity, afterId: "q", orderByUpdatedAt: true },
    { afterUpdatedAt: 1.5, afterId: "q", orderByUpdatedAt: true },
    { afterUpdatedAt: 9007199254740992, afterId: "q", orderByUpdatedAt: true },
    { afterUpdatedAt: 1, afterId: "q" },
    { afterId: "q", orderByUpdatedAt: true },
    { afterUpdatedAt: 1, afterId: " ", orderByUpdatedAt: true },
    { afterCreatedAt: 1, afterUpdatedAt: 2, afterId: "q", orderByUpdatedAt: true },
    { updatedAfter: NaN },
    { updatedAfter: 1.5 },
    { updatedAfter: 9007199254740992 },
  ]) {
    await expect(service.readCollaborationRecords!(query)).rejects.toThrow();
  }
  expect(await service.readCollaborationRecords!({ afterUpdatedAt: 1, afterId: "q", orderByUpdatedAt: true })).toEqual([]);
  expect(await service.readCollaborationRecords!({ updatedAfter: 100 })).toEqual([]);
  expect(await service.readCollaborationRecords!({ updatedAfter: 100, orderByUpdatedAt: true })).toEqual([]);
});

test("collaboration event queries validate both before and after keyset cursors", async () => {
  const {
    maybeReadJsonFromActiveScoutBrokerService,
    registerActiveScoutBrokerService,
    unregisterActiveScoutBrokerService,
  } = await import("./broker-api.js");
  const service = createReadOnlyBrokerCoreService(createRuntimeRegistrySnapshot());
  for (const query of [
    { afterCreatedAt: NaN, afterId: "e1", orderByCreatedAt: true },
    { afterCreatedAt: Infinity, afterId: "e1", orderByCreatedAt: true },
    { afterCreatedAt: 9007199254740992, afterId: "e1", orderByCreatedAt: true },
    { afterCreatedAt: 1, afterId: "e1" },
    { afterId: "e1", orderByCreatedAt: true },
    { afterCreatedAt: 1, afterId: " ", orderByCreatedAt: true },
    { beforeCreatedAt: NaN, beforeId: "e1" },
    { beforeCreatedAt: -Infinity, beforeId: "e1" },
    { beforeCreatedAt: 9007199254740992, beforeId: "e1" },
    { beforeCreatedAt: 1 },
    { beforeId: "e1" },
    { beforeCreatedAt: 1, beforeId: " " },
    { beforeCreatedAt: 1, beforeId: "e1", orderByCreatedAt: true },
    { beforeCreatedAt: 2, beforeId: "e2", afterCreatedAt: 1, afterId: "e1", orderByCreatedAt: true },
  ]) {
    await expect(service.readCollaborationEvents!(query)).rejects.toThrow();
  }
  expect(await service.readCollaborationEvents!({ beforeCreatedAt: 10, beforeId: "e1" })).toEqual([]);
  expect(await service.readCollaborationEvents!({ beforeCreatedAt: 3.5, beforeId: "e1" })).toEqual([]);
  expect(await service.readCollaborationEvents!({ beforeCreatedAt: 1e-7, beforeId: "e1" })).toEqual([]);
  expect(await service.readCollaborationEvents!({ beforeCreatedAt: -1e-7, beforeId: "e1" })).toEqual([]);
  expect(await service.readCollaborationEvents!({ afterCreatedAt: 3.5, afterId: "e1", orderByCreatedAt: true })).toEqual([]);
  expect(await service.readCollaborationEvents!({ afterCreatedAt: -1e-7, afterId: "e1", orderByCreatedAt: true })).toEqual([]);

  // Active broker service URL shortcut (broker-api.ts) enforces identical strict parsing.
  const baseUrl = "http://127.0.0.1:43999";
  registerActiveScoutBrokerService({ ...service, baseUrl });
  try {
    for (const badQs of [
      "beforeCreatedAt=0x10&beforeId=e1",
      "beforeCreatedAt=1e2&beforeId=e1",
      "beforeCreatedAt=1e-2&beforeId=e1",
      "beforeCreatedAt=1e21&beforeId=e1",
      "beforeCreatedAt=1e%2B21&beforeId=e1",
      "beforeCreatedAt=1.00000000000000001&beforeId=e1",
      "beforeCreatedAt=9007199254740993&beforeId=e1",
      "orderByCreatedAt=bad",
      "orderByCreatedAt=1&beforeCreatedAt=10&beforeId=e1",
      "orderByCreatedAt=0&afterCreatedAt=10&afterId=e1",
    ]) {
      await expect(
        maybeReadJsonFromActiveScoutBrokerService(baseUrl, `/v1/collaboration/events?${badQs}`),
      ).rejects.toThrow();
    }
    for (const goodQs of [
      "orderByCreatedAt=1&afterCreatedAt=3.5&afterId=e1",
      "orderByCreatedAt=1&afterCreatedAt=1e-7&afterId=e1",
      "orderByCreatedAt=1&afterCreatedAt=-1e-7&afterId=e1",
      "orderByCreatedAt=1&afterCreatedAt=0.0000001&afterId=e1",
      "orderByCreatedAt=1&afterCreatedAt=-0.0000001&afterId=e1",
      "orderByCreatedAt=0&beforeCreatedAt=3.5&beforeId=e1",
      "orderByCreatedAt=0&beforeCreatedAt=1e-7&beforeId=e1",
      "orderByCreatedAt=0&beforeCreatedAt=-1e-7&beforeId=e1",
      "orderByCreatedAt=0&beforeCreatedAt=0.0000001&beforeId=e1",
      "orderByCreatedAt=0&beforeCreatedAt=-0.0000001&beforeId=e1",
    ]) {
      expect(
        await maybeReadJsonFromActiveScoutBrokerService(baseUrl, `/v1/collaboration/events?${goodQs}`),
      ).toEqual({ handled: true, value: [] });
    }
  } finally {
    unregisterActiveScoutBrokerService(baseUrl);
  }
});


test("core composition enforces the assistant claim before any client write", async () => {
  const service = createReadOnlyBrokerCoreService(createRuntimeRegistrySnapshot());
  const message = { actorId: "scoutbot", body: "answer" } as any;
  await expect(service.postConversationMessage!(message)).rejects.toThrow("assistant_claim_required");
  await expect(service.executeCommand({ kind: "conversation.post", message })).rejects.toThrow("assistant_claim_required");
  const claims = service.assistantClaims!;
  const lease = claims.acquire("scoutbot", "answerer");
  expect(await claims.withToken(lease.token, () => service.postConversationMessage!(message))).toEqual({ ok: true });
  expect(await service.postConversationMessage!({ ...message, actorId: "operator" })).toEqual({ ok: true });
});

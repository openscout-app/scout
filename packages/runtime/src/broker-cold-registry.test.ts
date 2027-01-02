import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  CHANNEL_INVITES_METADATA_KEY,
  type AgentDefinition,
  type AgentEndpoint,
  type CollaborationRecord,
  type ConversationDefinition,
} from "@openscout/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInMemoryControlRuntime } from "./broker.js";
import { BrokerResidency } from "./broker-residency.js";
import { BrokerDurableRecordStore } from "./broker-durable-record-store.js";
import { fixture, seed, node } from "./broker-registry-bench.js";
import { registryRetentionPlan } from "./broker-registry-retention.js";
import { actorLogPage, registrySeedPages, retiredActorPage } from "./spine/schema.js";
import { assertAction, assertPlan } from "./sql-gate.js";
import { resolveBrokerRouteTarget } from "./scout-dispatcher.js";
import { endpointsForAgent, endpointsForSession } from "./broker-endpoint-selection.js";
import { findDirectConversation } from "./broker-conversation-helpers.js";
import { buildMeshMessageBundle } from "./mesh-forwarding.js";
import { createBrokerCoreService, readLocalAgentRecords } from "./broker-core-service.js";
import { ColdRegistry, createRuntimeRegistrySnapshot, residentRows, type RuntimeRegistrySnapshot } from "./registry.js";
import { pinRegistry, resolveBrokerRecencyPolicy } from "./broker-cold-registry.js";
import { BrokerChannelInviteService } from "./broker-channel-invite-service.js";
import { BrokerManagedSessionHttpService } from "./broker-managed-session-http-service.js";
import { BrokerManagedSessionService } from "./broker-managed-session-service.js";
import { resolveCallerSession } from "./broker-posts-http.js";
import { BrokerRouteAliasService } from "./broker-route-alias-service.js";
import { BrokerRouteAliasStore } from "./broker-route-alias-store.js";
import { acceptSessionInput } from "./broker-session-input-delivery.js";
import { sessionSenderProfile } from "./broker-session-sender-profile.js";
import { idleStdioWorkers } from "./broker-stdio-session-reaper.js";
import { configureControlPlaneDatabase, migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import { runtimeSessionAddressForSessionId } from "./runtime-session-address.js";
import { deriveSessionWorkTitles, SessionNameService, SessionNameStore } from "./session-names.js";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";

test("registry plans, offline recovery, durable preimages and restart tombstones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "registry-"));
  const db = fixture(dir);
  try {
    const { store, kernel } = db;
    const sql = kernel.writer.db as unknown as Database;
    for (const query of [...Object.values(registrySeedPages), actorLogPage, retiredActorPage]) {
      assertPlan(sql, query, { params: [""] });
    }
    const runtime = createInMemoryControlRuntime(store.hydrateWorkingSnapshot());
    const writer = new BrokerDurableRecordStore({ runtime, durableStore: store });
    const agent = { id: "cold", displayName: "Offline", kind: "agent", definitionId: "cold", agentClass: "general",
      homeNodeId: node.id, authorityNodeId: node.id, wakePolicy: "on_demand", advertiseScope: "local",
      capabilities: [], metadata: { staleLocalRegistration: true }, createdAt: 123 };
    await writer.upsertAgent(agent);
    await writer.upsertEndpoint({ id: "ep", agentId: "cold", state: "offline", nodeId: node.id, harness: "codex",
      transport: "tmux", metadata: { nativeSessionId: "native", recover: "metadata" } });
    const second = createInMemoryControlRuntime(store.hydrateWorkingSnapshot());
    const records = new BrokerDurableRecordStore({ runtime: second, durableStore: store });
    expect(residentRows(second.peek().agents)).toHaveLength(0);
    expect(residentRows(second.peek().endpoints)).toHaveLength(0);
    expect(endpointsForSession(second.peek(), "native")).toEqual([store.getEndpoint("ep")!]);
    const seq = kernel.reader.head().seq;
    await records.upsertAgent({ ...agent, createdAt: undefined });
    expect(kernel.reader.head().seq).toBe(seq);
    await records.upsertAgent({ ...agent, displayName: "New", createdAt: 999 });
    expect(store.getActor("cold")?.createdAt).toBe(123);
    expect(store.getAgent("cold")?.displayName).toBe("New");
    await records.deleteAgent("cold");
    await records.deleteActor("cold");
    const third = createInMemoryControlRuntime(store.hydrateWorkingSnapshot());
    expect(third.isRetiredActor("cold")).toBeTrue();
    expect(third.isRetiredActor("unknown")).toBeFalse();
    expect(assertAction(sql, () => store.getRegistryCounts(), { statements: 1, rows: 1, bytes: 128 }))
      .toEqual({ actors: 0, agents: 0, endpoints: 0, conversations: 0 });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}, 60000);

test("10k identity shadow: cold routing, historical DM, mesh roster and FK vetoes match the full registry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "registry-shadow-"));
  const db = fixture(dir);
  try {
    const full = createRuntimeRegistrySnapshot();
    await seed(db, full);
    const { store, aux } = db;
    const runtime = createInMemoryControlRuntime(store.hydrateWorkingSnapshot());
    const residency = new BrokerResidency(runtime, store);
    const copy = runtime.snapshot();
    expect(copy.actors).toEqual(full.actors);
    expect(copy.agents).toEqual(full.agents);
    expect(copy.conversations).toEqual(full.conversations);
    const view = runtime.peek();
    residency.rotate(Date.now(), true);
    expect(store.getRegistryCounts()).toEqual({ actors: 10000, agents: 4000, conversations: 5000, endpoints: 0 });
    const health = async (snapshot: RuntimeRegistrySnapshot) => (await createBrokerCoreService({
      runtime: { peek: () => snapshot }, nodeId: node.id, meshId: node.meshId, journal: {},
      getRegistryCounts: snapshot === view ? () => store.getRegistryCounts() : undefined,
    } as Parameters<typeof createBrokerCoreService>[0]).readHealth()).counts;
    expect(await health(view)).toEqual(await health(full));
    expect(await health(view)).toMatchObject({ staleAgentRegistrations: 2729, configuredAgents: 1271 });
    expect(residentRows(view.actors)).toHaveLength(1271);
    expect(residentRows(view.agents)).toHaveLength(1271);
    expect(residentRows(view.conversations)).toHaveLength(0);
    const resolve = (s: RuntimeRegistrySnapshot) => resolveBrokerRouteTarget(s, { target: { kind: "existing_handle", handle: "shared" } }, { helpers: { isStale: () => false } });
    expect(resolve(view)).toEqual(resolve(full));
    expect(resolve(view).kind).toBe("ambiguous");
    expect(readLocalAgentRecords(view, node.id)).toEqual(readLocalAgentRecords(full, node.id));
    expect(findDirectConversation(view, "a9999", "a0")).toEqual(full.conversations.c0);
    const forward = (s: RuntimeRegistrySnapshot) => buildMeshMessageBundle(s, node, {
      id: "m", conversationId: "c0", actorId: "a0", originNodeId: node.id, class: "agent",
      visibility: "private", policy: "durable", body: "test", createdAt: 2,
    });
    expect(forward(view)).toEqual(forward(full));
    const plan = (s: RuntimeRegistrySnapshot) => registryRetentionPlan(s, {
      nodeId: node.id, durableReferencedAgentIds: ids => aux.referencedAgentIds(ids),
    });
    const actual = plan(view);
    expect(actual).toEqual(plan(full));
    expect(actual.agentIds).toHaveLength(1271);
    expect(actual.agentIds.every(id => Number(id.slice(1)) >= 2729)).toBeTrue();
    expect(residentRows(view.agents)).toHaveLength(1271);
    expect(store.getAgent("a2728")?.metadata?.staleLocalRegistration).toBeTrue();
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}, 240000);

/** Load every row into the index only, and log the size of each store read. */
function coldView(full: RuntimeRegistrySnapshot) {
  const reads: string[] = [];
  const load = <K extends "actors" | "agents" | "endpoints" | "conversations">(kind: K) => (ids: string[]) => {
    reads.push(`${kind}:${ids.length}`);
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

const testAgent = (id: string, metadata: Record<string, unknown> = {}): AgentDefinition => ({
  id, displayName: id, kind: "agent", definitionId: id, agentClass: "general", homeNodeId: node.id,
  authorityNodeId: node.id, wakePolicy: "on_demand", advertiseScope: "local", capabilities: [], metadata,
});
const testEndpoint = (id: string, agentId: string, input: Partial<AgentEndpoint> = {}): AgentEndpoint => ({
  id, agentId, nodeId: node.id, harness: "codex", transport: "tmux", state: "idle", ...input,
});

test("residency never pins a record that left the active field, or one only a top-level stamp dates", () => {
  const now = 1_800_000_000_000;
  const old = now - 48 * 60 * 60_000;
  const offField = {
    stale: { staleLocalRegistration: true }, retired: { retiredFromFleet: true },
    inactive: { inactiveAt: now }, archived: { archivedAt: now },
  };
  const full = createRuntimeRegistrySnapshot();
  const add = (id: string, metadata: Record<string, unknown>, agentMetadata = metadata, times = {}) => {
    full.agents[id] = { ...testAgent(id, { managedByScout: true, ...agentMetadata }), ...times };
    full.actors[id] = full.agents[id]!;
    full.endpoints["ep-" + id] = { ...testEndpoint("ep-" + id, id, { metadata: { managedByScout: true, ...metadata } }), ...times };
  };
  add("live", { lastSeenAt: now });
  add("aged", {}, {}, { updatedAt: old });
  for (const [id, metadata] of Object.entries(offField)) {
    add(id, { lastSeenAt: now, ...metadata });
    // An archived/off-field agent whose endpoint still looks live must not be re-pinned through that endpoint.
    add("agent-only-" + id, { lastSeenAt: now }, { lastSeenAt: now, ...metadata });
    // Work in flight keeps the agent resident, but not a registration it has left behind.
    add("busy-" + id, { lastSeenAt: now, ...metadata }, {});
    full.flights["f-" + id] = { id: "f-" + id, invocationId: "i-" + id, requesterId: "operator",
      targetAgentId: "busy-" + id, state: "running" };
  }
  const { snapshot } = coldView(full);

  pinRegistry(snapshot, [], { now, recency: resolveBrokerRecencyPolicy({ env: {} }) });

  expect(residentRows(snapshot.endpoints).map(row => row.id)).toEqual(["ep-live"]);
  expect(residentRows(snapshot.agents).map(row => row.id).sort())
    .toEqual(["busy-archived", "busy-inactive", "busy-retired", "busy-stale", "live"]);
});

describe("services over 600 cold sessions", () => {
  const NOW = 3_000_000;
  const full = createRuntimeRegistrySnapshot({ nodes: { [node.id]: node } });
  for (let i = 0; i < 600; i++) {
    const id = "s" + i;
    const session = i % 2 === 0;
    full.actors[id] = { id, kind: session ? "session" : "agent", displayName: id };
    if (!session) full.agents[id] = testAgent(id, { projectRoot: "/work/" + id, ...(i === 5 ? { source: "pairing-session" } : {}) });
    full.endpoints["ep" + i] = testEndpoint("ep" + i, id, {
      harness: i % 2 === 0 ? "claude" : "codex",
      sessionId: "scout-" + i,
      projectRoot: "/repo/" + id,
      ...(i < 3 ? { transport: "codex_app_server" } : {}),
      ...(i === 5 ? { transport: "pairing_bridge" } : {}),
      ...(i === 7 ? { transport: "pairing_bridge" } : {}),
      metadata: {
        nativeSessionId: "native-" + i, startedAt: 1_000, ...(session ? { cardless: true } : {}),
        ...(i === 5 ? { source: "pairing-session" } : {}),
        ...(i === 7 ? { source: "pairing-session", managedByScout: true } : {}),
      },
    });
    full.conversations["c" + i] = {
      id: "c" + i, kind: "channel", title: "Room " + i, visibility: "workspace", shareMode: "shared",
      authorityNodeId: node.id, participantIds: [],
      metadata: i === 300 ? { [CHANNEL_INVITES_METADATA_KEY]: [{ id: "inv", tokenHash: "abc", redemptions: [] }] } : {},
    } satisfies ConversationDefinition;
  }
  full.collaborationRecords.work = { id: "work", kind: "work_item", title: "Fix cold reads", state: "working", ownerId: "s9",
    createdById: "operator", createdAt: 1, updatedAt: 1, acceptanceState: "none" } as CollaborationRecord;

  const database = () => {
    const db = openControlPlaneSqliteDatabase(":memory:", { create: true }) as ControlPlaneSqliteTransactionalDatabase;
    configureControlPlaneDatabase(db);
    migrateControlPlaneDatabaseSchema(db);
    return db;
  };
  const unexpected = () => { throw new Error("unexpected call"); };
  let nextId = 0;
  const aliases = (view: RuntimeRegistrySnapshot) => new BrokerRouteAliasService({
    store: new BrokerRouteAliasStore(database()), ownerRealmId: "realm", nodeId: node.id, operatorActorId: "operator",
    runtimeSnapshot: () => view, createId: prefix => prefix + "-" + ++nextId, now: () => NOW,
  });
  const names = (view: RuntimeRegistrySnapshot) => new SessionNameService({
    store: new SessionNameStore(database()), nodeId: node.id, operatorActorId: "operator", registry: () => view, transcripts: () => [],
  });
  const caller = (actorId: string, sessionId: string, harness?: string) =>
    ({ actorId, currentDirectory: "/", metadata: { sessionId, harness } });
  const managed = (view: RuntimeRegistrySnapshot, written: unknown[]) => new BrokerManagedSessionService({
    nodeId: node.id, runtime: { peek: () => view, snapshot: unexpected }, createId: unexpected, isInactiveLocalAgent: () => false,
    upsertAgent: async record => { written.push(record); }, persistEndpoint: async record => { written.push(record); },
    findPairingSession: unexpected, getPairingSessionSnapshot: async () => null, ensurePairingSessionForCodexThread: unexpected,
    shutdownLocalSessionEndpoint: unexpected, now: () => NOW,
  });

  // `indexed` cases resolve a session id through the runtime's session index, which one earlier routing read builds.
  const cases: Array<[string, { run: (view: RuntimeRegistrySnapshot) => unknown; reads: string[]; indexed?: true }]> = [
    ["sender profile", { run: view => sessionSenderProfile(view, "s8", node.id), reads: ["actors:1", "endpoints:1"] }],
    ["a caller's own session", { run: view => resolveCallerSession(view, caller("s9", "native-9"), "post"), reads: ["endpoints:1"] }],
    ["a caller's unknown session", {
      run: view => resolveCallerSession(view, caller("s9", "native-new", "codex"), "post"), reads: ["endpoints:1", "endpoints:256", "endpoints:43"],
    }],
    ["stdio reaper", {
      run: async view => (await idleStdioWorkers({ snapshot: () => view, nodeId: node.id, now: NOW, oneOffTtlMs: 1, relayTtlMs: 1,
        owner: async record => ({ key: record.id, sleep: async () => true }) })).map(worker => [worker.key, worker.idleMs]),
      reads: ["endpoints:3"],
    }],
    ["managed session ensure", {
      run: view => new BrokerManagedSessionHttpService({
        nodeId: node.id, runtimeSnapshot: () => view, ensureLocalSessionEndpointOnline: async () => ({}), persistEndpoint: async () => {},
      } as unknown as ConstructorParameters<typeof BrokerManagedSessionHttpService>[0]).ensureLocalSession({ agentId: "s1" }),
      reads: ["endpoints:1"],
    }],
    ["pairing sync", {
      run: async view => {
        const written: unknown[] = [];
        const service = managed(view, written);
        await service.retireLegacyPairingSessionAgents();
        await service.reconcileManagedPairingEndpoints();
        expect(written).toHaveLength(3);
        return written;
      },
      reads: ["endpoints:1", "agents:1", "endpoints:1"],
    }],
    ["alias project inference", { run: view => aliases(view).list({ caller: { actorId: "operator", currentDirectory: "/repo/s9/src" } }), reads: [] }],
    ["work titles", { run: view => deriveSessionWorkTitles({ ...view, nodeId: node.id }), reads: ["endpoints:1"] }],
    ["session name target", { run: view => names(view).resolveTarget({ selector: "native-9" }), reads: ["endpoints:256", "endpoints:256", "endpoints:88"] }],
    ["session name target in one harness", {
      run: view => names(view).resolveTarget({ selector: "native-9", harness: "codex" }), reads: ["endpoints:256", "endpoints:44"],
    }],
    ["channel invite lookup", {
      run: view => new BrokerChannelInviteService({ runtime: { peek: () => view, snapshot: unexpected }, updateConversation: unexpected })
        .findChannelForTokenHash("abc")?.conversation.id,
      reads: ["conversations:256", "conversations:256"],
    }],
    ["session address", { run: view => runtimeSessionAddressForSessionId(view, "native-9"), reads: ["endpoints:1"], indexed: true }],
    ["session input", {
      run: view => acceptSessionInput({
        requestId: "req", intent: "consult", body: "continue", target: { kind: "session_id", sessionId: "native-8", harness: "claude" },
      }, { requesterId: "operator", requesterNodeId: node.id, createdAt: NOW }, {
        nodeId: node.id, runtimeSnapshot: () => view, upsertSessionInputActor: unexpected,
        submitSessionInput: async () => ({ ok: true, via: "claude-channel", location: "channel" }),
        ensureBrokerActorForDelivery: async () => {}, ensureBrokerDeliveryConversation: async () => ({ id: "dm" }),
        messageVisibilityForConversation: () => "private", postConversationMessage: async () => {},
      } as unknown as Parameters<typeof acceptSessionInput>[2]),
      // The remaining reads look up the one matched actor by id.
      reads: ["endpoints:1", "actors:1", "actors:1", "actors:1"], indexed: true,
    }],
  ];
  test.each(cases)("%s", async (_name, { run, reads: expected, indexed }) => {
    const { snapshot, reads } = coldView(full);
    const view = createInMemoryControlRuntime(snapshot).peek() as RuntimeRegistrySnapshot;
    if (indexed) endpointsForSession(view, "warm");
    reads.length = 0;
    const result = await run(view);
    expect(reads).toEqual(expected);
    expect(result).toEqual(await run(createInMemoryControlRuntime(full).peek() as RuntimeRegistrySnapshot));
    expect(result).toBeTruthy();
  });

  test.each([
    ["a named session", { target: { kind: "session_id" as const, sessionId: "native-9" } }, undefined],
    ["the caller's own session", {}, "session" as const],
  ])("repointing an alias to %s reads only its endpoint", (_name, request, self) => {
    const { snapshot, reads } = coldView(full);
    const view = createInMemoryControlRuntime(snapshot).peek() as RuntimeRegistrySnapshot;
    const service = aliases(view);
    const caller = { actorId: "s9", currentDirectory: "/repo/s9", metadata: { sessionId: "native-9" } };
    const binding = service.set({ alias: "atlas", self: "agent", caller });
    endpointsForSession(view, "warm");
    reads.length = 0;
    const moved = service.repoint(binding.id, { ...request, expectedRevision: binding.revision, caller: self ? caller : { ...caller, actorId: "operator" } }, self);
    expect(moved.target).toMatchObject({ kind: "session", endpointId: "ep9", agentId: "s9" });
    // One for the lookup and one for the stored target snapshot.
    expect(reads.filter(read => read.startsWith("endpoints:"))).toEqual(["endpoints:1", "endpoints:1"]);
  });

  test("unversioned cold snapshots batch session and agent endpoint lookups instead of 1-row proxy faults", () => {
    const { snapshot, reads } = coldView(full);
    expect(endpointsForSession(snapshot, "scout-9").map(ep => ep.id)).toEqual(["ep9"]);
    expect(reads).toEqual(["endpoints:256", "endpoints:256", "endpoints:88"]);
    reads.length = 0;
    expect(endpointsForAgent(snapshot, "s9").map(ep => ep.id)).toEqual(["ep9"]);
    expect(reads).toEqual(["endpoints:1"]);
  });
});

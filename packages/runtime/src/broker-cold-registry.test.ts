import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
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
import { endpointsForSession } from "./broker-endpoint-selection.js";
import { findDirectConversation } from "./broker-conversation-helpers.js";
import { buildMeshMessageBundle } from "./mesh-forwarding.js";
import { createBrokerCoreService, readLocalAgentRecords } from "./broker-core-service.js";
import { createRuntimeRegistrySnapshot, residentRows, type RuntimeRegistrySnapshot } from "./registry.js";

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

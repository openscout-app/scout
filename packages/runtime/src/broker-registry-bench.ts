import { directChannelNaturalKey } from "@openscout/protocol";
import { heapStats } from "bun:jsc";
import { join } from "node:path";
import { openSpineKernel } from "./spine/index.js";
import { SpineBrokerStore } from "./spine-broker-store.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";
import { createInMemoryControlRuntime } from "./broker.js";
import { BrokerResidency } from "./broker-residency.js";
import { readLocalAgentRecords } from "./broker-core-service.js";
import { searchBrokerAgents } from "./broker-agent-search.js";
import { findDirectConversation } from "./broker-conversation-helpers.js";
import { registryRetentionPlan } from "./broker-registry-retention.js";
import type { RuntimeRegistrySnapshot } from "./registry.js";
import type { BrokerJournalEntry } from "./broker-mutations.js";

export const node = { id: "node", name: "Node", registeredAt: 1, meshId: "mesh", advertiseScope: "local" as const };
export function fixture(dir: string) {
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: node.id });
  const aux = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"));
  const store = new SpineBrokerStore({ kernel, aux: null });
  return { kernel, aux, store, close() { aux.close(); kernel.close(); } };
}

export async function seed({ store, aux }: ReturnType<typeof fixture>, shadow?: RuntimeRegistrySnapshot) {
  // The reference is constructed from inputs, not by enumerating the new view.
  const capture = async (entries: BrokerJournalEntry[]) => {
    if (!shadow) return;
    for (const e of entries) {
      if (e.kind === "actor.upsert") shadow.actors[e.actor.id] = e.actor;
      if (e.kind === "agent.upsert") shadow.agents[e.agent.id] = e.agent;
      if (e.kind === "conversation.upsert") shadow.conversations[e.conversation.id] = e.conversation;
      if (e.kind === "node.upsert") shadow.nodes[e.node.id] = e.node;
    }
  };
  aux.upsertNode(node);
  await store.commitEntries({ kind: "node.upsert", node }, capture);
  for (let start = 0; start < 10000; start += 100) {
    const batch: BrokerJournalEntry[] = [];
    aux.runReplayTransaction(() => {
      for (let i = start; i < start + 100; i++) {
        const id = "a" + i;
        const actor = { id, displayName: "Session " + i, handle: i < 2 ? "shared" : id,
          kind: i < 4000 ? "agent" as const : "session" as const,
          createdAt: 1000 + i, metadata: { profile: id + "p".repeat(512) } };
        batch.push({ kind: "actor.upsert", actor });
        aux.upsertActor(actor);
        if (i >= 4000) continue;
        const agent = { ...actor, kind: "agent" as const, definitionId: id, homeNodeId: node.id,
          authorityNodeId: node.id, agentClass: "general" as const, capabilities: [], wakePolicy: "on_demand" as const,
          advertiseScope: "local" as const, metadata: { staleLocalRegistration: i < 2729,
            source: "relay-agent-registry", prompt: id + "x".repeat(2048) } };
        batch.push({ kind: "agent.upsert", agent });
        aux.upsertAgent(agent);
        if (i < 2729) aux.recordInvocation({ id: "inv" + i, requesterId: id, requesterNodeId: node.id,
          targetAgentId: id, action: "consult", task: "history", ensureAwake: false, stream: false,
          createdAt: 1000, origin: { source: "unknown" } });
      }
    });
    await store.commitEntries(batch, capture);
  }
  for (let start = 0; start < 5000; start += 100) {
    await store.commitEntries(Array.from({ length: 100 }, (_, n) => {
      const i = start + n;
      return { kind: "conversation.upsert" as const, conversation: { title: "Direct " + i, id: "c" + i, kind: "direct" as const,
        visibility: "private" as const, shareMode: "local" as const, authorityNodeId: node.id,
        participantIds: ["a9999", "a" + i], createdAt: i + 1, metadata: { naturalKey: directChannelNaturalKey(["a9999", "a" + i]), note: i + "c".repeat(512) } } };
    }), capture);
  }
}

// Run seed and measure in separate processes against the same disposable directory.
if (import.meta.main) {
  const dir = process.argv[3]!;
  const db = fixture(dir);
  try {
    if (process.argv[2] === "seed") await seed(db);
    else {
      const runtime = createInMemoryControlRuntime(db.store.hydrateWorkingSnapshot(), { localNodeId: node.id });
      const residency = new BrokerResidency(runtime, db.store);
      const report = async (phase: string) => {
        Bun.gc(true);
        await Bun.sleep(100);
        Bun.gc(true);
        console.log({ phase, rss: process.memoryUsage().rss, heap: heapStats().heapSize });
      };
      await report("hydration");
      const view = runtime.peek();
      console.log(readLocalAgentRecords(view, node.id).a3000?.id, searchBrokerAgents({ ...view, query: "shared" }).totalMatched,
        findDirectConversation(view, "a9999", "a4999")?.id,
        registryRetentionPlan(view, { nodeId: node.id, durableReferencedAgentIds: ids => db.aux.referencedAgentIds(ids) }).agentIds.length);
      await report("workload");
      residency.rotate(Date.now(), true);
      db.store.shrinkMemory();
      db.aux.shrinkMemory();
      await report("settled");
      console.log(residency.stats());
    }
  } finally { db.close(); }
}

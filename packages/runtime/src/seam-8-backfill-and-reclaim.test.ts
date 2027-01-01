import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ConversationDefinition, FlightRecord, MessageRecord } from "@openscout/protocol";
import { openSpineKernel, type SpineKernel } from "./spine/index.js";
import { SpineBrokerStore } from "./spine-broker-store.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";
import { compactControlPlaneSqlite, SUPERSEDED_AUX_CORE_TABLES } from "./state-storage-budget.js";

const tempDirs: string[] = [];
const kernels: SpineKernel[] = [];

afterEach(() => {
  for (const kernel of kernels.splice(0)) {
    try { kernel.close(); } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Seam 8: backfill legacy aux thread_events + reactions to Spine and reclaim superseded aux core tables", () => {
  test("backfills thread_events (materializing aux-only $refs) and reactions to Spine, clears superseded core tables, preserves active aux tables, and shrinks file size", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-seam8-reclaim-"));
    tempDirs.push(dir);
    const auxPath = join(dir, "control-plane.sqlite");
    const spinePath = join(dir, "spine.sqlite");

    const conv: ConversationDefinition = {
      id: "conv-s8",
      kind: "channel",
      title: "Seam 8 Channel",
      visibility: "workspace",
      shareMode: "shared",
      authorityNodeId: "node-1",
      participantIds: ["operator", "agent-1"],
    };
    const msgInBoth: MessageRecord = {
      id: "msg-in-both",
      conversationId: conv.id,
      actorId: "operator",
      originNodeId: "node-1",
      class: "agent",
      body: "Present in both Spine and aux",
      visibility: "workspace",
      policy: "durable",
      createdAt: 1_700_000_001_000,
    };
    const msgAuxOnly: MessageRecord = {
      id: "msg-aux-only",
      conversationId: conv.id,
      actorId: "agent-1",
      originNodeId: "node-1",
      class: "agent",
      body: "Aged out of Spine but still referenced by legacy aux thread_event",
      visibility: "workspace",
      policy: "durable",
      createdAt: 1_700_000_002_000,
    };
    const bigPadding = "x".repeat(4096);

    // Seed legacy aux DB with conversations, messages (including large padding to test disk shrink),
    // flights, thread_events (with $ref), reactions, PLUS active aux tables (collaboration_records, budget_usage_events).
    const aux = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    aux.upsertConversation(conv);
    aux.recordMessage(msgInBoth);
    aux.recordMessage(msgAuxOnly);
    for (let i = 0; i < 60; i += 1) {
      aux.recordMessage({
        ...msgAuxOnly,
        id: `msg-pad-${i}`,
        body: `${i}:${bigPadding}`,
        createdAt: 1_700_000_010_000 + i * 1000,
      });
    }
    const flight: FlightRecord = {
      id: "flt-aux-1",
      invocationId: "inv-aux-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      state: "completed",
      summary: "Legacy flight",
      startedAt: 1_700_000_003_000,
      completedAt: 1_700_000_004_000,
      metadata: {
        harness: "claude",
        model: "claude-haiku-4-5",
        usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250, costUsd: 0.001 },
      },
    };
    aux.recordFlight(flight);
    // Write a legacy reaction and an active question + budget event.
    aux.writerDb.query(
      "INSERT INTO message_reactions (message_id, actor_id, emoji, created_at) VALUES (?1, ?2, ?3, ?4)",
    ).run(msgInBoth.id, "operator", "🚀", 1_700_000_005_000);
    aux.recordCollaborationRecord({
      id: "q-keep-1",
      kind: "question",
      state: "open",
      acceptanceState: "none",
      title: "Keep me during compaction",
      createdById: "operator",
      askedById: "operator",
      conversationId: conv.id,
      createdAt: 1_700_000_006_000,
      updatedAt: 1_700_000_006_000,
    });
    // Also insert a legacy thread_event whose $ref points to msgAuxOnly (which is NOT in Spine).
    aux.writerDb.query(
      `INSERT OR REPLACE INTO thread_events (id, conversation_id, authority_node_id, seq, kind, actor_id, ts, payload_json, notification_json)
       VALUES (?1, ?2, 'node-1', 999, 'message.posted', 'agent-1', 1700000002000, ?3, NULL)`,
    ).run("te-aux-only-ref", conv.id, JSON.stringify({ $ref: "message", message: { id: msgAuxOnly.id } }));
    aux.close();

    // Seed Spine with conv + msgInBoth only (NOT msgAuxOnly).
    const kernel = openSpineKernel({ dbPath: spinePath, nodeId: "node-1", heartbeatMs: 0 });
    kernel.createShadowMirror().mirrorEntries([
      { kind: "conversation.upsert", conversation: conv },
      { kind: "message.record", message: msgInBoth },
    ]);
    kernel.close();

    // 1. Dry-run reports superseded rows and leaves everything untouched.
    const dry = await compactControlPlaneSqlite({
      dbPath: auxPath,
      dryRun: true,
      freeDiskBytes: 500 * 1024 * 1024,
    });
    expect(dry.supersededCoreConfirmed).toBe(true);
    expect(dry.supersededCoreRows).toBeGreaterThan(60);
    expect(dry.vacuumNeeded).toBe(true);
    expect(dry.vacuumed).toBe(false);
    expect(dry.deletedSupersededCoreRows).toBe(0);

    // 2. Live run backfills thread_events + reactions to Spine, clears superseded tables, and shrinks aux file.
    const live = await compactControlPlaneSqlite({
      dbPath: auxPath,
      dryRun: false,
      freeDiskBytes: 500 * 1024 * 1024,
    });
    expect(live.vacuumed).toBe(true);
    expect(live.backfilledReactions).toBe(1);
    expect(live.backfilledThreadEvents).toBeGreaterThanOrEqual(2);
    expect(live.deletedSupersededCoreRows).toBeGreaterThan(60);
    expect(live.afterBytes).toBeLessThan(live.beforeBytes);

    // 3. Immediate second run is an idempotent no-op.
    const second = await compactControlPlaneSqlite({
      dbPath: auxPath,
      dryRun: false,
      freeDiskBytes: 500 * 1024 * 1024,
    });
    expect(second.supersededCoreRows).toBe(0);
    expect(second.vacuumNeeded).toBe(false);
    expect(second.vacuumed).toBe(false);

    // Verify Spine received both the reaction AND the materialized aux-only thread_event!
    const verifyKernel = openSpineKernel({ dbPath: spinePath, nodeId: "node-1", heartbeatMs: 0 });
    kernels.push(verifyKernel);
    const verifyAux = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    try {
      const store = new SpineBrokerStore({ kernel: verifyKernel, aux: verifyAux });
      const reactions = store.listMessageReactions(conv.id);
      expect(reactions).toHaveLength(1);
      expect(reactions[0]!.messageId).toBe(msgInBoth.id);
      expect(reactions[0]!.emoji).toBe("🚀");

      const events = await store.listThreadEvents({ conversationId: conv.id, afterSeq: 0, limit: 200 });
      const agedRefEvent = events.find((e) => e.id === "te-aux-only-ref");
      expect(agedRefEvent).toBeDefined();
      expect((agedRefEvent?.payload as { message?: { body?: string } })?.message?.body).toBe(msgAuxOnly.body);

      // Verify ALL superseded aux tables are now empty.
      for (const table of SUPERSEDED_AUX_CORE_TABLES) {
        const cnt = verifyAux.readerDb.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;
        expect(cnt).toBe(0);
      }

      // Verify active aux tables (collaboration_records + budget_usage_events) survived 100% intact.
      expect(verifyAux.getCollaborationRecord("q-keep-1")?.title).toBe("Keep me during compaction");
      const budgetCount = verifyAux.readerDb.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM budget_usage_events WHERE flight_id = ?1",
      ).get(flight.id)!.n;
      expect(budgetCount).toBe(1);
    } finally {
      verifyAux.close();
    }
  });

  test("never touches core tables when spine.sqlite is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-seam8-nospine-"));
    tempDirs.push(dir);
    const auxPath = join(dir, "control-plane.sqlite");

    const aux = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    aux.upsertConversation({
      id: "conv-legacy",
      kind: "direct",
      title: "Legacy",
      visibility: "workspace",
      shareMode: "shared",
      authorityNodeId: "node-1",
      participantIds: ["operator", "agent-1"],
    });
    aux.close();

    const report = await compactControlPlaneSqlite({
      dbPath: auxPath,
      dryRun: false,
      freeDiskBytes: 500 * 1024 * 1024,
    });
    expect(report.supersededCoreConfirmed).toBe(false);
    expect(report.deletedSupersededCoreRows).toBe(0);

    const check = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    try {
      expect(check.readerDb.query<{ n: number }>("SELECT COUNT(*) AS n FROM conversations").get()!.n).toBe(1);
    } finally {
      check.close();
    }
  });
});

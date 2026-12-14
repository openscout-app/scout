import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { FileBackedBrokerJournal, type BrokerJournalEntry } from "../broker-journal.js";
import { encodeJournalEntries, encodeJournalGeneration } from "../broker-journal-framing.js";
import { openRuntimeSqliteDatabase } from "../sqlite-adapter.js";
import {
  applyEntriesToLegacyState,
  createEmptyLegacyReplayState,
  createSpineDaemonBridge,
  formatReplayScorecard,
  memberCompositeId,
  openSpineKernel,
  runSpineReplay,
  SPINE_INLINE_BODY_LIMIT_BYTES,
  SpineError,
  SpineShadowBatch,
  verifyShadowEquivalence,
} from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function buildFixtureEntries(): BrokerJournalEntry[] {
  const largeBody = "B".repeat(SPINE_INLINE_BODY_LIMIT_BYTES + 2048);
  return [
    {
      kind: "node.upsert",
      node: {
        id: "node_alpha",
        meshId: "mesh_1",
        name: "Alpha Host",
        advertiseScope: "local",
      },
    },
    {
      kind: "actor.upsert",
      actor: {
        id: "actor_op",
        kind: "person",
        displayName: "Operator",
        handle: "operator",
        createdAt: 1000,
      },
    },
    {
      kind: "agent.upsert",
      agent: {
        id: "agent_builder",
        kind: "agent",
        definitionId: "def_builder",
        displayName: "Builder",
        handle: "builder",
        agentClass: "builder",
        capabilities: ["chat", "invoke", "execute"],
        wakePolicy: "on_demand",
        homeNodeId: "node_alpha",
        authorityNodeId: "node_alpha",
        advertiseScope: "local",
        createdAt: 1100,
      },
    },
    {
      kind: "agent.upsert",
      agent: {
        id: "agent_temp",
        kind: "agent",
        definitionId: "def_temp",
        displayName: "Temp Agent",
        agentClass: "general",
        capabilities: ["chat"],
        wakePolicy: "manual",
        homeNodeId: "node_alpha",
        authorityNodeId: "node_alpha",
        advertiseScope: "local",
        createdAt: 1150,
      },
    },
    {
      kind: "agent.endpoint.upsert",
      endpoint: {
        id: "ep_builder_live",
        agentId: "agent_builder",
        nodeId: "node_alpha",
        harness: "native",
        transport: "local_socket",
        state: "active",
        metadata: { leaseUntil: 9_999_999_999_999 },
      },
    },
    {
      kind: "agent.endpoint.upsert",
      endpoint: {
        id: "ep_builder_expired",
        agentId: "agent_builder",
        nodeId: "node_alpha",
        harness: "native",
        transport: "local_socket",
        state: "offline",
        metadata: { leaseUntil: 100 },
      },
    },
    {
      kind: "agent.endpoint.upsert",
      endpoint: {
        id: "ep_temp_1",
        agentId: "agent_temp",
        nodeId: "node_alpha",
        harness: "native",
        transport: "local_socket",
        state: "offline",
      },
    },
    // Deleting agent_temp must cascade-delete ep_temp_1 and match legacy snapshot exactly.
    {
      kind: "agent.delete",
      agentId: "agent_temp",
    },
    {
      kind: "actor.delete",
      actorId: "agent_temp",
    },
    {
      kind: "conversation.upsert",
      conversation: {
        id: "conv_main",
        kind: "direct",
        title: "Operator <> Builder",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_alpha",
        participantIds: ["actor_op", "agent_builder"],
        createdAt: 1200,
      },
    },
    {
      kind: "message.record",
      message: {
        id: "msg_1",
        conversationId: "conv_main",
        actorId: "actor_op",
        originNodeId: "node_alpha",
        class: "agent",
        body: "Please run verification.",
        visibility: "private",
        policy: "durable",
        createdAt: 1300,
      },
    },
    {
      kind: "message.record",
      message: {
        id: "msg_large_blob",
        conversationId: "conv_main",
        actorId: "agent_builder",
        originNodeId: "node_alpha",
        class: "agent",
        body: largeBody,
        visibility: "private",
        policy: "durable",
        createdAt: 1400,
      },
    },
    {
      kind: "conversation.read_cursor.upsert",
      cursor: {
        conversationId: "conv_main",
        actorId: "actor_op",
        lastReadMessageId: "msg_large_blob",
        lastReadSeq: 2,
        lastReadAt: 1450,
        updatedAt: 1450,
      },
    },
    {
      kind: "invocation.record",
      invocation: {
        id: "inv_1",
        origin: { source: "verified" },
        requesterId: "actor_op",
        requesterNodeId: "node_alpha",
        targetAgentId: "agent_builder",
        action: "execute",
        task: "Run suite",
        conversationId: "conv_main",
        messageId: "msg_1",
        ensureAwake: true,
        stream: true,
        createdAt: 1310,
      },
    },
    {
      kind: "flight.record",
      flight: {
        id: "flt_1",
        invocationId: "inv_1",
        requesterId: "actor_op",
        targetAgentId: "agent_builder",
        state: "running",
        startedAt: 1320,
      },
    },
    {
      kind: "flight.record",
      flight: {
        id: "flt_1",
        invocationId: "inv_1",
        requesterId: "actor_op",
        targetAgentId: "agent_builder",
        state: "completed",
        summary: "All green",
        startedAt: 1320,
        completedAt: 1500,
      },
    },
    {
      kind: "deliveries.record",
      deliveries: [
        {
          id: "del_1",
          messageId: "msg_1",
          invocationId: "inv_1",
          targetId: "agent_builder",
          targetKind: "agent",
          transport: "local_socket",
          reason: "invocation",
          policy: "durable",
          status: "queued",
        },
      ],
    },
    {
      kind: "delivery.status.update",
      deliveryId: "del_1",
      status: "delivered",
      metadata: { leaseGeneration: 1 },
    },
  ];
}

describe("Spine Shadow Mirror & Real-History Replay CLI", () => {
  test("mirrors legacy journal batches into Spine with 100% record-level hash equivalence (0 divergences)", () => {
    const dir = makeTempDir("scout-spine-shadow-");
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });

    try {
      const mirror = kernel.createShadowMirror();
      const legacy = createEmptyLegacyReplayState();
      const entries = buildFixtureEntries();

      applyEntriesToLegacyState(legacy, entries);
      mirror.notifyCommitted(entries);

      const stats = mirror.getStats();
      expect(stats.errorCount).toBe(0);
      expect(stats.mirroredBatches).toBe(1);
      expect(stats.mirroredEntries).toBe(entries.length);

      const report = verifyShadowEquivalence(legacy, kernel.reader);
      expect(report.ok).toBe(true);
      expect(report.divergences).toEqual([]);
      expect(report.counts.nodes!.matched).toBe(1);
      expect(report.counts.actors!.matched).toBe(2);
      expect(report.counts.endpoints!.matched).toBe(2);
      expect(report.counts.conversations!.matched).toBe(1);
      expect(report.counts.members!.matched).toBe(2);
      expect(report.counts.messages!.matched).toBe(2);
      expect(report.counts.invocations!.matched).toBe(1);
      expect(report.counts.flights!.matched).toBe(1);
      expect(report.counts.deliveries!.matched).toBe(1);

      // Tamper one legacy record and confirm the verifier reports exact divergence.
      legacy.snapshot.nodes.node_alpha = { ...legacy.snapshot.nodes.node_alpha!, name: "Tampered Host" };
      const tamperedReport = verifyShadowEquivalence(legacy, kernel.reader);
      expect(tamperedReport.ok).toBe(false);
      expect(tamperedReport.divergences).toHaveLength(1);
      expect(tamperedReport.divergences[0]!.collection).toBe("nodes");
      expect(tamperedReport.divergences[0]!.kind).toBe("hash_mismatch");

      // Restore node and tamper ONLY Spine's reader-visible actor displayName (leaving _legacyActor untouched).
      legacy.snapshot.nodes.node_alpha = { ...legacy.snapshot.nodes.node_alpha!, name: "Alpha Host" };
      const actorRow = kernel.reader.get("actor", "actor_op").record!;
      kernel.writer.db.query("UPDATE actor SET display_name = 'Drift Name', data_json = ?1 WHERE id = 'actor_op'")
        .run(JSON.stringify({ ...actorRow, displayName: "Drift Name" }));
      const actorDrift = verifyShadowEquivalence(legacy, kernel.reader);
      expect(actorDrift.ok).toBe(false);
      expect(actorDrift.divergences.some((d) => d.collection === "actors" && d.id === "actor_op" && d.kind === "hash_mismatch")).toBe(true);
    } finally {
      kernel.close();
    }
  });

  test("keeps Spine member collection authoritative on conversation.upsert add/remove and preserves read cursors (single batch, multi-commit, and multi-frame overlay)", () => {
    const convId = "conv_member_sync";
    const step1AddBoth: BrokerJournalEntry = {
      kind: "conversation.upsert",
      conversation: {
        id: convId,
        kind: "direct",
        title: "Sync Room",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_alpha",
        participantIds: ["agent-1", "operator"],
        createdAt: 1000,
      },
    };
    const step2ReadCursor: BrokerJournalEntry = {
      kind: "conversation.read_cursor.upsert",
      cursor: {
        conversationId: convId,
        actorId: "operator",
        lastReadMessageId: "msg_7",
        lastReadSeq: 7,
        lastReadAt: 2500,
        updatedAt: 2500,
      },
    };
    const step2bUnchangedParticipants: BrokerJournalEntry = {
      kind: "conversation.upsert",
      conversation: {
        id: convId,
        kind: "direct",
        title: "Sync Room Renamed",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_alpha",
        participantIds: ["agent-1", "operator"],
        createdAt: 1000,
      },
    };
    const step3RemoveOperator: BrokerJournalEntry = {
      kind: "conversation.upsert",
      conversation: {
        id: convId,
        kind: "direct",
        title: "Sync Room Renamed",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_alpha",
        participantIds: ["agent-1"],
        createdAt: 1000,
      },
    };
    const step4ReaddOperator: BrokerJournalEntry = {
      kind: "conversation.upsert",
      conversation: {
        id: convId,
        kind: "direct",
        title: "Sync Room Renamed",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_alpha",
        participantIds: ["agent-1", "operator"],
        createdAt: 1000,
      },
    };

    // 1. Across separate commits (step-by-step assertions + cursor preservation + removal + re-add).
    const dirMulti = makeTempDir("scout-spine-member-multi-");
    const kernelMulti = openSpineKernel({ dbPath: join(dirMulti, "spine.sqlite"), nodeId: "node_alpha" });
    try {
      const mirror = kernelMulti.createShadowMirror();
      const legacy = createEmptyLegacyReplayState();

      // Step 1: conversation.upsert(["agent-1", "operator"]) -> both members materialized.
      applyEntriesToLegacyState(legacy, [step1AddBoth]);
      mirror.mirrorEntries([step1AddBoth]);
      const afterStep1 = kernelMulti.reader.list("member", { conversationId: convId }).items;
      expect(afterStep1.map((m) => m.actorId)).toEqual(["agent-1", "operator"]);
      expect(verifyShadowEquivalence(legacy, kernelMulti.reader).ok).toBe(true);

      // Step 2: conversation.read_cursor.upsert("operator") -> preserves both members + cursor fields.
      applyEntriesToLegacyState(legacy, [step2ReadCursor]);
      mirror.mirrorEntries([step2ReadCursor]);
      const afterStep2 = kernelMulti.reader.list("member", { conversationId: convId }).items;
      expect(afterStep2.map((m) => m.actorId)).toEqual(["agent-1", "operator"]);
      const opAfterStep2 = kernelMulti.reader.get("member", memberCompositeId(convId, "operator")).record!;
      expect(opAfterStep2.readSeq).toBe(7);
      expect(opAfterStep2.lastReadSeq).toBe(7);
      expect(opAfterStep2.lastReadAt).toBe(2500);
      expect(opAfterStep2.lastReadMessageId).toBe("msg_7");
      expect(opAfterStep2.updatedAt).toBe(2500);
      expect(verifyShadowEquivalence(legacy, kernelMulti.reader).ok).toBe(true);

      // Step 2b: re-upsert unchanged participantIds -> does NOT overwrite operator read cursor or emit extra member.put.
      const seqBeforeReupsert = kernelMulti.reader.head().seq;
      applyEntriesToLegacyState(legacy, [step2bUnchangedParticipants]);
      mirror.mirrorEntries([step2bUnchangedParticipants]);
      expect(kernelMulti.reader.head().seq).toBe(seqBeforeReupsert + 1);
      const opAfterReupsert = kernelMulti.reader.get("member", memberCompositeId(convId, "operator")).record!;
      expect(opAfterReupsert.readSeq).toBe(7);
      expect(opAfterReupsert.lastReadSeq).toBe(7);
      expect(opAfterReupsert.lastReadAt).toBe(2500);
      expect(opAfterReupsert.lastReadMessageId).toBe("msg_7");
      expect(opAfterReupsert.updatedAt).toBe(2500);
      expect(verifyShadowEquivalence(legacy, kernelMulti.reader).ok).toBe(true);

      // Step 3: conversation.upsert(["agent-1"]) -> deletes stale "operator" member row.
      applyEntriesToLegacyState(legacy, [step3RemoveOperator]);
      mirror.mirrorEntries([step3RemoveOperator]);
      const afterStep3 = kernelMulti.reader.list("member", { conversationId: convId }).items;
      expect(afterStep3.map((m) => m.actorId)).toEqual(["agent-1"]);
      expect(kernelMulti.reader.get("member", memberCompositeId(convId, "operator")).record).toBeNull();
      const reportStep3 = verifyShadowEquivalence(legacy, kernelMulti.reader);
      expect(reportStep3.ok).toBe(true);
      expect(reportStep3.divergences).toEqual([]);
      expect(reportStep3.counts.members!.matched).toBe(1);

      // Step 4: re-adding "operator" creates a fresh default member row (Spine purged old cursor on removal).
      applyEntriesToLegacyState(legacy, [step4ReaddOperator]);
      mirror.mirrorEntries([step4ReaddOperator]);
      const afterStep4 = kernelMulti.reader.list("member", { conversationId: convId }).items;
      expect(afterStep4.map((m) => m.actorId)).toEqual(["agent-1", "operator"]);
      const opAfterReadd = kernelMulti.reader.get("member", memberCompositeId(convId, "operator")).record!;
      expect(opAfterReadd.readSeq).toBe(0);
      expect(opAfterReadd.lastReadAt).toBe(0);
      expect(opAfterReadd.lastReadMessageId).toBeNull();
      // Legacy snapshot.readCursors stays unmodified (identical to FileBackedBrokerJournal.apply()).
      expect(legacy.snapshot.readCursors[`${convId}\u0000operator`]).toBeDefined();
      const reportStep4 = verifyShadowEquivalence(legacy, kernelMulti.reader, {
        purgedMemberCursors: legacy.purgedMemberCursors,
      });
      expect(reportStep4.ok).toBe(true);
      expect(reportStep4.counts.members!.matched).toBe(2);

      // Step 5: a fresh cursor written after re-add clears the purge and passes even without purgedMemberCursors.
      const step5FreshCursor: BrokerJournalEntry = {
        kind: "conversation.read_cursor.upsert",
        cursor: {
          conversationId: convId,
          actorId: "operator",
          lastReadMessageId: "msg_12",
          lastReadSeq: 12,
          lastReadAt: 4000,
          updatedAt: 4000,
        },
      };
      applyEntriesToLegacyState(legacy, [step5FreshCursor]);
      mirror.mirrorEntries([step5FreshCursor]);
      const reportStep5 = verifyShadowEquivalence(legacy, kernelMulti.reader);
      expect(reportStep5.ok).toBe(true);
      expect(reportStep5.counts.members!.matched).toBe(2);
    } finally {
      kernelMulti.close();
    }

    // 2. Within ONE single mirrorEntries() batch: must produce identical final member set.
    const dirSingle = makeTempDir("scout-spine-member-single-");
    const kernelSingle = openSpineKernel({ dbPath: join(dirSingle, "spine.sqlite"), nodeId: "node_alpha" });
    try {
      const mirror = kernelSingle.createShadowMirror();
      const legacy = createEmptyLegacyReplayState();
      const entries = [step1AddBoth, step2ReadCursor, step2bUnchangedParticipants, step3RemoveOperator];
      applyEntriesToLegacyState(legacy, entries);
      mirror.mirrorEntries(entries);

      const members = kernelSingle.reader.list("member", { conversationId: convId }).items;
      expect(members.map((m) => m.actorId)).toEqual(["agent-1"]);
      expect(kernelSingle.reader.get("member", memberCompositeId(convId, "operator")).record).toBeNull();
      const report = verifyShadowEquivalence(legacy, kernelSingle.reader);
      expect(report.ok).toBe(true);
      expect(report.divergences).toEqual([]);
      expect(report.counts.members!.matched).toBe(1);
    } finally {
      kernelSingle.close();
    }

    // 3. Multi-frame sealed SpineShadowBatch (beginBatch + appendFrame + commitBatch).
    const dirFrames = makeTempDir("scout-spine-member-frames-");
    const kernelFrames = openSpineKernel({ dbPath: join(dirFrames, "spine.sqlite"), nodeId: "node_alpha" });
    try {
      const mirror = kernelFrames.createShadowMirror();
      const legacy = createEmptyLegacyReplayState();
      const frames: BrokerJournalEntry[][] = [
        [step1AddBoth],
        [step2ReadCursor],
        [step2bUnchangedParticipants],
        [step3RemoveOperator],
      ];
      const batch = mirror.beginBatch({ idemPrefix: "frames", startEntryIndex: 0 });
      for (const frame of frames) {
        applyEntriesToLegacyState(legacy, frame);
        batch.appendFrame(frame);
      }
      mirror.commitBatch(batch);

      const members = kernelFrames.reader.list("member", { conversationId: convId }).items;
      expect(members.map((m) => m.actorId)).toEqual(["agent-1"]);
      expect(kernelFrames.reader.get("member", memberCompositeId(convId, "operator")).record).toBeNull();
      const report = verifyShadowEquivalence(legacy, kernelFrames.reader);
      expect(report.ok).toBe(true);
      expect(report.divergences).toEqual([]);
      expect(report.counts.members!.matched).toBe(1);
    } finally {
      kernelFrames.close();
    }
  });

  test("committed replay with deterministic idemPrefix/startEntryIndex is strictly idempotent and never emits bogus member.del", () => {
    const conv = (participantIds: string[]): BrokerJournalEntry => ({
      kind: "conversation.upsert",
      conversation: {
        id: "c",
        kind: "direct",
        title: "Retry Room",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_alpha",
        participantIds,
        createdAt: 1000,
      },
    });
    const cursorA: BrokerJournalEntry = {
      kind: "conversation.read_cursor.upsert",
      cursor: {
        conversationId: "c",
        actorId: "a",
        lastReadSeq: 7,
        lastReadAt: 22,
        lastReadMessageId: "m",
        updatedAt: 22,
      },
    };

    const dir = makeTempDir("scout-spine-committed-retry-");
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
    try {
      const mirror = kernel.createShadowMirror();
      const batch: BrokerJournalEntry[] = [conv(["b"]), conv(["a", "b"]), cursorA];

      // Run 1: commits conv("b") + member(b) + conv("a","b") + member(a) + cursor(a) = seq 5.
      mirror.mirrorEntries(batch, { idemPrefix: "p", startEntryIndex: 0 });
      expect(kernel.reader.head().seq).toBe(5);
      expect(kernel.reader.list("member", { conversationId: "c" }).items.map((m) => m.actorId)).toEqual(["a", "b"]);
      const aRun1 = kernel.reader.get("member", memberCompositeId("c", "a")).record!;
      expect([aRun1.readSeq, aRun1.lastReadAt, aRun1.lastReadMessageId]).toEqual([7, 22, "m"]);

      // Run 2 (committed replay): MUST stay at seq 5 with ["a", "b"] and a's cursor [7, 22, "m"] untouched!
      mirror.mirrorEntries(batch, { idemPrefix: "p", startEntryIndex: 0 });
      expect(kernel.reader.head().seq).toBe(5);
      expect(kernel.reader.list("member", { conversationId: "c" }).items.map((m) => m.actorId)).toEqual(["a", "b"]);
      const aRun2 = kernel.reader.get("member", memberCompositeId("c", "a")).record!;
      expect([aRun2.readSeq, aRun2.lastReadAt, aRun2.lastReadMessageId]).toEqual([7, 22, "m"]);

      // Partial-overlap replay: entries 0..2 already committed, entry 3 removes "b" and preserves "a" + cursor.
      mirror.mirrorEntries([...batch, conv(["a"])], { idemPrefix: "p", startEntryIndex: 0 });
      expect(kernel.reader.list("member", { conversationId: "c" }).items.map((m) => m.actorId)).toEqual(["a"]);
      const aRun3 = kernel.reader.get("member", memberCompositeId("c", "a")).record!;
      expect([aRun3.readSeq, aRun3.lastReadAt, aRun3.lastReadMessageId]).toEqual([7, 22, "m"]);
    } finally {
      kernel.close();
    }

    // Also verify committed replay of [conv(["a"]), cursor(a), conv([])] produces 0 idempotency conflicts and 0 seq advance.
    const dirRemoved = makeTempDir("scout-spine-committed-retry-removed-");
    const kernelRemoved = openSpineKernel({ dbPath: join(dirRemoved, "spine.sqlite"), nodeId: "node_alpha" });
    try {
      const mirror = kernelRemoved.createShadowMirror();
      const batch: BrokerJournalEntry[] = [conv(["a"]), cursorA, conv([])];
      mirror.mirrorEntries(batch, { idemPrefix: "q", startEntryIndex: 0 });
      const seqAfterRun1 = kernelRemoved.reader.head().seq;
      expect(kernelRemoved.reader.list("member", { conversationId: "c" }).items).toEqual([]);

      mirror.mirrorEntries(batch, { idemPrefix: "q", startEntryIndex: 0 });
      expect(kernelRemoved.reader.head().seq).toBe(seqAfterRun1);
      expect(kernelRemoved.reader.list("member", { conversationId: "c" }).items).toEqual([]);
    } finally {
      kernelRemoved.close();
    }
  });

  test("verifyShadowEquivalence matches unmodified FileBackedBrokerJournal.apply() state after participant removal", async () => {
    const dir = makeTempDir("scout-spine-real-journal-parity-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const convId = "conv_real_journal";
    const entries: BrokerJournalEntry[] = [
      {
        kind: "conversation.upsert",
        conversation: {
          id: convId,
          kind: "direct",
          title: "Real Journal Room",
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node_alpha",
          participantIds: ["agent-1", "operator"],
          createdAt: 1000,
        },
      },
      {
        kind: "conversation.read_cursor.upsert",
        cursor: {
          conversationId: convId,
          actorId: "operator",
          lastReadSeq: 4,
          lastReadAt: 1500,
          lastReadMessageId: "msg_4",
          updatedAt: 1500,
        },
      },
      {
        kind: "conversation.upsert",
        conversation: {
          id: convId,
          kind: "direct",
          title: "Real Journal Room",
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node_alpha",
          participantIds: ["agent-1"],
          createdAt: 1000,
        },
      },
    ];
    writeFileSync(journalPath, encodeJournalGeneration() + encodeJournalEntries(entries), "utf8");

    // Load through real FileBackedBrokerJournal (invokes real FileBackedBrokerJournal.prototype.apply).
    const journal = new FileBackedBrokerJournal(journalPath);
    await journal.load();
    const realSnapshot = journal.snapshot();

    // Real FileBackedBrokerJournal retains historical readCursors for removed participants.
    expect(realSnapshot.readCursors[`${convId}\u0000operator`]).toBeDefined();

    // Pure applyEntriesToLegacyState() produces the exact same snapshot as FileBackedBrokerJournal.apply().
    const legacy = createEmptyLegacyReplayState();
    applyEntriesToLegacyState(legacy, entries);
    expect(legacy.snapshot.readCursors).toEqual(realSnapshot.readCursors);
    expect(legacy.snapshot.conversations).toEqual(realSnapshot.conversations);

    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
    try {
      const mirror = kernel.createShadowMirror();
      mirror.mirrorEntries(entries, { idemPrefix: "real", startEntryIndex: 0 });

      expect(kernel.reader.list("member", { conversationId: convId }).items.map((m) => m.actorId)).toEqual(["agent-1"]);

      // verifyShadowEquivalence() against the raw FileBackedBrokerJournal snapshot passes with 0 divergences.
      const report = verifyShadowEquivalence({ snapshot: realSnapshot }, kernel.reader);
      expect(report.ok).toBe(true);
      expect(report.divergences).toEqual([]);
      expect(report.counts.members!.matched).toBe(1);
    } finally {
      kernel.close();
    }
  });

  test("handles committed prefix replays, zero-command predecessors, overlapping uncommitted frames, and late/non-member read cursors", async () => {
    const agentA: BrokerJournalEntry = {
      kind: "agent.upsert",
      agent: {
        id: "a",
        kind: "agent",
        definitionId: "def_a",
        displayName: "Agent A",
        agentClass: "general",
        capabilities: ["chat"],
        wakePolicy: "manual",
        homeNodeId: "node_alpha",
        authorityNodeId: "node_alpha",
        advertiseScope: "local",
      },
    };
    const deleteAgentA: BrokerJournalEntry = { kind: "agent.delete", agentId: "a" };
    const deleteActorA: BrokerJournalEntry = { kind: "actor.delete", actorId: "a" };
    const conv = (participantIds: string[]): BrokerJournalEntry => ({
      kind: "conversation.upsert",
      conversation: {
        id: "c",
        kind: "direct",
        title: "Room C",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_alpha",
        participantIds,
        createdAt: 1000,
      },
    });
    const cursorA = (seq = 7, at = 22, msg = "m"): BrokerJournalEntry => ({
      kind: "conversation.read_cursor.upsert",
      cursor: {
        conversationId: "c",
        actorId: "a",
        lastReadSeq: seq,
        lastReadAt: at,
        lastReadMessageId: msg,
        updatedAt: at,
      },
    });

    // 1. Committed replay & partial overlap across [A, C("a","b"), D, actor.delete]:
    //    seq stays 6, actor "a" remains deleted, zero phantom actor.put.
    {
      const dir = makeTempDir("scout-spine-r2-b1-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const entries: BrokerJournalEntry[] = [agentA, conv(["a", "b"]), deleteAgentA, deleteActorA];
        const legacy = createEmptyLegacyReplayState();
        applyEntriesToLegacyState(legacy, entries);

        mirror.mirrorEntries(entries, { idemPrefix: "b1", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(6);
        expect(kernel.reader.get("actor", "a").record).toBeNull();
        expect(verifyShadowEquivalence(legacy, kernel.reader).ok).toBe(true);

        // Full replay of committed batch -> no-op.
        mirror.mirrorEntries(entries, { idemPrefix: "b1", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(6);
        expect(kernel.reader.get("actor", "a").record).toBeNull();
        expect(verifyShadowEquivalence(legacy, kernel.reader).ok).toBe(true);
      } finally {
        kernel.close();
      }

      // Partial overlap: [0..2] committed first, then [0..3] replayed.
      const dirOverlap = makeTempDir("scout-spine-r2-b1-overlap-");
      const kernelOverlap = openSpineKernel({ dbPath: join(dirOverlap, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernelOverlap.createShadowMirror();
        const entries: BrokerJournalEntry[] = [agentA, conv(["a", "b"]), deleteAgentA, deleteActorA];
        const legacy = createEmptyLegacyReplayState();
        applyEntriesToLegacyState(legacy, entries);

        mirror.mirrorEntries(entries.slice(0, 3), { idemPrefix: "b1o", startEntryIndex: 0 });
        expect(kernelOverlap.reader.head().seq).toBe(5);
        mirror.mirrorEntries(entries, { idemPrefix: "b1o", startEntryIndex: 0 });
        expect(kernelOverlap.reader.head().seq).toBe(6);
        expect(kernelOverlap.reader.get("actor", "a").record).toBeNull();
        expect(verifyShadowEquivalence(legacy, kernelOverlap.reader).ok).toBe(true);
      } finally {
        kernelOverlap.close();
      }
    }

    // 2. Zero-command predecessor before committed entries: [D, A, C("a","b")] replayed twice ->
    //    seq stays 4, _legacyAgent.id === "a", equivalence === true.
    {
      const dir = makeTempDir("scout-spine-r2-b2-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const entries: BrokerJournalEntry[] = [deleteAgentA, agentA, conv(["a", "b"])];
        const legacy = createEmptyLegacyReplayState();
        applyEntriesToLegacyState(legacy, entries);

        mirror.mirrorEntries(entries, { idemPrefix: "b2", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(4);
        expect((kernel.reader.get("actor", "a").record?._legacyAgent as { id?: string } | undefined)?.id).toBe("a");
        expect(verifyShadowEquivalence(legacy, kernel.reader).ok).toBe(true);

        mirror.mirrorEntries(entries, { idemPrefix: "b2", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(4);
        expect((kernel.reader.get("actor", "a").record?._legacyAgent as { id?: string } | undefined)?.id).toBe("a");
        expect(verifyShadowEquivalence(legacy, kernel.reader).ok).toBe(true);
      } finally {
        kernel.close();
      }
    }

    // 3. Multi-frame sealed batch + overlapping retry commit ->
    //    seq === 6, members === ["a","b","d"], equivalence === true.
    {
      const dir = makeTempDir("scout-spine-r2-m1-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const frame1Entries: BrokerJournalEntry[] = [conv(["b"]), conv(["a", "b"])];
        const frame2Entries: BrokerJournalEntry[] = [conv(["b"]), conv(["a", "b"]), conv(["a", "b", "d"])];

        const firstBatch = mirror.beginBatch({ idemPrefix: "m1", startEntryIndex: 0 });
        firstBatch.appendFrame(frame1Entries);
        mirror.commitBatch(firstBatch);

        const secondBatch = mirror.beginBatch({ idemPrefix: "m1", startEntryIndex: 0 });
        secondBatch.appendFrame(frame2Entries);
        mirror.commitBatch(secondBatch);

        const legacy = createEmptyLegacyReplayState();
        applyEntriesToLegacyState(legacy, frame2Entries);

        expect(kernel.reader.head().seq).toBe(6);
        expect(kernel.reader.list("member", { conversationId: "c" }).items.map((m) => m.actorId)).toEqual(["a", "b", "d"]);
        expect(verifyShadowEquivalence(legacy, kernel.reader).ok).toBe(true);
      } finally {
        kernel.close();
      }
    }

    // 4. Late and non-member read cursors never fabricate or resurrect removed participants,
    //    while cursor-before-conversation and standalone cursors continue to work, verified against
    //    real FileBackedBrokerJournal.load() with strict deep equality on snapshot.
    for (const [label, entries, expectedMembers] of [
      ["non-member cursor", [agentA, conv(["b"]), cursorA()], ["b"]],
      ["late cursor after removal", [agentA, conv(["a", "b"]), cursorA(5, 10, "m1"), conv(["b"]), cursorA(7, 22, "m2")], ["b"]],
      ["cursor before conversation", [cursorA(7, 22, "m"), conv(["a", "b"])], ["a", "b"]],
      ["standalone cursor", [cursorA(7, 22, "m")], ["a"]],
    ] as const) {
      const dir = makeTempDir(`scout-spine-r2-m2-${label.replaceAll(" ", "-")}-`);
      const journalPath = join(dir, "broker-journal.jsonl");
      writeFileSync(journalPath, encodeJournalGeneration() + encodeJournalEntries(entries), "utf8");

      const journal = new FileBackedBrokerJournal(journalPath);
      await journal.load();
      const realSnapshot = journal.snapshot();

      const legacy = createEmptyLegacyReplayState();
      applyEntriesToLegacyState(legacy, entries);
      expect(isDeepStrictEqual(realSnapshot, legacy.snapshot)).toBe(true);

      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        mirror.mirrorEntries(entries, { idemPrefix: "m2", startEntryIndex: 0 });
        expect(kernel.reader.list("member", { conversationId: "c" }).items.map((m) => m.actorId)).toEqual([...expectedMembers]);
        const report = verifyShadowEquivalence({ snapshot: realSnapshot }, kernel.reader);
        expect(report.ok).toBe(true);
        expect(report.divergences).toEqual([]);
      } finally {
        kernel.close();
      }
    }
  });

  test("per-idemPrefix durable shadow watermark guards earlier zero-command slice retries and rolls back atomically on tx failure", () => {
    const agentA: BrokerJournalEntry = {
      kind: "agent.upsert",
      agent: {
        id: "a",
        kind: "agent",
        definitionId: "def_a",
        displayName: "Agent A",
        agentClass: "general",
        capabilities: ["chat"],
        wakePolicy: "manual",
        homeNodeId: "node_alpha",
        authorityNodeId: "node_alpha",
        advertiseScope: "local",
      },
    };
    const deleteAgentA: BrokerJournalEntry = { kind: "agent.delete", agentId: "a" };
    const conv = (participantIds: string[]): BrokerJournalEntry => ({
      kind: "conversation.upsert",
      conversation: {
        id: "c",
        kind: "direct",
        title: "Watermark Room",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_alpha",
        participantIds,
        createdAt: 1000,
      },
    });
    const cursorA: BrokerJournalEntry = {
      kind: "conversation.read_cursor.upsert",
      cursor: {
        conversationId: "c",
        actorId: "a",
        lastReadSeq: 7,
        lastReadAt: 22,
        lastReadMessageId: "m",
        updatedAt: 22,
      },
    };
    const statusUpdateD1: BrokerJournalEntry = {
      kind: "delivery.status.update",
      deliveryId: "d1",
      status: "delivered",
    };
    const deliveryRecordD1: BrokerJournalEntry = {
      kind: "deliveries.record",
      deliveries: [{
        id: "d1",
        targetId: "a",
        targetKind: "agent",
        transport: "local_socket",
        reason: "invocation",
        policy: "durable",
        status: "queued",
      }],
    };

    // 1a. Split-slice retry: [D] (start 0) -> [A, C("a","b")] (start 1) -> retry [D] alone (start 0).
    {
      const dir = makeTempDir("scout-spine-r3-wm-d-split-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const legacy = createEmptyLegacyReplayState();
        applyEntriesToLegacyState(legacy, [deleteAgentA, agentA, conv(["a", "b"])]);

        mirror.mirrorEntries([deleteAgentA], { idemPrefix: "p1", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.getShadowWatermark("p1")).toBe(1);

        mirror.mirrorEntries([agentA, conv(["a", "b"])], { idemPrefix: "p1", startEntryIndex: 1 });
        expect(kernel.reader.head().seq).toBe(4);
        expect(kernel.reader.getShadowWatermark("p1")).toBe(3);

        // Retry [D] alone at startEntryIndex 0 -> MUST NOT delete agent "a"!
        mirror.mirrorEntries([deleteAgentA], { idemPrefix: "p1", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(4);
        expect(kernel.reader.getShadowWatermark("p1")).toBe(3);
        expect((kernel.reader.get("actor", "a").record?._legacyAgent as { id?: string } | undefined)?.id).toBe("a");
        expect(verifyShadowEquivalence(legacy, kernel.reader).ok).toBe(true);
      } finally {
        kernel.close();
      }
    }

    // 1b. Single-call then prefix retry: [D, A, C("a","b")] (start 0) -> retry [D] alone (start 0).
    {
      const dir = makeTempDir("scout-spine-r3-wm-d-prefix-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const legacy = createEmptyLegacyReplayState();
        applyEntriesToLegacyState(legacy, [deleteAgentA, agentA, conv(["a", "b"])]);

        mirror.mirrorEntries([deleteAgentA, agentA, conv(["a", "b"])], { idemPrefix: "p1b", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(4);
        mirror.mirrorEntries([deleteAgentA], { idemPrefix: "p1b", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(4);
        expect((kernel.reader.get("actor", "a").record?._legacyAgent as { id?: string } | undefined)?.id).toBe("a");
        expect(verifyShadowEquivalence(legacy, kernel.reader).ok).toBe(true);
      } finally {
        kernel.close();
      }
    }

    // 2. Non-member cursor slice retry: [C("b"), R("a")] (start 0) -> [C("a","b")] (start 2) -> retry [C("b"), R("a")] (start 0).
    {
      const dir = makeTempDir("scout-spine-r3-wm-r-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const legacy = createEmptyLegacyReplayState();
        applyEntriesToLegacyState(legacy, [conv(["b"]), cursorA, conv(["a", "b"])]);

        mirror.mirrorEntries([conv(["b"]), cursorA], { idemPrefix: "p2", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(2);
        expect(kernel.reader.getShadowWatermark("p2")).toBe(2);

        mirror.mirrorEntries([conv(["a", "b"])], { idemPrefix: "p2", startEntryIndex: 2 });
        expect(kernel.reader.head().seq).toBe(4);
        expect(kernel.reader.getShadowWatermark("p2")).toBe(3);

        // Retry [C("b"), R("a")] alone -> MUST NOT apply stale R("a") onto newly added member "a"!
        mirror.mirrorEntries([conv(["b"]), cursorA], { idemPrefix: "p2", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(4);
        expect(kernel.reader.list("member", { conversationId: "c" }).items.map((m) => m.actorId)).toEqual(["a", "b"]);
        expect(kernel.reader.get("member", memberCompositeId("c", "a")).record?.readSeq).toBe(0);
        expect(verifyShadowEquivalence(legacy, kernel.reader, { purgedMemberCursors: legacy.purgedMemberCursors }).ok).toBe(true);
      } finally {
        kernel.close();
      }
    }

    // 3. Delivery status update slice retry: [S] (start 0) -> [T] (start 1) -> retry [S] alone (start 0).
    {
      const dir = makeTempDir("scout-spine-r3-wm-s-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const legacy = createEmptyLegacyReplayState();
        applyEntriesToLegacyState(legacy, [statusUpdateD1, deliveryRecordD1]);

        mirror.mirrorEntries([statusUpdateD1], { idemPrefix: "p3", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.getShadowWatermark("p3")).toBe(1);

        mirror.mirrorEntries([deliveryRecordD1], { idemPrefix: "p3", startEntryIndex: 1 });
        expect(kernel.reader.head().seq).toBe(1);
        expect(kernel.reader.get("delivery", "d1").record?.status).toBe("queued");

        // Retry [S] alone -> MUST NOT mutate newly created delivery "d1" to "delivered"!
        mirror.mirrorEntries([statusUpdateD1], { idemPrefix: "p3", startEntryIndex: 0 });
        expect(kernel.reader.head().seq).toBe(1);
        expect(kernel.reader.get("delivery", "d1").record?.status).toBe("queued");
        expect(verifyShadowEquivalence(legacy, kernel.reader).ok).toBe(true);
      } finally {
        kernel.close();
      }
    }

    // 4. Atomic rollback: if beforeCommitInTx throws, the watermark rolls back cleanly in the same tx.
    {
      const dir = makeTempDir("scout-spine-r3-wm-rollback-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        expect(() => {
          mirror.mirrorEntries([deleteAgentA], {
            idemPrefix: "p_rb",
            startEntryIndex: 0,
            beforeCommitInTx: () => {
              throw new Error("simulated abort");
            },
          });
        }).toThrow("simulated abort");

        expect(kernel.reader.getShadowWatermark("p_rb")).toBeNull();
        expect(kernel.reader.head().seq).toBe(0);

        // Retrying after rollback commits cleanly and advances watermark to 1.
        mirror.mirrorEntries([deleteAgentA], { idemPrefix: "p_rb", startEntryIndex: 0 });
        expect(kernel.reader.getShadowWatermark("p_rb")).toBe(1);
      } finally {
        kernel.close();
      }
    }

    // 5. Contiguous watermark enforcement: skipping index 1 throws 409 shadow_watermark_gap without
    //    advancing watermark, then contiguous indices 1 and 2 succeed cleanly.
    {
      const dir = makeTempDir("scout-spine-r4-wm-gap-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        mirror.mirrorEntries([deleteAgentA], { idemPrefix: "gap", startEntryIndex: 0 });
        expect(kernel.reader.getShadowWatermark("gap")).toBe(1);

        let gapErr: unknown;
        try {
          mirror.mirrorEntries([statusUpdateD1], { idemPrefix: "gap", startEntryIndex: 2 });
        } catch (err) {
          gapErr = err;
        }
        expect(gapErr).toBeInstanceOf(SpineError);
        expect((gapErr as SpineError).status).toBe(409);
        expect((gapErr as SpineError).code).toBe("shadow_watermark_gap");
        expect(kernel.reader.getShadowWatermark("gap")).toBe(1);

        // Filling index 1 then index 2 succeeds cleanly.
        mirror.mirrorEntries([agentA], { idemPrefix: "gap", startEntryIndex: 1 });
        expect(kernel.reader.head().seq).toBe(1);
        expect(kernel.reader.get("actor", "a").record).not.toBeNull();
        expect(kernel.reader.getShadowWatermark("gap")).toBe(2);

        mirror.mirrorEntries([statusUpdateD1], { idemPrefix: "gap", startEntryIndex: 2 });
        expect(kernel.reader.getShadowWatermark("gap")).toBe(3);

        // Same gap guardrail applies to beginBatch().
        let batchGapErr: unknown;
        try {
          mirror.beginBatch({ idemPrefix: "gap", startEntryIndex: 5 });
        } catch (err) {
          batchGapErr = err;
        }
        expect(batchGapErr).toBeInstanceOf(SpineError);
        expect((batchGapErr as SpineError).status).toBe(409);
        expect((batchGapErr as SpineError).code).toBe("shadow_watermark_gap");
      } finally {
        kernel.close();
      }
    }

    // 6. Sealed SpineShadowBatch persists watermark atomically and guards zero-command retries.
    {
      const dir = makeTempDir("scout-spine-r4-frame-wm-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const batch = mirror.beginBatch({ idemPrefix: "pf", startEntryIndex: 0 });
        const appended = batch.appendFrame([statusUpdateD1, deliveryRecordD1]);
        expect(appended).toEqual({ mirroredEntries: 1, ignoredEntries: 1, commandCount: 1, nextEntryIndex: 2 });

        const committed = mirror.commitBatch(batch);
        expect(committed.committed).toBe(true);
        expect(kernel.reader.getShadowWatermark("pf")).toBe(2);
        expect(kernel.reader.head().seq).toBe(1);
        expect(kernel.reader.get("delivery", "d1").record?.status).toBe("queued");

        // Retrying [S] via a new batch sees watermark 2 -> 0 commands, delivery stays queued.
        const retryBatch = mirror.beginBatch({ idemPrefix: "pf", startEntryIndex: 0 });
        const retryAppended = retryBatch.appendFrame([statusUpdateD1]);
        expect(retryAppended.commandCount).toBe(0);
        mirror.commitBatch(retryBatch);
        expect(kernel.reader.head().seq).toBe(1);
        expect(kernel.reader.get("delivery", "d1").record?.status).toBe("queued");
      } finally {
        kernel.close();
      }
    }

    // 7. Canonical idemPrefix contract: "p" and "q" stay isolated, and non-canonical "p " / "" are rejected with 400 invalid_command.
    {
      const dir = makeTempDir("scout-spine-r4-canonical-prefix-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        mirror.mirrorEntries([deleteAgentA], { idemPrefix: "p", startEntryIndex: 0 });
        expect(kernel.reader.getShadowWatermark("p")).toBe(1);
        expect(kernel.reader.getShadowWatermark("q")).toBeNull();

        for (const badPrefix of ["p ", " p", "", "   "]) {
          let mirrorErr: unknown;
          try {
            mirror.mirrorEntries([deleteAgentA], { idemPrefix: badPrefix, startEntryIndex: 0 });
          } catch (err) {
            mirrorErr = err;
          }
          expect(mirrorErr).toBeInstanceOf(SpineError);
          expect((mirrorErr as SpineError).code).toBe("invalid_command");

          let readerErr: unknown;
          try {
            kernel.reader.getShadowWatermark(badPrefix);
          } catch (err) {
            readerErr = err;
          }
          expect(readerErr).toBeInstanceOf(SpineError);
          expect((readerErr as SpineError).code).toBe("invalid_command");

          let batchErr: unknown;
          try {
            mirror.beginBatch({ idemPrefix: badPrefix, startEntryIndex: 0 });
          } catch (err) {
            batchErr = err;
          }
          expect(batchErr).toBeInstanceOf(SpineError);
          expect((batchErr as SpineError).code).toBe("invalid_command");
        }
      } finally {
        kernel.close();
      }
    }

    // 8. JSON-tuple deterministic receipt keys never collide across prefixes/ids containing colons,
    //    and ["live", ...] vs ["det", ...] namespaces remain strictly disjoint.
    {
      const dir = makeTempDir("scout-spine-r5-tuple-keys-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const makeAgent = (id: string): BrokerJournalEntry => ({
          kind: "agent.upsert",
          agent: {
            id,
            kind: "agent",
            definitionId: `def_${id}`,
            displayName: `Agent ${id}`,
            agentClass: "general",
            capabilities: ["chat"],
            wakePolicy: "manual",
            homeNodeId: "node_alpha",
            authorityNodeId: "node_alpha",
            advertiseScope: "local",
          },
        });

        mirror.mirrorEntries([makeAgent("x:0:0:agent.upsert:a")], { idemPrefix: "p", startEntryIndex: 0 });
        mirror.mirrorEntries([makeAgent("a")], { idemPrefix: "p:0:0:agent.upsert:x", startEntryIndex: 0 });

        expect(kernel.reader.head().seq).toBe(2);
        expect(kernel.reader.get("actor", "x:0:0:agent.upsert:a").record).not.toBeNull();
        expect(kernel.reader.get("actor", "a").record).not.toBeNull();
        expect(kernel.reader.getShadowWatermark("p")).toBe(1);
        expect(kernel.reader.getShadowWatermark("p:0:0:agent.upsert:x")).toBe(1);
      } finally {
        kernel.close();
      }

      const dirLiveDet = makeTempDir("scout-spine-r6-live-det-");
      const kernelLiveDet = openSpineKernel({ dbPath: join(dirLiveDet, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernelLiveDet.createShadowMirror();
        const agentB: BrokerJournalEntry = {
          kind: "agent.upsert",
          agent: {
            id: "x:0:0:agent.upsert:a",
            kind: "agent",
            definitionId: "def_b",
            displayName: "Agent B",
            agentClass: "general",
            capabilities: ["chat"],
            wakePolicy: "manual",
            homeNodeId: "node_alpha",
            authorityNodeId: "node_alpha",
            advertiseScope: "local",
          },
        };
        const liveMirrored = mirror.mirrorEntries([agentB], { idemPrefix: "p" });
        expect(liveMirrored).toBe(1);

        const detMirrored = mirror.mirrorEntries([agentA], {
          idemPrefix: "p:1:agent.upsert:x",
          startEntryIndex: 0,
        });
        expect(detMirrored).toBe(1);
        expect(kernelLiveDet.reader.head().seq).toBe(2);
        expect(kernelLiveDet.reader.get("actor", "x:0:0:agent.upsert:a").record).not.toBeNull();
        expect(kernelLiveDet.reader.get("actor", "a").record).not.toBeNull();
      } finally {
        kernelLiveDet.close();
      }
    }

    // 9. Sealed SpineShadowBatch capability invariants (unforgeable, non-transferable, single-commit,
    //    ordered subcommands, atomic zero-command watermark, and direct writer unsealed rejection).
    {
      const dir = makeTempDir("scout-spine-r8-sealed-batch-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const otherMirror = kernel.createShadowMirror();

        // (a) Direct writer.commitBatch with shadowWatermark (without internal seal) -> 400 invalid_command.
        let unsealedWriterErr: unknown;
        try {
          kernel.writer.commitBatch([], {
            shadowWatermark: { idemPrefix: "unsealed", startEntryIndex: 0, committedEndExclusive: 1 },
          });
        } catch (err) {
          unsealedWriterErr = err;
        }
        expect(unsealedWriterErr).toBeInstanceOf(SpineError);
        expect((unsealedWriterErr as SpineError).status).toBe(400);
        expect((unsealedWriterErr as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.getShadowWatermark("unsealed")).toBeNull();

        // (b) Direct writer.commitBatch with unsealed deterministic ["det", ...] command -> 400 invalid_command.
        let unsealedDetCmdErr: unknown;
        try {
          kernel.writer.commitBatch([{
            op: "actor.put",
            idem: JSON.stringify(["det", "unsealed", 0, 0, "actor.upsert", "a"]),
            record: { id: "a", kind: "agent", displayName: "A" },
          }]);
        } catch (err) {
          unsealedDetCmdErr = err;
        }
        expect(unsealedDetCmdErr).toBeInstanceOf(SpineError);
        expect((unsealedDetCmdErr as SpineError).status).toBe(400);
        expect((unsealedDetCmdErr as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.head().seq).toBe(0);

        // (c) Direct SpineShadowBatch construction & forged handles -> 400 invalid_command.
        expect(() => new SpineShadowBatch(Symbol("fake"))).toThrow(SpineError);
        expect(() => mirror.commitBatch({} as unknown as SpineShadowBatch)).toThrow(SpineError);

        // (d) Cross-mirror commit rejection: batch from mirror cannot be committed by otherMirror.
        const batch = mirror.beginBatch({ idemPrefix: "sealed", startEntryIndex: 0 });
        batch.appendFrame([conv(["a"]), conv([])]);
        let crossMirrorErr: unknown;
        try {
          otherMirror.commitBatch(batch);
        } catch (err) {
          crossMirrorErr = err;
        }
        expect(crossMirrorErr).toBeInstanceOf(SpineError);
        expect((crossMirrorErr as SpineError).status).toBe(400);
        expect((crossMirrorErr as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.getShadowWatermark("sealed")).toBeNull();

        // (e) Committing sealed batch preserves exact ordered subcommands (conv.put, member.put, conv.put, member.del).
        const committed = mirror.commitBatch(batch);
        expect(committed.committed).toBe(true);
        expect(committed.commandCount).toBe(4);
        expect(kernel.reader.head().seq).toBe(4);
        expect(kernel.reader.getShadowWatermark("sealed")).toBe(2);
        expect(kernel.reader.list("member", { conversationId: "c" }).items).toEqual([]);
        expect(kernel.reader.get("conversation", "c").record?.participantIds).toEqual([]);

        // (f) Re-committing or appending to an already-committed batch fails closed with 400 invalid_command.
        expect(() => mirror.commitBatch(batch)).toThrow(SpineError);
        expect(() => batch.appendFrame([agentA])).toThrow(SpineError);

        // (g) Zero-command sealed batch persists watermark 1 so subsequent delivery stays queued on retry.
        const zeroBatch = mirror.beginBatch({ idemPrefix: "sealed_zero", startEntryIndex: 0 });
        expect(zeroBatch.appendFrame([statusUpdateD1]).commandCount).toBe(0);
        mirror.commitBatch(zeroBatch);
        expect(kernel.reader.getShadowWatermark("sealed_zero")).toBe(1);

        mirror.mirrorEntries([deliveryRecordD1], { idemPrefix: "sealed_zero", startEntryIndex: 1 });
        expect(kernel.reader.get("delivery", "d1").record?.status).toBe("queued");

        const retryZero = mirror.beginBatch({ idemPrefix: "sealed_zero", startEntryIndex: 0 });
        expect(retryZero.appendFrame([statusUpdateD1]).commandCount).toBe(0);
        mirror.commitBatch(retryZero);
        expect(kernel.reader.get("delivery", "d1").record?.status).toBe("queued");

        // (h) Validation failure inside appendFrame() leaves sealed batch state completely untouched.
        const atomicBatch = mirror.beginBatch({ idemPrefix: "atomic_frame", startEntryIndex: 0 });
        atomicBatch.appendFrame([agentA]);
        expect(atomicBatch.summary().entryCount).toBe(1);
        expect(() => atomicBatch.appendFrame([{ kind: "actor.upsert", actor: { id: "" } } as unknown as BrokerJournalEntry])).toThrow();
        expect(atomicBatch.summary().entryCount).toBe(1);
        expect(atomicBatch.summary().commandCount).toBe(1);
        mirror.commitBatch(atomicBatch);
        expect(kernel.reader.getShadowWatermark("atomic_frame")).toBe(1);

        // (i) seedLegacyWatermark seeds only when absent and never overwrites an existing watermark.
        mirror.seedLegacyWatermark("legacy_seed", 42);
        expect(kernel.reader.getShadowWatermark("legacy_seed")).toBe(42);
        mirror.seedLegacyWatermark("legacy_seed", 99);
        expect(kernel.reader.getShadowWatermark("legacy_seed")).toBe(42);

        // (j) F1: whitespace-padded unsealed deterministic idem (" [\"det\", ...]") is trimmed before
        //     classification and rejected with 400 invalid_command (no receipt or seq created).
        const paddedDetIdem = ` ${JSON.stringify(["det", "padded_unsealed", 0, 0, "conversation.upsert", "c_pad"])}`;
        let paddedErr: unknown;
        try {
          kernel.writer.commitBatch([{
            op: "conversation.put",
            idem: paddedDetIdem,
            record: {
              id: "c_pad",
              kind: "direct",
              title: "Padded",
              visibility: "private",
              shareMode: "local",
              authorityNodeId: "node_alpha",
              participantIds: ["a"],
            },
          }]);
        } catch (err) {
          paddedErr = err;
        }
        expect(paddedErr).toBeInstanceOf(SpineError);
        expect((paddedErr as SpineError).status).toBe(400);
        expect((paddedErr as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.getShadowWatermark("padded_unsealed")).toBeNull();
        expect(kernel.reader.hasReceipt("conversation.put", paddedDetIdem.trim())).toBe(false);
        expect(kernel.reader.get("conversation", "c_pad").record).toBeNull();

        // (k) F2: mutating caller-owned arrays after appendFrame() cannot mutate staged batch commands.
        const mutIds = ["a"];
        const snapBatch = mirror.beginBatch({ idemPrefix: "snapshot_isolation", startEntryIndex: 0 });
        snapBatch.appendFrame([{
          kind: "conversation.upsert",
          conversation: {
            id: "c_snap",
            kind: "direct",
            title: "Snap Room",
            visibility: "private",
            shareMode: "local",
            authorityNodeId: "node_alpha",
            participantIds: mutIds,
            createdAt: 1000,
          },
        }]);
        mutIds.push("b");
        mirror.commitBatch(snapBatch);
        expect(kernel.reader.get("conversation", "c_snap").record?.participantIds).toEqual(["a"]);
        expect(kernel.reader.list("member", { conversationId: "c_snap" }).items.map((m) => m.actorId)).toEqual(["a"]);

        // (l) F3: reentrant appendFrame() inside beforeCommitInTx() fails with 400 invalid_command,
        //     rolls back cleanly, and restores lifecycle="open" so retry commit succeeds cleanly.
        const reentrantBatch = mirror.beginBatch({ idemPrefix: "reentrant", startEntryIndex: 0 });
        reentrantBatch.appendFrame([{
          kind: "conversation.upsert",
          conversation: {
            id: "c_reent",
            kind: "direct",
            title: "Reentrant Room",
            visibility: "private",
            shareMode: "local",
            authorityNodeId: "node_alpha",
            participantIds: ["a"],
            createdAt: 1000,
          },
        }]);
        const seqBeforeReentrant = kernel.reader.head().seq;
        let reentrantErr: unknown;
        try {
          mirror.commitBatch(reentrantBatch, {
            beforeCommitInTx: () => {
              reentrantBatch.appendFrame([conv([])]);
            },
          });
        } catch (err) {
          reentrantErr = err;
        }
        expect(reentrantErr).toBeInstanceOf(SpineError);
        expect((reentrantErr as SpineError).status).toBe(400);
        expect((reentrantErr as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.head().seq).toBe(seqBeforeReentrant);
        expect(kernel.reader.getShadowWatermark("reentrant")).toBeNull();
        expect(kernel.reader.get("conversation", "c_reent").record).toBeNull();

        // Retrying commitBatch afterward succeeds cleanly because rollback restored lifecycle="open".
        const retriedSummary = mirror.commitBatch(reentrantBatch);
        expect(retriedSummary.committed).toBe(true);
        expect(retriedSummary.entryCount).toBe(1);
        expect(kernel.reader.getShadowWatermark("reentrant")).toBe(1);
        expect(kernel.reader.list("member", { conversationId: "c_reent" }).items.map((m) => m.actorId)).toEqual(["a"]);

        // (m) Round 10 OCC check: intervening write between beginBatch/appendFrame and commitBatch
        //     throws 409 stale_batch and rolls back cleanly; re-staging from new head succeeds cleanly.
        const dirOcc = makeTempDir("scout-spine-r10-stale-batch-");
        const kernelOcc = openSpineKernel({ dbPath: join(dirOcc, "spine.sqlite"), nodeId: "node_alpha" });
        try {
          const occMirror = kernelOcc.createShadowMirror();
          const staleBatch = occMirror.beginBatch({ idemPrefix: "occ", startEntryIndex: 0 });
          staleBatch.appendFrame([conv(["a"])]);

          // Intervening live write advances head.seq from 0 -> 2 (conversation.put + member.put("b")).
          occMirror.mirrorEntries([conv(["b"])]);
          expect(kernelOcc.reader.head().seq).toBe(2);

          let staleErr: unknown;
          try {
            occMirror.commitBatch(staleBatch);
          } catch (err) {
            staleErr = err;
          }
          expect(staleErr).toBeInstanceOf(SpineError);
          expect((staleErr as SpineError).status).toBe(409);
          expect((staleErr as SpineError).code).toBe("stale_batch");
          expect(kernelOcc.reader.head().seq).toBe(2);
          expect(kernelOcc.reader.getShadowWatermark("occ")).toBeNull();
          expect(kernelOcc.reader.get("conversation", "c").record?.participantIds).toEqual(["b"]);
          expect(kernelOcc.reader.list("member", { conversationId: "c" }).items.map((m) => m.actorId)).toEqual(["b"]);

          // Re-staging a fresh batch from the new head computes the accurate diff (adds "a", deletes "b").
          const freshBatch = occMirror.beginBatch({ idemPrefix: "occ", startEntryIndex: 0 });
          freshBatch.appendFrame([conv(["a"])]);
          occMirror.commitBatch(freshBatch);
          expect(kernelOcc.reader.getShadowWatermark("occ")).toBe(1);
          expect(kernelOcc.reader.get("conversation", "c").record?.participantIds).toEqual(["a"]);
          expect(kernelOcc.reader.list("member", { conversationId: "c" }).items.map((m) => m.actorId)).toEqual(["a"]);
        } finally {
          kernelOcc.close();
        }

        // (n) Round 11 OCC check: intervening zero-command batch advancing watermark (0 -> 1)
        //     without advancing head.seq (stays 0) still rejects stale staged batch with 409 stale_batch.
        const dirWmOcc = makeTempDir("scout-spine-r11-stale-wm-");
        const kernelWmOcc = openSpineKernel({ dbPath: join(dirWmOcc, "spine.sqlite"), nodeId: "node_alpha" });
        try {
          const wmMirror = kernelWmOcc.createShadowMirror();
          const b = wmMirror.beginBatch({ idemPrefix: "wm_occ", startEntryIndex: 0 });
          b.appendFrame([conv(["a"])]);

          const w = wmMirror.beginBatch({ idemPrefix: "wm_occ", startEntryIndex: 0 });
          w.appendFrame([deleteAgentA]);
          wmMirror.commitBatch(w);
          expect(kernelWmOcc.reader.head().seq).toBe(0);
          expect(kernelWmOcc.reader.getShadowWatermark("wm_occ")).toBe(1);

          let staleWmErr: unknown;
          try {
            wmMirror.commitBatch(b);
          } catch (err) {
            staleWmErr = err;
          }
          expect(staleWmErr).toBeInstanceOf(SpineError);
          expect((staleWmErr as SpineError).status).toBe(409);
          expect((staleWmErr as SpineError).code).toBe("stale_batch");
          expect(kernelWmOcc.reader.head().seq).toBe(0);
          expect(kernelWmOcc.reader.getShadowWatermark("wm_occ")).toBe(1);
          expect(kernelWmOcc.reader.get("conversation", "c").record).toBeNull();
          expect(kernelWmOcc.reader.list("member", { conversationId: "c" }).items).toEqual([]);
        } finally {
          kernelWmOcc.close();
        }

        // (o) Round 12 OCC check: empty side-effecting batch (0 entries, 0 commands,
        //     carrying journalSyncJson + beforeCommitInTx) MUST still fail closed with
        //     409 stale_batch BEFORE running beforeCommitInTx or writing journalSyncJson,
        //     and a fresh non-stale empty batch must NOT write a spurious watermark row.
        const dirEmptyOcc = makeTempDir("scout-spine-r12-empty-occ-");
        const kernelEmptyOcc = openSpineKernel({ dbPath: join(dirEmptyOcc, "spine.sqlite"), nodeId: "node_alpha" });
        try {
          const emptyMirror = kernelEmptyOcc.createShadowMirror();
          const freshEmpty = emptyMirror.beginBatch({ idemPrefix: "empty_occ", startEntryIndex: 0 });
          freshEmpty.appendFrame([]);
          let freshHookRan = false;
          emptyMirror.commitBatch(freshEmpty, {
            journalSyncJson: JSON.stringify({ step: "fresh" }),
            beforeCommitInTx: () => {
              freshHookRan = true;
            },
          });
          expect(freshHookRan).toBe(true);
          expect(kernelEmptyOcc.writer.getJournalSyncJson()).toBe(JSON.stringify({ step: "fresh" }));
          expect(kernelEmptyOcc.reader.getShadowWatermark("empty_occ")).toBeNull();
        } finally {
          kernelEmptyOcc.close();
        }

        const dirStaleEmpty = makeTempDir("scout-spine-r12-stale-empty-");
        const kernelStaleEmpty = openSpineKernel({ dbPath: join(dirStaleEmpty, "spine.sqlite"), nodeId: "node_alpha" });
        try {
          const staleMirror = kernelStaleEmpty.createShadowMirror();
          const b = staleMirror.beginBatch({ idemPrefix: "empty_occ", startEntryIndex: 0 });
          b.appendFrame([]);

          const w = staleMirror.beginBatch({ idemPrefix: "empty_occ", startEntryIndex: 0 });
          w.appendFrame([deleteAgentA]);
          staleMirror.commitBatch(w);
          expect(kernelStaleEmpty.reader.head().seq).toBe(0);
          expect(kernelStaleEmpty.reader.getShadowWatermark("empty_occ")).toBe(1);

          let ran = false;
          let staleEmptyErr: unknown;
          try {
            staleMirror.commitBatch(b, {
              journalSyncJson: JSON.stringify({ stale: true }),
              beforeCommitInTx: () => {
                ran = true;
              },
            });
          } catch (err) {
            staleEmptyErr = err;
          }
          expect(staleEmptyErr).toBeInstanceOf(SpineError);
          expect((staleEmptyErr as SpineError).status).toBe(409);
          expect((staleEmptyErr as SpineError).code).toBe("stale_batch");
          expect(ran).toBe(false);
          expect(kernelStaleEmpty.writer.getJournalSyncJson()).toBeNull();
          expect(kernelStaleEmpty.reader.head().seq).toBe(0);
          expect(kernelStaleEmpty.reader.getShadowWatermark("empty_occ")).toBe(1);
        } finally {
          kernelStaleEmpty.close();
        }

        // (p) Cross-version upgrade: pre-member-sync DB with conversation(participantIds) and 0 member rows
        //     must (1) backfill missing members & prune stale members atomically during seedLegacyWatermark,
        //     (2) honor subsequent participant read cursors while rejecting outsiders and removed participants,
        //     (3) remain idempotent on retry, and (4) honor valid participant cursors even without seedLegacyWatermark.
        const dirUpgrade = makeTempDir("scout-spine-r13-legacy-upgrade-");
        const upgradeDbPath = join(dirUpgrade, "spine.sqlite");
        const kernelPrePr = openSpineKernel({ dbPath: upgradeDbPath, nodeId: "node_alpha" });
        try {
          // Simulate pre-member-sync Spine state: conversation "c" has participantIds ["a", "b"] with 0 member rows,
          // and conversation "c2" has participantIds ["x"] with valid cursor for "x" (readSeq 12) + stale member "removed".
          kernelPrePr.writer.commitBatch([
            {
              op: "conversation.put",
              idem: "legacy-pre-pr:conv:c",
              record: {
                id: "c",
                kind: "direct",
                title: "Legacy Direct",
                visibility: "private",
                shareMode: "local",
                authorityNodeId: "node_alpha",
                participantIds: ["a", "b"],
                createdAt: 100,
                updatedAt: 100,
              },
            },
            {
              op: "conversation.put",
              idem: "legacy-pre-pr:conv:c2",
              record: {
                id: "c2",
                kind: "direct",
                title: "Legacy Stale Member",
                visibility: "private",
                shareMode: "local",
                authorityNodeId: "node_alpha",
                participantIds: ["x"],
                createdAt: 100,
                updatedAt: 100,
              },
            },
            {
              op: "member.put",
              idem: "legacy-pre-pr:member:c2:x",
              record: {
                conversationId: "c2",
                actorId: "x",
                role: "member",
                readSeq: 12,
                lastReadMessageId: "m12",
                lastReadAt: 500,
                updatedAt: 500,
              },
            },
            {
              op: "member.put",
              idem: "legacy-pre-pr:member:c2:removed",
              record: {
                conversationId: "c2",
                actorId: "removed",
                role: "member",
                readSeq: 5,
                lastReadMessageId: "m5",
                lastReadAt: 400,
                updatedAt: 400,
              },
            },
          ]);
          expect(kernelPrePr.reader.list("member", { conversationId: "c" }).items).toEqual([]);
        } finally {
          kernelPrePr.close();
        }

        const kernelUpgraded = openSpineKernel({ dbPath: upgradeDbPath, nodeId: "node_alpha" });
        try {
          const upgradedMirror = kernelUpgraded.createShadowMirror();
          upgradedMirror.seedLegacyWatermark("journal:g", 1);
          expect(kernelUpgraded.reader.getShadowWatermark("journal:g")).toBe(1);

          // Missing participants for "c" are immediately backfilled; "c2" keeps "x" (readSeq 12) and prunes "removed".
          expect(
            kernelUpgraded.reader.list("member", { conversationId: "c" }).items.map((m) => m.actorId).sort(),
          ).toEqual(["a", "b"]);
          const c2Members = kernelUpgraded.reader.list("member", { conversationId: "c2" }).items;
          expect(c2Members.map((m) => m.actorId)).toEqual(["x"]);
          expect(c2Members[0]?.readSeq).toBe(12);
          expect(c2Members[0]?.lastReadMessageId).toBe("m12");

          // Subsequent cursor for participant "a" updates member("c", "a") to readSeq 7.
          const cursorA: BrokerJournalEntry = {
            kind: "conversation.read_cursor.upsert",
            cursor: {
              conversationId: "c",
              actorId: "a",
              readerNodeId: "node_alpha",
              lastReadSeq: 7,
              lastReadMessageId: "m7",
              lastReadAt: 700,
              updatedAt: 700,
            },
          };
          const b1 = upgradedMirror.beginBatch({ idemPrefix: "journal:g", startEntryIndex: 1 });
          const f1 = b1.appendFrame([cursorA]);
          expect(f1.mirroredEntries).toBe(1);
          expect(f1.ignoredEntries).toBe(0);
          expect(f1.commandCount).toBe(1);
          upgradedMirror.commitBatch(b1);
          expect(kernelUpgraded.reader.getShadowWatermark("journal:g")).toBe(2);
          const memberA = kernelUpgraded.reader.get("member", memberCompositeId("c", "a")).record;
          expect(memberA).not.toBeNull();
          expect(memberA?.readSeq).toBe(7);
          expect(memberA?.role).toBe("member");

          // Retry of cursorA at startEntryIndex 1 is an idempotent no-op.
          const seqAfterCursorA = kernelUpgraded.reader.head().seq;
          const b1Retry = upgradedMirror.beginBatch({ idemPrefix: "journal:g", startEntryIndex: 1 });
          expect(b1Retry.appendFrame([cursorA]).commandCount).toBe(0);
          upgradedMirror.commitBatch(b1Retry);
          expect(kernelUpgraded.reader.head().seq).toBe(seqAfterCursorA);
          expect(kernelUpgraded.reader.get("member", memberCompositeId("c", "a")).record?.readSeq).toBe(7);

          // Outsider cursor is still ignored and never fabricates a member row.
          const cursorOutsider: BrokerJournalEntry = {
            kind: "conversation.read_cursor.upsert",
            cursor: {
              conversationId: "c",
              actorId: "outsider",
              readerNodeId: "node_alpha",
              lastReadSeq: 9,
              lastReadMessageId: "m9",
              lastReadAt: 900,
              updatedAt: 900,
            },
          };
          const b2 = upgradedMirror.beginBatch({ idemPrefix: "journal:g", startEntryIndex: 2 });
          const f2 = b2.appendFrame([cursorOutsider]);
          expect(f2.mirroredEntries).toBe(0);
          expect(f2.ignoredEntries).toBe(1);
          expect(f2.commandCount).toBe(0);
          upgradedMirror.commitBatch(b2);
          expect(kernelUpgraded.reader.getShadowWatermark("journal:g")).toBe(3);
          expect(kernelUpgraded.reader.get("member", memberCompositeId("c", "outsider")).record).toBeNull();

          // Removing "a" via conversation.upsert(["b"]) + late cursor for "a" in the same batch deletes "a" and ignores late cursor.
          const cursorALate: BrokerJournalEntry = {
            kind: "conversation.read_cursor.upsert",
            cursor: {
              conversationId: "c",
              actorId: "a",
              readerNodeId: "node_alpha",
              lastReadSeq: 11,
              lastReadMessageId: "m11",
              lastReadAt: 1100,
              updatedAt: 1100,
            },
          };
          const b3 = upgradedMirror.beginBatch({ idemPrefix: "journal:g", startEntryIndex: 3 });
          b3.appendFrame([conv(["b"]), cursorALate]);
          upgradedMirror.commitBatch(b3);
          expect(kernelUpgraded.reader.getShadowWatermark("journal:g")).toBe(5);
          expect(kernelUpgraded.reader.list("member", { conversationId: "c" }).items.map((m) => m.actorId)).toEqual(["b"]);
          expect(kernelUpgraded.reader.get("member", memberCompositeId("c", "a")).record).toBeNull();
        } finally {
          kernelUpgraded.close();
        }

        // Un-backfilled legacy DB continuation (without seedLegacyWatermark): participant cursor materializes
        // member("c", "a"), while outsider and stale non-participant cursors are rejected.
        const dirUnbackfilled = makeTempDir("scout-spine-r13-unbackfilled-");
        const kernelUnbackfilled = openSpineKernel({ dbPath: join(dirUnbackfilled, "spine.sqlite"), nodeId: "node_alpha" });
        try {
          kernelUnbackfilled.writer.commitBatch([
            {
              op: "conversation.put",
              idem: "unbackfilled:conv:c",
              record: {
                id: "c",
                kind: "direct",
                title: "Unbackfilled Direct",
                visibility: "private",
                shareMode: "local",
                authorityNodeId: "node_alpha",
                participantIds: ["a", "b"],
              },
            },
            {
              op: "member.put",
              idem: "unbackfilled:stale:removed",
              record: {
                conversationId: "c",
                actorId: "stale_removed",
                role: "member",
                readSeq: 3,
                lastReadMessageId: "m3",
                lastReadAt: 300,
                updatedAt: 300,
              },
            },
          ]);
          const liveMirror = kernelUnbackfilled.createShadowMirror();
          expect(liveMirror.mirrorEntries([{
            kind: "conversation.read_cursor.upsert",
            cursor: {
              conversationId: "c",
              actorId: "a",
              readerNodeId: "node_alpha",
              lastReadSeq: 7,
              lastReadMessageId: "m7",
              lastReadAt: 700,
              updatedAt: 700,
            },
          }])).toBe(1);
          const materializedA = kernelUnbackfilled.reader.get("member", memberCompositeId("c", "a")).record;
          expect(materializedA?.readSeq).toBe(7);
          expect(materializedA?.role).toBe("member");

          expect(liveMirror.mirrorEntries([{
            kind: "conversation.read_cursor.upsert",
            cursor: {
              conversationId: "c",
              actorId: "outsider",
              readerNodeId: "node_alpha",
              lastReadSeq: 8,
              lastReadMessageId: "m8",
              lastReadAt: 800,
              updatedAt: 800,
            },
          }])).toBe(0);
          expect(kernelUnbackfilled.reader.get("member", memberCompositeId("c", "outsider")).record).toBeNull();

          expect(liveMirror.mirrorEntries([{
            kind: "conversation.read_cursor.upsert",
            cursor: {
              conversationId: "c",
              actorId: "stale_removed",
              readerNodeId: "node_alpha",
              lastReadSeq: 99,
              lastReadMessageId: "m99",
              lastReadAt: 9900,
              updatedAt: 9900,
            },
          }])).toBe(0);
          expect(kernelUnbackfilled.reader.get("member", memberCompositeId("c", "stale_removed")).record?.readSeq).toBe(3);
        } finally {
          kernelUnbackfilled.close();
        }
      } finally {
        kernel.close();
      }
    }
  });

  test("runSpineReplay replays framed journal + read-only legacy DB and produces passing scorecard", async () => {
    const dir = makeTempDir("scout-spine-replay-fixture-");
    const journalPath = join(dir, "legacy-journal.jsonl");
    const legacyDbPath = join(dir, "legacy.sqlite");
    const outDir = join(dir, "replay-out");

    const entries = buildFixtureEntries();
    // Write a realistic framed journal: generation header + batch frame + singletons + history.rotate.
    const lines = [
      encodeJournalGeneration(),
      encodeJournalEntries(entries.slice(0, 6)),
      encodeJournalEntries(entries.slice(6)),
      encodeJournalEntries([{
        kind: "history.rotate",
        cutoff: 1350,
        rotatedAt: 2000,
        evicted: {
          messageIds: ["msg_1"],
          invocationIds: [],
          flightIds: [],
          deliveryIds: [],
          collaborationEventIds: [],
        },
      }]),
    ];
    writeFileSync(journalPath, lines.join(""), "utf8");

    // Create a checkpointed WAL-mode legacy SQLite DB with NO -wal/-shm sidecars on disk and verify
    // replay inspects it cleanly without SQLITE_CANTOPEN and leaves source bit-for-bit untouched.
    const legacyDb = openRuntimeSqliteDatabase(legacyDbPath, { create: true });
    legacyDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE legacy_meta (id INTEGER PRIMARY KEY); INSERT INTO legacy_meta VALUES (1); PRAGMA wal_checkpoint(TRUNCATE);");
    legacyDb.close?.();
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(`${legacyDbPath}${suffix}`)) unlinkSync(`${legacyDbPath}${suffix}`);
    }
    expect(existsSync(`${legacyDbPath}-wal`)).toBe(false);
    expect(existsSync(`${legacyDbPath}-shm`)).toBe(false);
    const shaFile = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
    const beforeStat = statSync(legacyDbPath);
    const beforeHash = shaFile(legacyDbPath);

    const scorecard = await runSpineReplay({
      journalPath,
      legacyDbPath,
      outDir,
      now: 5000,
      benchmarkIterations: 15,
      keepOutDir: true,
    });

    const afterStat = statSync(legacyDbPath);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(shaFile(legacyDbPath)).toBe(beforeHash);
    expect(existsSync(`${legacyDbPath}-wal`)).toBe(false);
    expect(existsSync(`${legacyDbPath}-shm`)).toBe(false);

    expect(scorecard.verification.ok).toBe(true);
    expect(scorecard.verification.divergences).toEqual([]);
    expect(scorecard.verification.counts.messages!.retainedHistorical).toBe(1);
    expect(scorecard.explainAudit.passed).toBe(true);
    expect(scorecard.explainAudit.violationsCount).toBe(0);
    // Exhaustive live SQL audit inventory: head + changes + point reads + writer queries + page 1 & before page 2 lists.
    expect(scorecard.explainAudit.checks.length).toBeGreaterThanOrEqual(120);
    expect(scorecard.endpointGcDryRun.totalEndpoints).toBe(2);
    expect(scorecard.endpointGcDryRun.expiredLeases).toBe(1);
    expect(scorecard.diskBytes.spineBlobsBytes).toBeGreaterThan(SPINE_INLINE_BODY_LIMIT_BYTES);
    expect(scorecard.hottestConversationId).toBe("conv_main");

    const formatted = formatReplayScorecard(scorecard);
    expect(formatted).toContain("Legacy vs Spine Replay Scorecard");
    expect(formatted).toContain("Hash verification: PASS");
    expect(formatted).toContain("EXPLAIN QUERY PLAN audit: PASS");
  });

  test("runSpineReplay rejects source/out collisions and fails verification on malformed or empty-verified journals", async () => {
    const dir = makeTempDir("scout-spine-replay-guards-");
    const journalPath = join(dir, "journal.jsonl");
    const legacyDbPath = join(dir, "spine.sqlite");

    writeFileSync(journalPath, "{\"bad json\n", "utf8");
    const legacyDb = openRuntimeSqliteDatabase(legacyDbPath, { create: true });
    legacyDb.exec("CREATE TABLE t (id INTEGER PRIMARY KEY);");
    legacyDb.close?.();

    // 1. Source colliding with --out is refused before opening any writer.
    await expect(runSpineReplay({ legacyDbPath, outDir: dir })).rejects.toThrow(/collides|resides inside/i);
    await expect(runSpineReplay({ journalPath, outDir: dir })).rejects.toThrow(/collides|resides inside/i);

    // 1b. Hard-linked legacy DB at outDir/spine.sqlite AND existing outDir/spine.sqlite are refused!
    const hardlinkOut = join(dir, "out-hardlink");
    mkdirSync(hardlinkOut, { recursive: true });
    linkSync(legacyDbPath, join(hardlinkOut, "spine.sqlite"));
    await expect(runSpineReplay({ legacyDbPath, outDir: hardlinkOut })).rejects.toThrow(/hard link|overwrite/i);

    const existingOut = join(dir, "out-existing");
    mkdirSync(existingOut, { recursive: true });
    writeFileSync(join(existingOut, "spine.sqlite"), "preexisting", "utf8");
    await expect(runSpineReplay({ journalPath, outDir: existingOut })).rejects.toThrow(/overwrite existing/i);

    // 1c. Dangling symlinks at spine.sqlite-wal or blobs are caught by lstatSync (never clobbered).
    const danglingWalOut = join(dir, "out-dangling-wal");
    mkdirSync(danglingWalOut, { recursive: true });
    symlinkSync(join(dir, "nonexistent-legacy-wal"), join(danglingWalOut, "spine.sqlite-wal"));
    await expect(runSpineReplay({ journalPath, outDir: danglingWalOut })).rejects.toThrow(/symlink|overwrite/i);

    const danglingBlobsOut = join(dir, "out-dangling-blobs");
    mkdirSync(danglingBlobsOut, { recursive: true });
    symlinkSync(join(dir, "nonexistent-blobs-target"), join(danglingBlobsOut, "blobs"));
    await expect(runSpineReplay({ journalPath, outDir: danglingBlobsOut })).rejects.toThrow(/symlink|overwrite/i);

    // 2. Malformed journal line forces verification.ok === false.
    const badCard = await runSpineReplay({
      journalPath,
      outDir: join(dir, "out-malformed"),
      benchmarkIterations: 5,
    });
    expect(badCard.malformedLinesSkipped).toBe(1);
    expect(badCard.verification.ok).toBe(false);

    // 3. Non-empty journal with only generation header (0 verified records) forces verification.ok === false.
    const headerOnlyJournal = join(dir, "header-only.jsonl");
    writeFileSync(headerOnlyJournal, encodeJournalGeneration(), "utf8");
    const emptyCard = await runSpineReplay({
      journalPath: headerOnlyJournal,
      outDir: join(dir, "out-empty"),
      benchmarkIterations: 5,
    });
    expect(emptyCard.verification.matched).toBe(0);
    expect(emptyCard.verification.ok).toBe(false);

    // 4. Legacy DB-only replay (no journal) fails verification rather than returning vacuous ok=true, matched=0.
    const populatedLegacyDb = join(dir, "populated-legacy.sqlite");
    const popDb = openRuntimeSqliteDatabase(populatedLegacyDb, { create: true });
    popDb.exec("CREATE TABLE legacy_rows (id INTEGER PRIMARY KEY); INSERT INTO legacy_rows VALUES (1);");
    popDb.close?.();
    const dbOnlyCard = await runSpineReplay({
      legacyDbPath: populatedLegacyDb,
      outDir: join(dir, "out-db-only"),
      benchmarkIterations: 5,
    });
    expect(dbOnlyCard.verification.matched).toBe(0);
    expect(dbOnlyCard.verification.ok).toBe(false);
    expect(dbOnlyCard.verification.divergences.some((d) => d.id === "no_verified_records")).toBe(true);
  });

  test("reconciles >128 KiB legacy conversations across primary and shadow upgrade paths and diffs >128 KiB members without hitting wire cap", async () => {
    const bigTitle = "T".repeat(270 * 1024);
    const bigConvEntry: BrokerJournalEntry = {
      kind: "conversation.upsert",
      conversation: {
        id: "c_big",
        kind: "direct",
        title: bigTitle,
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_alpha",
        participantIds: ["a", "b"],
      },
    };
    const cursorAEntry: BrokerJournalEntry = {
      kind: "conversation.read_cursor.upsert",
      cursor: {
        conversationId: "c_big",
        actorId: "a",
        readerNodeId: "node_alpha",
        lastReadSeq: 7,
        lastReadMessageId: "m7",
        lastReadAt: 700,
        updatedAt: 700,
      },
    };

    // (1) Primary mode upgrade with pre-member-sync `complete` checkpoint and 270 KB conversation.
    const primaryDir = makeTempDir("scout-spine-r14-primary-big-");
    const primaryDbPath = join(primaryDir, "spine.sqlite");
    const primaryJournalPath = join(primaryDir, "journal.jsonl");
    writeFileSync(primaryJournalPath, encodeJournalEntries([bigConvEntry]), "utf8");

    const seedPrimary = await createSpineDaemonBridge({
      mode: "primary",
      controlHome: primaryDir,
      dbPath: primaryDbPath,
      journalPath: primaryJournalPath,
      nodeId: "node_alpha",
    });
    expect(seedPrimary).not.toBeNull();
    const primaryGenId = seedPrimary!.status().journalSync!.generationId;
    seedPrimary!.close();

    // Strip member rows and shadow watermark to reproduce pre-member-sync DB state.
    const rawPrimaryDb = openRuntimeSqliteDatabase(primaryDbPath);
    rawPrimaryDb.exec("DELETE FROM member; DELETE FROM request_receipt WHERE operation = 'shadow.watermark';");
    rawPrimaryDb.close?.();

    // Confirm the 270 KB conversation genuinely exceeds the public 128 KiB wire list cap.
    const probeKernel = openSpineKernel({ dbPath: primaryDbPath, nodeId: "node_alpha" });
    try {
      expect(() => probeKernel.reader.list("conversation")).toThrow(/record_too_large|exceeds/i);
      expect(probeKernel.reader.list("member", { conversationId: "c_big" }).items).toEqual([]);
    } finally {
      probeKernel.close();
    }

    const upgradedPrimary = await createSpineDaemonBridge({
      mode: "primary",
      controlHome: primaryDir,
      dbPath: primaryDbPath,
      journalPath: primaryJournalPath,
      nodeId: "node_alpha",
    });
    expect(upgradedPrimary).not.toBeNull();
    try {
      const k = upgradedPrimary!.kernel;
      expect(k.reader.getShadowWatermark(`journal:${primaryGenId}`)).toBe(1);
      expect(k.reader.list("member", { conversationId: "c_big" }).items.map((m) => m.actorId).sort()).toEqual(["a", "b"]);

      const m = k.createShadowMirror();
      expect(m.mirrorEntries([cursorAEntry])).toBe(1);
      expect(k.reader.get("member", memberCompositeId("c_big", "a")).record?.readSeq).toBe(7);
    } finally {
      upgradedPrimary!.close();
    }

    // (2) Shadow mode upgrade with pre-member-sync `in_progress` checkpoint at EOF and 270 KB conversation.
    const shadowDir = makeTempDir("scout-spine-r14-shadow-big-");
    const shadowDbPath = join(shadowDir, "spine.sqlite");
    const shadowJournalPath = join(shadowDir, "journal.jsonl");
    writeFileSync(shadowJournalPath, encodeJournalEntries([bigConvEntry]), "utf8");

    const seedShadow = await createSpineDaemonBridge({
      mode: "shadow",
      controlHome: shadowDir,
      dbPath: shadowDbPath,
      journalPath: shadowJournalPath,
      nodeId: "node_alpha",
    });
    expect(seedShadow).not.toBeNull();
    const shadowGenId = seedShadow!.status().journalSync!.generationId;
    seedShadow!.close();

    const rawShadowDb = openRuntimeSqliteDatabase(shadowDbPath);
    rawShadowDb.exec("DELETE FROM member; DELETE FROM request_receipt WHERE operation = 'shadow.watermark';");
    rawShadowDb.close?.();

    const upgradedShadow = await createSpineDaemonBridge({
      mode: "shadow",
      controlHome: shadowDir,
      dbPath: shadowDbPath,
      journalPath: shadowJournalPath,
      nodeId: "node_alpha",
    });
    expect(upgradedShadow).not.toBeNull();
    try {
      const k = upgradedShadow!.kernel;
      expect(k.reader.getShadowWatermark(`journal:${shadowGenId}`)).toBe(1);
      expect(k.reader.list("member", { conversationId: "c_big" }).items.map((m) => m.actorId).sort()).toEqual(["a", "b"]);

      // Appending a subsequent read cursor frame updates "a" cleanly via shadow reconciliation.
      appendFileSync(shadowJournalPath, encodeJournalEntries([cursorAEntry]), "utf8");
      const nextReport = upgradedShadow!.reconcileJournal();
      expect(nextReport.entryIndex).toBe(2);
      expect(k.reader.getShadowWatermark(`journal:${shadowGenId}`)).toBe(2);
      expect(k.reader.get("member", memberCompositeId("c_big", "a")).record?.readSeq).toBe(7);

      // (3) Oversized >128 KiB member row metadata never blocks conversation.upsert membership diffing.
      k.writer.commit({
        op: "member.put",
        idem: "oversized-member-a",
        record: {
          conversationId: "c_big",
          actorId: "a",
          role: "member",
          readSeq: 7,
          lastReadAt: 700,
          metadata: { pad: "M".repeat(150 * 1024) },
        },
      });
      expect(() => k.reader.list("member", { conversationId: "c_big" })).toThrow(/record_too_large|exceeds/i);
      const liveMirror = k.createShadowMirror();
      expect(liveMirror.mirrorEntries([{
        kind: "conversation.upsert",
        conversation: {
          id: "c_big",
          kind: "direct",
          title: bigTitle,
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node_alpha",
          participantIds: ["b"],
        },
      }])).toBe(1);
      expect(k.reader.listMemberActorIdsPage("c_big", "", 500)).toEqual(["b"]);
      expect(k.reader.get("member", memberCompositeId("c_big", "a")).record).toBeNull();
      expect(k.writer.db.query<{ integrity_check: string }>("PRAGMA integrity_check;").all()).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(k.writer.db.query("PRAGMA foreign_key_check;").all()).toEqual([]);
    } finally {
      upgradedShadow!.close();
    }
  });

  test("default createShadowMirror() uses a fresh live receipt prefix across DB reopens", () => {
    const dir = makeTempDir("scout-spine-r14-live-reopen-");
    const dbPath = join(dir, "spine.sqlite");
    const conv = (participantIds: string[]): BrokerJournalEntry => ({
      kind: "conversation.upsert",
      conversation: {
        id: "c_reopen",
        kind: "direct",
        title: "Reopen Direct",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_alpha",
        participantIds,
      },
    });

    const k1 = openSpineKernel({ dbPath, nodeId: "node_alpha" });
    try {
      const m1 = k1.createShadowMirror();
      m1.notifyCommitted([conv(["a", "b"])]);
      m1.notifyCommitted([conv(["b"])]);
      expect(m1.getStats().errorCount).toBe(0);
      expect(m1.getStats().lastError).toBeNull();
      expect(k1.reader.get("conversation", "c_reopen").record?.participantIds).toEqual(["b"]);
      expect(k1.reader.list("member", { conversationId: "c_reopen" }).items.map((m) => m.actorId)).toEqual(["b"]);
    } finally {
      k1.close();
    }

    const k2 = openSpineKernel({ dbPath, nodeId: "node_alpha" });
    try {
      const m2 = k2.createShadowMirror();
      m2.notifyCommitted([conv(["a", "b"])]);
      expect(m2.getStats().errorCount).toBe(0);
      expect(m2.getStats().lastError).toBeNull();
      expect(k2.reader.get("conversation", "c_reopen").record?.participantIds).toEqual(["a", "b"]);
      expect(k2.reader.list("member", { conversationId: "c_reopen" }).items.map((m) => m.actorId).sort()).toEqual(["a", "b"]);
    } finally {
      k2.close();
    }
  });
});

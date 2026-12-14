import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { FileBackedBrokerJournal, type BrokerJournalEntry } from "../broker-journal.js";
import { encodeJournalEntries, encodeJournalGeneration } from "../broker-journal-framing.js";
import { openRuntimeSqliteDatabase } from "../sqlite-adapter.js";
import {
  applyEntriesToLegacyState,
  createEmptyLegacyReplayState,
  createSpineShadowBatchOverlay,
  formatReplayScorecard,
  memberCompositeId,
  openSpineKernel,
  runSpineReplay,
  SPINE_INLINE_BODY_LIMIT_BYTES,
  SpineError,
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

    // 3. Multi-frame uncommitted overlay (translateValidatedFrame + commitPretranslatedBatch).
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
      let overlay = createSpineShadowBatchOverlay();
      const commands = [];
      let mirroredEntries = 0;
      let ignoredEntries = 0;
      let entryIndex = 0;
      for (const frame of frames) {
        applyEntriesToLegacyState(legacy, frame);
        const translated = mirror.translateValidatedFrame(frame, {
          idemPrefix: "frames",
          startEntryIndex: entryIndex,
          overlay,
        });
        overlay = translated.nextOverlay;
        commands.push(...translated.commands);
        mirroredEntries += translated.mirroredEntries;
        ignoredEntries += translated.ignoredEntries;
        entryIndex += frame.length;
      }
      mirror.commitPretranslatedBatch(
        commands,
        { mirroredEntries, ignoredEntries },
        { shadowWatermark: { idemPrefix: "frames", startEntryIndex: 0, committedEndExclusive: entryIndex } },
      );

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

    // 3. Overlapping uncommitted translateValidatedFrame() calls in one batch ->
    //    seenSourceEntries skips duplicates; seq === 6, members === ["a","b","d"], equivalence === true.
    {
      const dir = makeTempDir("scout-spine-r2-m1-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const frame1Entries: BrokerJournalEntry[] = [conv(["b"]), conv(["a", "b"])];
        const frame2Entries: BrokerJournalEntry[] = [conv(["b"]), conv(["a", "b"]), conv(["a", "b", "d"])];

        const first = mirror.translateValidatedFrame(frame1Entries, {
          idemPrefix: "m1",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        const second = mirror.translateValidatedFrame(frame2Entries, {
          idemPrefix: "m1",
          startEntryIndex: 0,
          overlay: first.nextOverlay,
        });
        mirror.commitPretranslatedBatch(
          [...first.commands, ...second.commands],
          {
            mirroredEntries: first.mirroredEntries + second.mirroredEntries,
            ignoredEntries: first.ignoredEntries + second.ignoredEntries,
          },
          { shadowWatermark: { idemPrefix: "m1", startEntryIndex: 0, committedEndExclusive: frame2Entries.length } },
        );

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

        // Same gap guardrail applies to translateValidatedFrame().
        let frameGapErr: unknown;
        try {
          mirror.translateValidatedFrame([statusUpdateD1], {
            idemPrefix: "gap",
            startEntryIndex: 5,
            overlay: createSpineShadowBatchOverlay(),
          });
        } catch (err) {
          frameGapErr = err;
        }
        expect(frameGapErr).toBeInstanceOf(SpineError);
        expect((frameGapErr as SpineError).code).toBe("shadow_watermark_gap");
      } finally {
        kernel.close();
      }
    }

    // 6. translateValidatedFrame() carries shadowWatermark by construction into commitPretranslatedBatch().
    {
      const dir = makeTempDir("scout-spine-r4-frame-wm-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const first = mirror.translateValidatedFrame([statusUpdateD1, deliveryRecordD1], {
          idemPrefix: "pf",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        expect(first.shadowWatermark).toEqual({ idemPrefix: "pf", startEntryIndex: 0, committedEndExclusive: 2 });

        // Passing `first` as statsDelta automatically persists `first.shadowWatermark`!
        mirror.commitPretranslatedBatch(first.commands, first);
        expect(kernel.reader.getShadowWatermark("pf")).toBe(2);
        expect(kernel.reader.head().seq).toBe(1);
        expect(kernel.reader.get("delivery", "d1").record?.status).toBe("queued");

        // Retrying [S] via translateValidatedFrame() sees watermark 2 -> 0 commands, delivery stays queued.
        const retry = mirror.translateValidatedFrame([statusUpdateD1], {
          idemPrefix: "pf",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        expect(retry.commands).toEqual([]);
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

          let writerErr: unknown;
          try {
            kernel.writer.commitBatch([], { shadowWatermark: { idemPrefix: badPrefix, startEntryIndex: 0, committedEndExclusive: 1 } });
          } catch (err) {
            writerErr = err;
          }
          expect(writerErr).toBeInstanceOf(SpineError);
          expect((writerErr as SpineError).code).toBe("invalid_command");
        }
      } finally {
        kernel.close();
      }
    }

    // 8. Transactional commit-boundary contiguity:
    //    (a) committing child frame y (start 1) without parent frame x (start 0) rolls back with 409 shadow_watermark_gap;
    //    (b) direct writer.commitBatch with gapped shadowWatermark throws 409 shadow_watermark_gap.
    {
      const dir = makeTempDir("scout-spine-r5-tx-contiguity-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const x = mirror.translateValidatedFrame([agentA], {
          idemPrefix: "txgap",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        const y = mirror.translateValidatedFrame([deliveryRecordD1], {
          idemPrefix: "txgap",
          startEntryIndex: 1,
          overlay: x.nextOverlay,
        });

        let skipParentErr: unknown;
        try {
          mirror.commitPretranslatedBatch(y.commands, y);
        } catch (err) {
          skipParentErr = err;
        }
        expect(skipParentErr).toBeInstanceOf(SpineError);
        expect((skipParentErr as SpineError).status).toBe(409);
        expect((skipParentErr as SpineError).code).toBe("shadow_watermark_gap");
        expect(kernel.reader.getShadowWatermark("txgap")).toBeNull();
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.get("delivery", "d1").record).toBeNull();

        // Frame x at index 0 still translates and commits cleanly.
        const retryX = mirror.translateValidatedFrame([agentA], {
          idemPrefix: "txgap",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        expect(retryX.commands).toHaveLength(1);
        mirror.commitPretranslatedBatch(retryX.commands, retryX);
        expect(kernel.reader.head().seq).toBe(1);
        expect(kernel.reader.getShadowWatermark("txgap")).toBe(1);

        // Direct writer.commitBatch with gapped startEntryIndex: 2 > current: 1 throws 409 shadow_watermark_gap.
        let directGapErr: unknown;
        try {
          kernel.writer.commitBatch([], {
            shadowWatermark: { idemPrefix: "txgap", startEntryIndex: 2, committedEndExclusive: 3 },
          });
        } catch (err) {
          directGapErr = err;
        }
        expect(directGapErr).toBeInstanceOf(SpineError);
        expect((directGapErr as SpineError).status).toBe(409);
        expect((directGapErr as SpineError).code).toBe("shadow_watermark_gap");
        expect(kernel.reader.getShadowWatermark("txgap")).toBe(1);
      } finally {
        kernel.close();
      }
    }

    // 9. JSON-tuple deterministic receipt keys never collide across prefixes/ids containing colons.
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
    }

    // 10. Deterministic commitPretranslatedBatch() calls omitting shadowWatermark fail closed with 400 invalid_command.
    {
      const dir = makeTempDir("scout-spine-r5-require-wm-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const first = mirror.translateValidatedFrame([statusUpdateD1, deliveryRecordD1], {
          idemPrefix: "no_wm",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });

        let missingWmErr: unknown;
        try {
          mirror.commitPretranslatedBatch(first.commands, {
            mirroredEntries: first.mirroredEntries,
            ignoredEntries: first.ignoredEntries,
          });
        } catch (err) {
          missingWmErr = err;
        }
        expect(missingWmErr).toBeInstanceOf(SpineError);
        expect((missingWmErr as SpineError).status).toBe(400);
        expect((missingWmErr as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.getShadowWatermark("no_wm")).toBeNull();
      } finally {
        kernel.close();
      }
    }

    // 11. Disjoint ["live", ...] vs ["det", ...] namespaces: live non-deterministic receipts never collide with deterministic replays.
    {
      const dir = makeTempDir("scout-spine-r6-live-det-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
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
        expect(kernel.reader.head().seq).toBe(2);
        expect(kernel.reader.get("actor", "x:0:0:agent.upsert:a").record).not.toBeNull();
        expect(kernel.reader.get("actor", "a").record).not.toBeNull();
      } finally {
        kernel.close();
      }
    }

    // 12. WeakMap frame provenance + writer bounds + zero-command deterministic frame watermark guard:
    //     - commitPretranslatedBatch(y.commands, x) -> 400 invalid_command
    //     - commitPretranslatedBatch(y.commands, ..., { shadowWatermark: [0,2) }) -> 400 invalid_command
    //     - writer.commitBatch([...y.commands], { shadowWatermark: x.shadowWatermark }) -> 400 invalid_command
    //     - zero-command frame z omitting watermark -> 400 invalid_command; committing z with z persists watermark 1.
    {
      const dir = makeTempDir("scout-spine-r6-provenance-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const x = mirror.translateValidatedFrame([agentA], {
          idemPrefix: "prov",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        const y = mirror.translateValidatedFrame([deliveryRecordD1], {
          idemPrefix: "prov",
          startEntryIndex: 1,
          overlay: x.nextOverlay,
        });

        let mismatchWithX: unknown;
        try {
          mirror.commitPretranslatedBatch(y.commands, x);
        } catch (err) {
          mismatchWithX = err;
        }
        expect(mismatchWithX).toBeInstanceOf(SpineError);
        expect((mismatchWithX as SpineError).status).toBe(400);
        expect((mismatchWithX as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.getShadowWatermark("prov")).toBeNull();

        let mismatchWithSpan: unknown;
        try {
          mirror.commitPretranslatedBatch(
            y.commands,
            { mirroredEntries: 1, ignoredEntries: 0 },
            { shadowWatermark: { idemPrefix: "prov", startEntryIndex: 0, committedEndExclusive: 2 } },
          );
        } catch (err) {
          mismatchWithSpan = err;
        }
        expect(mismatchWithSpan).toBeInstanceOf(SpineError);
        expect((mismatchWithSpan as SpineError).status).toBe(400);
        expect((mismatchWithSpan as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.getShadowWatermark("prov")).toBeNull();

        // Defense-in-depth inside SpineWriter.commitBatch even for copied command arrays.
        let writerBoundsErr: unknown;
        try {
          kernel.writer.commitBatch([...y.commands], { shadowWatermark: x.shadowWatermark });
        } catch (err) {
          writerBoundsErr = err;
        }
        expect(writerBoundsErr).toBeInstanceOf(SpineError);
        expect((writerBoundsErr as SpineError).status).toBe(400);
        expect((writerBoundsErr as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.getShadowWatermark("prov")).toBeNull();

        // Zero-command deterministic frame z (commands = []) omitting shadowWatermark is rejected.
        const z = mirror.translateValidatedFrame([statusUpdateD1], {
          idemPrefix: "zero_frame",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        expect(z.commands).toEqual([]);
        let zeroMissingWmErr: unknown;
        try {
          mirror.commitPretranslatedBatch(z.commands, { mirroredEntries: 0, ignoredEntries: 1 });
        } catch (err) {
          zeroMissingWmErr = err;
        }
        expect(zeroMissingWmErr).toBeInstanceOf(SpineError);
        expect((zeroMissingWmErr as SpineError).status).toBe(400);
        expect((zeroMissingWmErr as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.getShadowWatermark("zero_frame")).toBeNull();

        // Committing z with its own frame result persists watermark 1 so later retry leaves delivery queued.
        mirror.commitPretranslatedBatch(z.commands, z);
        expect(kernel.reader.getShadowWatermark("zero_frame")).toBe(1);

        mirror.mirrorEntries([deliveryRecordD1], { idemPrefix: "zero_frame", startEntryIndex: 1 });
        expect(kernel.reader.get("delivery", "d1").record?.status).toBe("queued");

        const retryZ = mirror.translateValidatedFrame([statusUpdateD1], {
          idemPrefix: "zero_frame",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        expect(retryZ.commands).toEqual([]);
        expect(kernel.reader.get("delivery", "d1").record?.status).toBe("queued");
      } finally {
        kernel.close();
      }
    }

    // 13. Round 7 provenance & overlap hardening:
    //     - Probe A: shallow-copying y.commands with [0,2) watermark (both with y stats and manual stats) -> 400 invalid_command
    //     - Probe B: mutating frozen y.shadowWatermark throws TypeError and cannot corrupt internal provenance
    //     - Blocker 2: overlapping uncommitted predecessor t = frame([A, T], 0, x.nextOverlay) sets startEntryIndex = 1,
    //       so committing t alone throws 409 shadow_watermark_gap, while combining [...x.commands, ...t.commands] succeeds
    //     - Major 1: shallow-copying empty deterministic frame [...z.commands] without shadowWatermark -> 400 invalid_command.
    {
      const dir = makeTempDir("scout-spine-r7-provenance-");
      const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_alpha" });
      try {
        const mirror = kernel.createShadowMirror();
        const x = mirror.translateValidatedFrame([agentA], {
          idemPrefix: "r7",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        const y = mirror.translateValidatedFrame([deliveryRecordD1], {
          idemPrefix: "r7",
          startEntryIndex: 1,
          overlay: x.nextOverlay,
        });

        // Probe B: shadowWatermark is frozen (mutation throws TypeError).
        expect(() => {
          (y.shadowWatermark as { startEntryIndex: number }).startEntryIndex = 0;
        }).toThrow(TypeError);
        expect(y.shadowWatermark.startEntryIndex).toBe(1);

        // Probe A1: shallow-copied [...y.commands] with conflicting statsDelta + options watermark -> 400 invalid_command.
        let probeA1Err: unknown;
        try {
          mirror.commitPretranslatedBatch([...y.commands], y, {
            shadowWatermark: { idemPrefix: "r7", startEntryIndex: 0, committedEndExclusive: 2 },
          });
        } catch (err) {
          probeA1Err = err;
        }
        expect(probeA1Err).toBeInstanceOf(SpineError);
        expect((probeA1Err as SpineError).status).toBe(400);
        expect((probeA1Err as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.getShadowWatermark("r7")).toBeNull();

        // Probe A2: shallow-copied [...y.commands] with manual stats omitting x's emitted entry 0 -> 400 invalid_command.
        let probeA2Err: unknown;
        try {
          mirror.commitPretranslatedBatch(
            [...y.commands],
            { mirroredEntries: 1, ignoredEntries: 0 },
            { shadowWatermark: { idemPrefix: "r7", startEntryIndex: 0, committedEndExclusive: 2 } },
          );
        } catch (err) {
          probeA2Err = err;
        }
        expect(probeA2Err).toBeInstanceOf(SpineError);
        expect((probeA2Err as SpineError).status).toBe(400);
        expect((probeA2Err as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.getShadowWatermark("r7")).toBeNull();

        // Blocker 2: overlapping uncommitted predecessor t = frame([A, T], 0, x.nextOverlay) sets startEntryIndex = 1.
        const t = mirror.translateValidatedFrame([agentA, deliveryRecordD1], {
          idemPrefix: "r7_overlap",
          startEntryIndex: 0,
          overlay: mirror.translateValidatedFrame([agentA], {
            idemPrefix: "r7_overlap",
            startEntryIndex: 0,
            overlay: createSpineShadowBatchOverlay(),
          }).nextOverlay,
        });
        expect(t.shadowWatermark).toEqual({ idemPrefix: "r7_overlap", startEntryIndex: 1, committedEndExclusive: 2 });

        let overlapAloneErr: unknown;
        try {
          mirror.commitPretranslatedBatch(t.commands, t);
        } catch (err) {
          overlapAloneErr = err;
        }
        expect(overlapAloneErr).toBeInstanceOf(SpineError);
        expect((overlapAloneErr as SpineError).status).toBe(409);
        expect((overlapAloneErr as SpineError).code).toBe("shadow_watermark_gap");
        expect(kernel.reader.head().seq).toBe(0);
        expect(kernel.reader.getShadowWatermark("r7_overlap")).toBeNull();

        // Combining parent x2 + overlapping t2 commits cleanly with [0, 2).
        const x2 = mirror.translateValidatedFrame([agentA], {
          idemPrefix: "r7_ok",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        const t2 = mirror.translateValidatedFrame([agentA, deliveryRecordD1], {
          idemPrefix: "r7_ok",
          startEntryIndex: 0,
          overlay: x2.nextOverlay,
        });
        expect(t2.shadowWatermark).toEqual({ idemPrefix: "r7_ok", startEntryIndex: 1, committedEndExclusive: 2 });
        mirror.commitPretranslatedBatch(
          [...x2.commands, ...t2.commands],
          { mirroredEntries: x2.mirroredEntries + t2.mirroredEntries, ignoredEntries: x2.ignoredEntries + t2.ignoredEntries },
          { shadowWatermark: { idemPrefix: "r7_ok", startEntryIndex: 0, committedEndExclusive: 2 } },
        );
        expect(kernel.reader.head().seq).toBe(2);
        expect(kernel.reader.getShadowWatermark("r7_ok")).toBe(2);
        expect(kernel.reader.get("actor", "a").record).not.toBeNull();
        expect(kernel.reader.get("delivery", "d1").record).not.toBeNull();

        // Major 1: shallow-copied empty deterministic frame [...z.commands] without shadowWatermark -> 400 invalid_command.
        const z = mirror.translateValidatedFrame([statusUpdateD1], {
          idemPrefix: "r7_zero",
          startEntryIndex: 0,
          overlay: createSpineShadowBatchOverlay(),
        });
        let emptyCopyErr: unknown;
        try {
          mirror.commitPretranslatedBatch([...z.commands], { mirroredEntries: 0, ignoredEntries: 1 });
        } catch (err) {
          emptyCopyErr = err;
        }
        expect(emptyCopyErr).toBeInstanceOf(SpineError);
        expect((emptyCopyErr as SpineError).status).toBe(400);
        expect((emptyCopyErr as SpineError).code).toBe("invalid_command");
        expect(kernel.reader.getShadowWatermark("r7_zero")).toBeNull();

        // Committing z with z persists watermark 1 cleanly.
        mirror.commitPretranslatedBatch(z.commands, z);
        expect(kernel.reader.getShadowWatermark("r7_zero")).toBe(1);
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
});

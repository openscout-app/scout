import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrokerJournalEntry } from "../broker-journal.js";
import { encodeJournalEntries, encodeJournalGeneration } from "../broker-journal-framing.js";
import { openRuntimeSqliteDatabase } from "../sqlite-adapter.js";
import {
  applyEntriesToLegacyState,
  createEmptyLegacyReplayState,
  formatReplayScorecard,
  openSpineKernel,
  runSpineReplay,
  SPINE_INLINE_BODY_LIMIT_BYTES,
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
      expect(report.counts.members!.matched).toBe(1);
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
    } finally {
      kernel.close();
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

    // Create a minimal legacy SQLite file and verify replay never mutates its mtime/size.
    const legacyDb = openRuntimeSqliteDatabase(legacyDbPath, { create: true });
    legacyDb.exec("CREATE TABLE legacy_meta (id INTEGER PRIMARY KEY); INSERT INTO legacy_meta VALUES (1);");
    legacyDb.close?.();
    const beforeStat = statSync(legacyDbPath);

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

    expect(scorecard.verification.ok).toBe(true);
    expect(scorecard.verification.divergences).toEqual([]);
    expect(scorecard.verification.counts.messages!.retainedHistorical).toBe(1);
    expect(scorecard.explainAudit.passed).toBe(true);
    expect(scorecard.explainAudit.fullTableScans).toBe(0);
    expect(scorecard.endpointGcDryRun.totalEndpoints).toBe(2);
    expect(scorecard.endpointGcDryRun.expiredLeases).toBe(1);
    expect(scorecard.diskBytes.spineBlobsBytes).toBeGreaterThan(SPINE_INLINE_BODY_LIMIT_BYTES);
    expect(scorecard.hottestConversationId).toBe("conv_main");

    const formatted = formatReplayScorecard(scorecard);
    expect(formatted).toContain("Legacy vs Spine Replay Scorecard");
    expect(formatted).toContain("Hash verification: PASS");
    expect(formatted).toContain("EXPLAIN QUERY PLAN audit: PASS");
  });
});

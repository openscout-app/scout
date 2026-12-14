import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import * as fs from "node:fs";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrokerJournalEntry } from "../broker-journal.js";
import {
  encodeJournalEntries,
  JOURNAL_BATCH_KIND,
  JOURNAL_FRAME_LIMITS,
  JournalFrameLimitError,
  UnsupportedJournalFrameError,
} from "../broker-journal-framing.js";
import { BrokerStartupTrafficGate } from "../broker-startup-traffic-gate.js";
import { createSpineClient } from "../../../client/src/index.js";
import {
  canonicalizeSpineGateTarget,
  createSpineDaemonBridge,
  resolveMountedSpinePath,
  resolveSpineMode,
  SpineJournalReconcileError,
  type SpineDaemonBridge,
} from "./daemon-bridge.js";
import { openSpineKernel, SpineReaderPool, SpineWriter } from "./index.js";

const tempDirs: string[] = [];
const openBridges: SpineDaemonBridge[] = [];
const openServers: Server[] = [];

function makeTempDir(prefix = "scout-spine-bridge-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function mountOnNodeHttp(
  bridge: SpineDaemonBridge,
  fallback?: (pathname: string) => { status: number; body: unknown },
): Promise<{ baseUrl: string; server: Server; fallbackHits: string[] }> {
  const fallbackHits: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      if (await bridge.handleNodeRequest(req, res)) return;
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      fallbackHits.push(`${req.method ?? "GET"} ${pathname}`);
      const reply = fallback?.(pathname) ?? { status: 200, body: { legacy: true, pathname } };
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    })();
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
  return { baseUrl: `http://127.0.0.1:${addr.port}`, server, fallbackHits };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (openBridges.length > 0) {
    openBridges.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Spine daemon bridge (OPENSCOUT_SPINE_MODE=off|shadow|primary)", () => {
  test("resolveSpineMode defaults to primary and supports explicit off/shadow/primary", async () => {
    expect(resolveSpineMode({})).toBe("primary");
    expect(resolveSpineMode({ OPENSCOUT_SPINE_MODE: "" })).toBe("primary");
    expect(resolveSpineMode({ OPENSCOUT_SPINE_MODE: "off" })).toBe("off");
    expect(resolveSpineMode({ OPENSCOUT_SPINE_MODE: "shadow" })).toBe("shadow");
    expect(resolveSpineMode({ OPENSCOUT_SPINE_MODE: "PRIMARY" })).toBe("primary");
    expect(() => resolveSpineMode({ OPENSCOUT_SPINE_MODE: "bogus" })).toThrow(/Invalid OPENSCOUT_SPINE_MODE/);

    const dir = makeTempDir();
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_off",
      env: { OPENSCOUT_SPINE_MODE: "off" },
    });
    expect(bridge).toBeNull();
  });

  test("shadow mode mirrors committed journal entries, mounts read-only routes without colliding with legacy paths", async () => {
    const dir = makeTempDir();
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_shadow",
      mode: "shadow",
    });
    expect(bridge).not.toBeNull();
    openBridges.push(bridge!);

    // Route collision matrix verification (canonical singular paths + /v1/nodes; legacy plural paths untouched).
    expect(resolveMountedSpinePath("/v1/messages", "shadow")).toBeNull();
    expect(resolveMountedSpinePath("/v1/flights", "shadow")).toBeNull();
    expect(resolveMountedSpinePath("/v1/message", "shadow")).toBeNull();
    expect(resolveMountedSpinePath("/v1/commands", "shadow")).toBeNull();
    expect(resolveMountedSpinePath("/v1/head", "shadow")).toEqual({ kind: "spine", rewrittenPath: "/v1/head" });
    expect(resolveMountedSpinePath("/v1/changes", "shadow")).toEqual({ kind: "spine", rewrittenPath: "/v1/changes" });
    expect(resolveMountedSpinePath("/v1/changes/stream", "shadow")).toEqual({ kind: "spine", rewrittenPath: "/v1/changes/stream" });
    expect(resolveMountedSpinePath("/spine/v1/message", "shadow")).toEqual({ kind: "spine", rewrittenPath: "/v1/message" });
    expect(resolveMountedSpinePath("/v1/spine/message", "shadow")).toEqual({ kind: "spine", rewrittenPath: "/v1/message" });

    const { baseUrl, fallbackHits } = await mountOnNodeHttp(bridge!);

    // Legacy colliding routes fall through untouched.
    const legacyRes = await fetch(`${baseUrl}/v1/messages`);
    expect(legacyRes.status).toBe(200);
    expect(await legacyRes.json()).toEqual({ legacy: true, pathname: "/v1/messages" });
    expect(fallbackHits).toContain("GET /v1/messages");

    // Mirror a legacy journal batch as broker-daemon's durableStore.eventPublisher does.
    const entries: BrokerJournalEntry[] = [
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv_shadow_1",
          kind: "channel",
          title: "Shadow Room",
          visibility: "workspace",
          shareMode: "local",
          authorityNodeId: "node_shadow",
          participantIds: ["operator", "worker"],
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg_shadow_1",
          conversationId: "conv_shadow_1",
          actorId: "operator",
          originNodeId: "node_shadow",
          class: "agent",
          body: "hello from legacy journal",
          visibility: "workspace",
          policy: "durable",
          createdAt: 1700000000000,
        },
      },
    ];
    bridge!.notifyCommitted(entries);

    // Read via @openscout/client pointed at `/spine` prefix AND via top-level `/v1/head` + `/v1/spine/...`.
    // conversation.upsert emits 1 conversation.put + 2 member.put commands ("operator", "worker"), plus 1 message.post = seq 4.
    const client = createSpineClient({ baseUrl: `${baseUrl}/spine` });
    const head = await client.head();
    expect(head.head.seq).toBe(4);
    expect(head.head.nodeId).toBe("node_shadow");

    const listed = await client.list<{ id: string; body: string }>("message", {
      filter: { conversationId: "conv_shadow_1" },
    });
    expect(listed.items.map((m) => m.id)).toEqual(["msg_shadow_1"]);
    expect(listed.items[0]!.body).toBe("hello from legacy journal");

    const directHead = await fetch(`${baseUrl}/v1/head`);
    expect(directHead.status).toBe(200);
    expect(((await directHead.json()) as { seq: number }).seq).toBe(4);

    const prefixedGet = await fetch(`${baseUrl}/v1/spine/message/msg_shadow_1`);
    expect(prefixedGet.status).toBe(200);
    expect(((await prefixedGet.json()) as { record: { body: string } }).record.body).toBe("hello from legacy journal");

    // Shadow mode refuses direct writes with 405 read_only_shadow.
    const writeRes = await fetch(`${baseUrl}/spine/v1/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "node.put", idem: "shadow_reject_1", record: { id: "n1", meshId: "m", name: "N", advertiseScope: "local" } }),
    });
    expect(writeRes.status).toBe(405);
    expect(((await writeRes.json()) as { error: string }).error).toBe("read_only_shadow");

    // Status endpoint reports shadow stats cleanly.
    const statusRes = await fetch(`${baseUrl}/v1/spine/status`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      mode: string;
      head: { seq: number };
      shadow: { mirroredEntries: number; errorCount: number };
    };
    expect(statusJson.mode).toBe("shadow");
    expect(statusJson.head.seq).toBe(4);
    expect(statusJson.shadow.mirroredEntries).toBe(2);
    expect(statusJson.shadow.errorCount).toBe(0);
  });

  test("primary mode runs one-shot journal auto-migration on first boot, skips on restart, serves full R1-R5 + W1, and runs endpoint GC", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    const seedEntries: BrokerJournalEntry[] = [
      {
        kind: "actor.upsert",
        actor: { id: "op_1", kind: "person", displayName: "Operator" },
      },
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv_mig_1",
          kind: "direct",
          title: "Migrated DM",
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node_primary",
          participantIds: ["op_1"],
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg_mig_1",
          conversationId: "conv_mig_1",
          actorId: "op_1",
          originNodeId: "node_primary",
          class: "agent",
          body: "migrated once",
          visibility: "private",
          policy: "durable",
          createdAt: 1700000001000,
        },
      },
    ];
    writeFileSync(journalPath, encodeJournalEntries(seedEntries), "utf8");

    // First boot: auto-migrates from broker-journal.jsonl.
    const bridge1 = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_primary",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    expect(bridge1).not.toBeNull();
    expect(bridge1!.migration.attempted).toBe(true);
    expect(bridge1!.migration.migrated).toBe(true);
    expect(bridge1!.migration.journalEntriesDecoded).toBe(3);
    // actor.put + conversation.put + member.put("op_1") + message.post = seq 4.
    expect(bridge1!.migration.resultingSeq).toBe(4);

    const { baseUrl, server, fallbackHits } = await mountOnNodeHttp(bridge1!);
    const client = createSpineClient({ baseUrl });

    const migratedMsg = await client.get<{ id: string; body: string }>("message", "msg_mig_1");
    expect(migratedMsg.record.body).toBe("migrated once");

    // Submit a live write via @openscout/client POST /v1/commands + an expired endpoint.
    const liveWrite = await client.command<{ id: string }>({
      operation: "endpoint.put",
      idem: "ep_expired_1",
      payload: {
        id: "ep_old",
        actorId: "op_1",
        nodeId: "node_primary",
        transport: "structured",
        state: "active",
        leaseUntil: 1000,
      },
    });
    expect(liveWrite.seq).toBe(5);

    // Non-spine route still falls through to legacy router.
    const nonSpine = await fetch(`${baseUrl}/health`);
    expect(nonSpine.status).toBe(200);
    expect(fallbackHits).toContain("GET /health");

    // Endpoint GC deletes expired endpoint and logs deletion seq.
    const gc = bridge1!.runEndpointGc(2000);
    expect(gc.deleted).toBe(1);
    expect(gc.deletedIds).toEqual(["ep_old"]);
    expect(bridge1!.status().endpointGc.deletedTotal).toBe(1);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    openServers.pop();
    bridge1!.close();

    // Second boot: spine.sqlite already has status=complete, so one-shot migration does NOT re-run.
    const bridge2 = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_primary",
      mode: "primary",
      endpointGcIntervalMs: 50,
    });
    expect(bridge2).not.toBeNull();
    openBridges.push(bridge2!);
    expect(bridge2!.migration.attempted).toBe(false);
    expect(bridge2!.migration.migrated).toBe(false);
    expect(bridge2!.migration.status).toBe("complete");
    expect(bridge2!.kernel.reader.head().seq).toBe(6);
    expect(bridge2!.status().endpointGc.enabled).toBe(true);
  });

  test("B1: interrupted primary migration checkpoints after 256 records, fails closed on oversized frame, and resumes actor 257 after journal repair", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    const actorEntry = (idx: number): BrokerJournalEntry => ({
      kind: "actor.upsert",
      actor: { id: `actor_${idx}`, kind: "agent", displayName: `Actor ${idx}` },
    });

    const first256Lines = Array.from({ length: 256 }, (_, i) => encodeJournalEntries([actorEntry(i + 1)])).join("");
    const oversizedLine = `${"x".repeat(JOURNAL_FRAME_LIMITS.bytes + 64)}\n`;
    const actor257Line = encodeJournalEntries([actorEntry(257)]);

    // Write 256 valid actors + oversized frame + actor 257.
    writeFileSync(journalPath, first256Lines + oversizedLine + actor257Line, "utf8");

    // Boot 1: commits first 256 batch atomically with status=in_progress, then fails closed on oversized frame.
    let firstBootErr: unknown;
    try {
      await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: "node_b1",
        mode: "primary",
        endpointGcIntervalMs: 0,
      });
    } catch (err) {
      firstBootErr = err;
    }
    expect(firstBootErr).toBeInstanceOf(JournalFrameLimitError);

    // Inspect persisted DB directly: 256 committed, status is strictly in_progress (never misclassified as complete).
    const probe = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_b1" });
    try {
      expect(probe.reader.head().seq).toBe(256);
      const syncJson = probe.writer.getJournalSyncJson();
      expect(syncJson).not.toBeNull();
      const parsed = JSON.parse(syncJson!) as { status: string; byteOffset: number; entryIndex: number };
      expect(parsed.status).toBe("in_progress");
      expect(parsed.byteOffset).toBe(Buffer.byteLength(first256Lines, "utf8"));
      expect(parsed.entryIndex).toBe(256);
      expect(probe.reader.get("actor", "actor_257").record).toBeNull();
    } finally {
      probe.close();
    }

    // Repair journal: keep lines 1..256 intact and remove oversized frame so actor 257 follows.
    writeFileSync(journalPath, first256Lines + actor257Line, "utf8");

    // Boot 2: resumes from persisted byteOffset, migrates actor 257, and marks status=complete.
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_b1",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge!);
    expect(bridge!.migration.attempted).toBe(true);
    expect(bridge!.migration.migrated).toBe(true);
    expect(bridge!.migration.status).toBe("complete");
    expect(bridge!.migration.journalEntriesDecoded).toBe(1);
    expect(bridge!.kernel.reader.head().seq).toBe(257);
    expect(bridge!.kernel.reader.get("actor", "actor_257").record?.displayName).toBe("Actor 257");
  });

  test("B2: shadow catches up missed entries across restart, recovers after mirror error, and shadow->primary promotion catches up or refuses truncation/mismatch", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    const actorA: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "a_1", kind: "person", displayName: "A1" } };
    const actorB: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "a_2", kind: "person", displayName: "A2" } };
    const actorC: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "a_3", kind: "person", displayName: "A3" } };
    const actorD: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "a_4", kind: "person", displayName: "A4" } };

    // (a) Boot shadow with actor A -> close -> append actor B -> reopen shadow -> actor B caught up!
    writeFileSync(journalPath, encodeJournalEntries([actorA]), "utf8");
    const s1 = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_b2",
      mode: "shadow",
    });
    expect(s1!.kernel.reader.get("actor", "a_1").record?.displayName).toBe("A1");
    expect(s1!.status().journalSync?.status).toBe("in_progress");
    s1!.close();

    appendFileSync(journalPath, encodeJournalEntries([actorB]), "utf8");

    const s2 = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_b2",
      mode: "shadow",
    });
    expect(s2!.kernel.reader.get("actor", "a_2").record?.displayName).toBe("A2");
    expect(s2!.kernel.reader.head().seq).toBe(2);

    // (b) Transient mirror error during notifyCommitted -> next commit reconciles BOTH missed B2-C and D!
    appendFileSync(journalPath, encodeJournalEntries([actorC]), "utf8");
    const origCommitBatch = s2!.kernel.writer.commitBatch.bind(s2!.kernel.writer);
    let failOnce = true;
    (s2!.kernel.writer as { commitBatch: typeof s2.kernel.writer.commitBatch }).commitBatch = (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("simulated transient sqlite lock");
      }
      return origCommitBatch(...args);
    };

    // notifyCommitted never throws to caller, records error + reconcileNeeded=true, and leaves byteOffset intact.
    s2!.notifyCommitted([actorC]);
    expect(s2!.status().shadow?.errorCount).toBe(1);
    expect(s2!.status().shadow?.reconcileNeeded).toBe(true);
    expect(s2!.kernel.reader.get("actor", "a_3").record).toBeNull();

    // Next committed batch appends actor D and triggers notifyCommitted -> catches up BOTH actor C and actor D!
    appendFileSync(journalPath, encodeJournalEntries([actorD]), "utf8");
    s2!.notifyCommitted([actorD]);
    expect(s2!.status().shadow?.reconcileNeeded).toBe(false);
    expect(s2!.kernel.reader.get("actor", "a_3").record?.displayName).toBe("A3");
    expect(s2!.kernel.reader.get("actor", "a_4").record?.displayName).toBe("A4");
    s2!.close();

    // (c1) Promoting shadow DB to primary catches up tail entries appended while down and marks complete.
    const actorE: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "a_5", kind: "person", displayName: "A5" } };
    appendFileSync(journalPath, encodeJournalEntries([actorE]), "utf8");
    const promoted = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_b2",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(promoted!);
    expect(promoted!.migration.status).toBe("complete");
    expect(promoted!.kernel.reader.get("actor", "a_5").record?.displayName).toBe("A5");

    // (c2) Promoting shadow DB refuses journal truncation AND generation/prefix mismatch.
    const truncDir = makeTempDir();
    const truncJournal = join(truncDir, "broker-journal.jsonl");
    writeFileSync(truncJournal, encodeJournalEntries([actorA]) + encodeJournalEntries([actorB]), "utf8");
    const sTrunc = await createSpineDaemonBridge({ controlHome: truncDir, journalPath: truncJournal, nodeId: "node_b2t", mode: "shadow" });
    sTrunc!.close();
    // Truncate journal below persisted byteOffset.
    writeFileSync(truncJournal, encodeJournalEntries([actorA]), "utf8");
    await expect(
      createSpineDaemonBridge({ controlHome: truncDir, journalPath: truncJournal, nodeId: "node_b2t", mode: "primary", endpointGcIntervalMs: 0 }),
    ).rejects.toThrow(SpineJournalReconcileError);

    // Replace journal with different prefix of greater length -> generation mismatch!
    const altActor: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "different_prefix", kind: "person", displayName: "Different Prefix Actor Name" } };
    writeFileSync(truncJournal, encodeJournalEntries([altActor]) + encodeJournalEntries([actorB]) + encodeJournalEntries([actorC]), "utf8");
    let mismatchErr: unknown;
    try {
      await createSpineDaemonBridge({ controlHome: truncDir, journalPath: truncJournal, nodeId: "node_b2t", mode: "primary", endpointGcIntervalMs: 0 });
    } catch (err) {
      mismatchErr = err;
    }
    expect(mismatchErr).toBeInstanceOf(SpineJournalReconcileError);
    expect((mismatchErr as SpineJournalReconcileError).code).toBe("journal_generation_mismatch");
  });

  test("B3: validates malformed logical entries without TypeError, separates commit errors from malformed counts, and closes kernel on init failure", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    const validA: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "ok_1", kind: "agent", displayName: "Valid 1" } };
    const validB: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "ok_2", kind: "agent", displayName: "Valid 2" } };
    const malformedLogical1 = `${JSON.stringify({ kind: "actor.upsert" })}\n`;
    const malformedLogical2 = `${JSON.stringify({ kind: "message.record", message: { id: "m_bad" } })}\n`;
    const malformedJson = "{not valid json\n";

    writeFileSync(
      journalPath,
      encodeJournalEntries([validA]) + malformedLogical1 + malformedLogical2 + malformedJson + encodeJournalEntries([validB]),
      "utf8",
    );

    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_b3",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge!);

    expect(bridge!.migration.status).toBe("complete");
    expect(bridge!.migration.journalEntriesDecoded).toBe(2);
    expect(bridge!.migration.malformedLinesSkipped).toBe(1);
    expect(bridge!.migration.malformedEntriesSkipped).toBe(2);
    expect(bridge!.kernel.reader.get("actor", "ok_1").record?.displayName).toBe("Valid 1");
    expect(bridge!.kernel.reader.get("actor", "ok_2").record?.displayName).toBe("Valid 2");

    // Failed init (corrupt journal_sync_json checkpoint) throws cleanly and closes kernel without leaking handles.
    const failDir = makeTempDir();
    const failDbPath = join(failDir, "spine.sqlite");
    const failJournal = join(failDir, "broker-journal.jsonl");
    writeFileSync(failJournal, encodeJournalEntries([validA]), "utf8");
    const pre = openSpineKernel({ dbPath: failDbPath, nodeId: "node_b3f" });
    pre.writer.setJournalSyncJson("{corrupt-checkpoint");
    pre.close();

    await expect(
      createSpineDaemonBridge({
        controlHome: failDir,
        journalPath: failJournal,
        nodeId: "node_b3f",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(SpineJournalReconcileError);

    // Kernel was closed cleanly on init failure (reopening + writing works cleanly without lock leaks).
    const afterFail = openSpineKernel({ dbPath: failDbPath, nodeId: "node_b3f" });
    try {
      afterFail.writer.setJournalSyncJson(null);
      expect(afterFail.reader.head().seq).toBe(0);
    } finally {
      afterFail.close();
    }

    // Commit error during final flush (immutable_conversation conflict across valid messages) fails closed
    // (never swallowed as malformedLinesSkipped) and closes kernel cleanly.
    const commitErrDir = makeTempDir();
    const commitErrJournal = join(commitErrDir, "broker-journal.jsonl");
    const msgConvA: BrokerJournalEntry = {
      kind: "message.record",
      message: {
        id: "msg_conflict_1",
        conversationId: "conv_a",
        actorId: "ok_1",
        originNodeId: "node_b3",
        class: "agent",
        body: "first conversation",
        visibility: "workspace",
        policy: "durable",
        createdAt: 1700000000000,
      },
    };
    const msgConvB: BrokerJournalEntry = {
      kind: "message.record",
      message: {
        id: "msg_conflict_1",
        conversationId: "conv_b",
        actorId: "ok_1",
        originNodeId: "node_b3",
        class: "agent",
        body: "moved conversation",
        visibility: "workspace",
        policy: "durable",
        createdAt: 1700000001000,
      },
    };
    writeFileSync(commitErrJournal, encodeJournalEntries([validA, msgConvA, msgConvB]), "utf8");
    await expect(
      createSpineDaemonBridge({
        controlHome: commitErrDir,
        journalPath: commitErrJournal,
        nodeId: "node_b3c",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/immutable_conversation|belongs to conversation/i);

    const probeCommitErr = openSpineKernel({ dbPath: join(commitErrDir, "spine.sqlite"), nodeId: "node_b3c" });
    try {
      expect(probeCommitErr.reader.head().seq).toBe(0);
      expect(probeCommitErr.writer.getJournalSyncJson()).toBeNull();
    } finally {
      probeCommitErr.close();
    }
  });

  test("B4: rejects symlinked journal, spine.sqlite, WAL/SHM sidecars, and blobs directory with 0 bytes written to target", async () => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir();

    // 1. Symlinked journal -> rejected before reading.
    const outsideJournal = join(outsideDir, "secret.jsonl");
    writeFileSync(outsideJournal, encodeJournalEntries([{ kind: "actor.upsert", actor: { id: "leak", kind: "person", displayName: "Leak" } }]), "utf8");
    const linkJournal = join(dir, "broker-journal.jsonl");
    symlinkSync(outsideJournal, linkJournal);

    await expect(
      createSpineDaemonBridge({
        controlHome: dir,
        journalPath: linkJournal,
        nodeId: "node_b4",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/symlink/i);

    // 2. Symlinked spine.sqlite -> rejected with 0 bytes written to decoy target.
    const dbDir = makeTempDir();
    const decoyDb = join(outsideDir, "decoy.sqlite");
    writeFileSync(decoyDb, "", "utf8");
    symlinkSync(decoyDb, join(dbDir, "spine.sqlite"));

    await expect(
      createSpineDaemonBridge({
        controlHome: dbDir,
        nodeId: "node_b4",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(statSync(decoyDb).size).toBe(0);

    // 3. Symlinked -wal sidecar -> rejected with 0 bytes written.
    const walDir = makeTempDir();
    const decoyWal = join(outsideDir, "decoy.wal");
    writeFileSync(decoyWal, "", "utf8");
    symlinkSync(decoyWal, join(walDir, "spine.sqlite-wal"));

    await expect(
      createSpineDaemonBridge({
        controlHome: walDir,
        nodeId: "node_b4",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(statSync(decoyWal).size).toBe(0);

    // 4. Symlinked blobs directory -> rejected before opening.
    const blobsTestDir = makeTempDir();
    symlinkSync(outsideDir, join(blobsTestDir, "blobs"));
    await expect(
      createSpineDaemonBridge({
        controlHome: blobsTestDir,
        nodeId: "node_b4",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/symlink/i);
  });

  test("B6: primary mutations on /v1/commands, /spine/v1/commands, and /v1/spine/commands obey startupTrafficGate (503 while restoring, 201 after admitMutations)", async () => {
    const dir = makeTempDir();
    const gate = new BrokerStartupTrafficGate(true);

    expect(canonicalizeSpineGateTarget("/spine/v1/commands", "primary")).toBe("/v1/commands");
    expect(canonicalizeSpineGateTarget("/v1/spine/commands", "primary")).toBe("/v1/commands");
    expect(canonicalizeSpineGateTarget("/spine/v1/status", "primary")).toBe("/v1/spine/status");

    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_b6",
      mode: "primary",
      endpointGcIntervalMs: 0,
      startupGate: gate,
    });
    openBridges.push(bridge!);

    const { baseUrl } = await mountOnNodeHttp(bridge!);

    // While restoring (mutationsAdmitted=false), ALL three command mount paths return 503 broker_restoring and seq stays 0.
    for (const cmdPath of ["/v1/commands", "/spine/v1/commands", "/v1/spine/commands"]) {
      const blocked = await fetch(`${baseUrl}${cmdPath}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "actor.put",
          idem: `blocked_${cmdPath}`,
          record: { id: "a_blocked", kind: "agent", displayName: "Blocked" },
        }),
      });
      expect(blocked.status).toBe(503);
      const body = (await blocked.json()) as { error: string; retryable: boolean };
      expect(body.error).toBe("broker_restoring");
      expect(body.retryable).toBe(true);
    }
    expect(bridge!.kernel.reader.head().seq).toBe(0);

    // Safe read-only probes (/v1/spine/status and /v1/head) remain available during restoration.
    expect((await fetch(`${baseUrl}/v1/spine/status`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/v1/head`)).status).toBe(200);

    // Once startupTrafficGate admits mutations, all three command mount paths succeed!
    gate.admitMutations();
    let idx = 0;
    for (const cmdPath of ["/v1/commands", "/spine/v1/commands", "/v1/spine/commands"]) {
      idx += 1;
      const ok = await fetch(`${baseUrl}${cmdPath}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "actor.put",
          idem: `admitted_${idx}`,
          record: { id: `a_ok_${idx}`, kind: "agent", displayName: `Admitted ${idx}` },
        }),
      });
      expect(ok.status).toBe(201);
    }
    expect(bridge!.kernel.reader.head().seq).toBe(3);

    // Percent-encoded structural route aliases never dispatch mutations.
    expect(resolveMountedSpinePath("/v1/%63ommands", "primary")).toBeNull();
    expect(resolveMountedSpinePath("/v%31/commands", "primary")).toBeNull();
  });

  test("R2-1: torn trailing UTF-8 EOF frame holds byteOffset in shadow, fails closed in primary, and imports cleanly once completed", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    const actor1: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "a_utf8_1", kind: "person", displayName: "One" } };
    const actor2: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "a_utf8_2", kind: "person", displayName: "René" } };

    const line1Buf = Buffer.from(encodeJournalEntries([actor1]), "utf8");
    const line2Buf = Buffer.from(encodeJournalEntries([actor2]), "utf8");
    // Cut line 2 right in the middle of the 2-byte UTF-8 sequence for "é" (0xc3 0xa9).
    const eLeadIdx = line2Buf.indexOf(0xc3);
    expect(eLeadIdx).toBeGreaterThan(0);
    const tornPrefix = line2Buf.subarray(0, eLeadIdx + 1);
    const remainingSuffix = line2Buf.subarray(eLeadIdx + 1);

    writeFileSync(journalPath, Buffer.concat([line1Buf, tornPrefix]));

    // 1. Shadow mode holds cleanly at line 1 boundary (does NOT advance byteOffset past torn trailing bytes).
    const shadow = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r2_1",
      mode: "shadow",
    });
    expect(shadow!.migration.tornTrailingBytes).toBe(tornPrefix.length);
    expect(shadow!.status().journalSync?.byteOffset).toBe(line1Buf.length);
    expect(shadow!.kernel.reader.get("actor", "a_utf8_1").record?.displayName).toBe("One");
    expect(shadow!.kernel.reader.get("actor", "a_utf8_2").record).toBeNull();
    shadow!.close();

    // 2. Primary mode FAILS CLOSED (never marks complete while torn trailing bytes exist).
    let primaryErr: unknown;
    try {
      await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: "node_r2_1",
        mode: "primary",
        endpointGcIntervalMs: 0,
      });
    } catch (err) {
      primaryErr = err;
    }
    expect(primaryErr).toBeInstanceOf(SpineJournalReconcileError);
    expect((primaryErr as SpineJournalReconcileError).code).toBe("torn_trailing_frame");

    // 3. Append the remaining UTF-8 bytes of actor 2 -> primary promotion imports actor 2 cleanly and marks complete!
    appendFileSync(journalPath, remainingSuffix);
    const promoted = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r2_1",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(promoted!);
    expect(promoted!.migration.status).toBe("complete");
    expect(promoted!.migration.tornTrailingBytes).toBe(0);
    expect(promoted!.kernel.reader.get("actor", "a_utf8_2").record?.displayName).toBe("René");
  });

  test("R2-2: 64 KiB fixed-block rolling continuity hash detects same-length mid-file rewrites beyond initial short prefix", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    // Start shadow on a short ~80-byte journal.
    const actor0: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "a_0", kind: "agent", displayName: "N0" } };
    writeFileSync(journalPath, encodeJournalEntries([actor0]), "utf8");
    expect(statSync(journalPath).size).toBeLessThan(120);

    const s1 = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r2_2",
      mode: "shadow",
    });
    expect(s1!.kernel.reader.head().seq).toBe(1);

    // Grow journal well past 4,096 bytes (~10 KiB) and reconcile shadow.
    const bulk: BrokerJournalEntry[] = Array.from({ length: 120 }, (_, i) => ({
      kind: "actor.upsert",
      actor: { id: `a_${i + 1}`, kind: "agent", displayName: `N${i + 1}` },
    }));
    appendFileSync(journalPath, bulk.map((e) => encodeJournalEntries([e])).join(""), "utf8");
    s1!.reconcileJournal();
    expect(statSync(journalPath).size).toBeGreaterThan(4096);
    expect(s1!.kernel.reader.head().seq).toBe(121);
    s1!.close();

    // Rewrite a single byte beyond byte 79 ("N50" -> "Q50") keeping exact file length identical, then append actor 257.
    const content = readFileSync(journalPath, "utf8");
    const idx = content.indexOf('"N50"');
    expect(idx).toBeGreaterThan(100);
    const tampered = `${content.slice(0, idx)}"Q50"${content.slice(idx + 5)}`;
    expect(Buffer.byteLength(tampered, "utf8")).toBe(Buffer.byteLength(content, "utf8"));
    const actor257: BrokerJournalEntry = { kind: "actor.upsert", actor: { id: "a_257", kind: "agent", displayName: "N257" } };
    writeFileSync(journalPath, tampered + encodeJournalEntries([actor257]), "utf8");

    // Promotion to primary MUST fail closed with journal_generation_mismatch!
    let mismatchErr: unknown;
    try {
      await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: "node_r2_2",
        mode: "primary",
        endpointGcIntervalMs: 0,
      });
    } catch (err) {
      mismatchErr = err;
    }
    expect(mismatchErr).toBeInstanceOf(SpineJournalReconcileError);
    expect((mismatchErr as SpineJournalReconcileError).code).toBe("journal_generation_mismatch");
  });

  test("R2-3: synchronous reentrant notifyCommitted() inside writer head subscriber never regresses checkpoint", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");
    writeFileSync(journalPath, "", "utf8");

    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r2_3",
      mode: "shadow",
    });
    openBridges.push(bridge!);

    const actor = (idx: number): BrokerJournalEntry => ({
      kind: "actor.upsert",
      actor: { id: `reent_${idx}`, kind: "agent", displayName: `R${idx}` },
    });

    // Write 256 actors to journal so reconcileJournal() triggers a 256-entry threshold flush.
    writeFileSync(
      journalPath,
      Array.from({ length: 256 }, (_, i) => encodeJournalEntries([actor(i + 1)])).join(""),
      "utf8",
    );

    // Subscribe to writer head notifications and synchronously append actor 257 + call notifyCommitted() mid-reconciliation!
    let triggered = false;
    const unsub = bridge!.kernel.writer.subscribeHead(() => {
      if (triggered) return;
      triggered = true;
      const a257 = actor(257);
      appendFileSync(journalPath, encodeJournalEntries([a257]), "utf8");
      bridge!.notifyCommitted([a257]);
    });

    try {
      bridge!.reconcileJournal();
    } finally {
      unsub();
    }

    expect(triggered).toBe(true);
    const sync = bridge!.status().journalSync!;
    expect(sync.entryIndex).toBe(257);
    expect(sync.byteOffset).toBe(statSync(journalPath).size);
    expect(bridge!.kernel.reader.head().seq).toBe(257);
    expect(bridge!.kernel.reader.get("actor", "reent_257").record?.displayName).toBe("R257");
  });

  test("R2-4: physical journal.batch is atomic (malformed member quarantines entire batch) and unsupported batch version fails closed", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    const batchPayload = JSON.stringify([
      { kind: "actor.upsert", actor: { id: "a_batch_partial", kind: "agent", displayName: "ShouldNotCommit" } },
      { kind: "actor.upsert" },
    ]);
    const physicalBatchLine = `${JSON.stringify({
      kind: JOURNAL_BATCH_KIND,
      version: 1,
      count: 2,
      sha256: createHash("sha256").update(batchPayload, "utf8").digest("hex"),
      payload: batchPayload,
    })}\n`;
    const standaloneValid = encodeJournalEntries([
      { kind: "actor.upsert", actor: { id: "a_standalone_ok", kind: "agent", displayName: "StandaloneOk" } },
    ]);

    writeFileSync(journalPath, physicalBatchLine + standaloneValid, "utf8");

    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r2_4",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge!);

    expect(bridge!.migration.status).toBe("complete");
    expect(bridge!.migration.journalEntriesDecoded).toBe(1);
    expect(bridge!.migration.malformedEntriesSkipped).toBe(2);
    expect(bridge!.kernel.reader.get("actor", "a_batch_partial").record).toBeNull();
    expect(bridge!.kernel.reader.get("actor", "a_standalone_ok").record?.displayName).toBe("StandaloneOk");

    // Unsupported journal.batch version MUST fail closed (never swallowed or marked complete).
    const unsupDir = makeTempDir();
    const unsupJournal = join(unsupDir, "broker-journal.jsonl");
    writeFileSync(
      unsupJournal,
      `${JSON.stringify({ kind: JOURNAL_BATCH_KIND, version: 99, count: 1, sha256: "0".repeat(64), payload: "[]" })}\n`,
      "utf8",
    );
    await expect(
      createSpineDaemonBridge({
        controlHome: unsupDir,
        journalPath: unsupJournal,
        nodeId: "node_r2_4u",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(UnsupportedJournalFrameError);
  });

  test("R2-5: invalid optional domain fields (e.g. handle: 42) are quarantined cleanly and failed opens leak 0 file descriptors", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    const badOptional = `${JSON.stringify({
      kind: "actor.upsert",
      actor: { id: "a_bad_handle", kind: "agent", displayName: "BadHandle", handle: 42 },
    })}\n`;
    const goodActor = encodeJournalEntries([
      { kind: "actor.upsert", actor: { id: "a_good", kind: "agent", displayName: "Good" } },
    ]);
    writeFileSync(journalPath, badOptional + goodActor, "utf8");

    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r2_5",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge!);
    expect(bridge!.migration.status).toBe("complete");
    expect(bridge!.migration.malformedEntriesSkipped).toBe(1);
    expect(bridge!.kernel.reader.get("actor", "a_bad_handle").record).toBeNull();
    expect(bridge!.kernel.reader.get("actor", "a_good").record?.displayName).toBe("Good");

    // 4 consecutive failed opens against a non-SQLite corrupt file must leak 0 file descriptors.
    const corruptDir = makeTempDir();
    writeFileSync(join(corruptDir, "spine.sqlite"), "not-a-valid-sqlite-database-header", "utf8");
    const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
    const countFds = () => readdirSync(fdDir).length;
    // Warm up one failed call to stabilize any one-time runtime/Bun internals, then measure 4 consecutive attempts.
    try {
      await createSpineDaemonBridge({ controlHome: corruptDir, nodeId: "node_r2_5f", mode: "primary", endpointGcIntervalMs: 0 });
    } catch {}
    const beforeFds = countFds();
    for (let i = 0; i < 4; i += 1) {
      await expect(
        createSpineDaemonBridge({ controlHome: corruptDir, nodeId: "node_r2_5f", mode: "primary", endpointGcIntervalMs: 0 }),
      ).rejects.toThrow();
    }
    const afterFds = countFds();
    expect(afterFds).toBeLessThanOrEqual(beforeFds);
  });

  test("R2-6: rejects ancestor symlinks at any depth and rejects journal/db/wal/shm/blobs FIFOs immediately without hanging", async () => {
    const root = makeTempDir();
    const realTarget = join(root, "real-target");
    mkdirSync(realTarget, { recursive: true });

    // 1. Ancestor symlink 2 levels above controlHome.
    const linkParent = join(root, "sym-ancestor");
    symlinkSync(realTarget, linkParent);
    const nestedControlHome = join(linkParent, "level1", "control-home");
    mkdirSync(nestedControlHome, { recursive: true });
    await expect(
      createSpineDaemonBridge({
        controlHome: nestedControlHome,
        nodeId: "node_r2_6",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(readdirSync(nestedControlHome)).toEqual([]);

    // 2. Ancestor symlink on external dbPath override.
    const safeHome = join(root, "safe-home");
    mkdirSync(safeHome, { recursive: true });
    const overrideDb = join(linkParent, "override", "spine.sqlite");
    mkdirSync(join(linkParent, "override"), { recursive: true });
    await expect(
      createSpineDaemonBridge({
        controlHome: safeHome,
        dbPath: overrideDb,
        nodeId: "node_r2_6",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(readdirSync(join(linkParent, "override"))).toEqual([]);

    // Helper to create a FIFO asynchronously (compliant with sync-exec fence).
    const mkfifo = async (fifoPath: string) => {
      const proc = Bun.spawn(["mkfifo", fifoPath], { stdout: "ignore", stderr: "ignore" });
      expect(await proc.exited).toBe(0);
    };

    // 3. Journal FIFO -> rejected immediately (< 500 ms), never hangs!
    const jFifoDir = makeTempDir();
    const jFifo = join(jFifoDir, "broker-journal.jsonl");
    await mkfifo(jFifo);
    const startMs = performance.now();
    await expect(
      createSpineDaemonBridge({
        controlHome: jFifoDir,
        journalPath: jFifo,
        nodeId: "node_r2_6j",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/non-regular/i);
    expect(performance.now() - startMs).toBeLessThan(500);

    // 4. DB FIFO, WAL FIFO, SHM FIFO, and blobs FIFO -> all rejected before opening.
    for (const [label, fileName] of [
      ["db", "spine.sqlite"],
      ["wal", "spine.sqlite-wal"],
      ["shm", "spine.sqlite-shm"],
      ["blobs", "blobs"],
    ] as const) {
      const fDir = makeTempDir();
      await mkfifo(join(fDir, fileName));
      await expect(
        createSpineDaemonBridge({
          controlHome: fDir,
          nodeId: `node_r2_6_${label}`,
          mode: "primary",
          endpointGcIntervalMs: 0,
        }),
      ).rejects.toThrow(/non-regular|non-directory/i);
    }
  });

  test("R3-1: in-memory continuity chain detects mid-reconciliation in-place rewrite of already-consumed bytes on promotion", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");
    writeFileSync(journalPath, "", "utf8");

    const shadow = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r3_1",
      mode: "shadow",
    });

    const actor = (idx: number, name: string): BrokerJournalEntry => ({
      kind: "actor.upsert",
      actor: { id: `r3_a_${idx}`, kind: "agent", displayName: name },
    });

    const initialLines = Array.from({ length: 256 }, (_, i) =>
      encodeJournalEntries([actor(i + 1, i === 0 ? "A_NAME" : `N_${i + 1}`)]),
    ).join("");
    writeFileSync(journalPath, initialLines, "utf8");

    // During batch 256 commit, rewrite actor 1's displayName ("A_NAME" -> "B_NAME", exact same length)
    // and append actor 257! In-memory continuity must hash the consumed "A_NAME" bytes, NOT reread "B_NAME".
    let rewrote = false;
    const unsub = shadow!.kernel.writer.subscribeHead(() => {
      if (rewrote) return;
      rewrote = true;
      const disk = readFileSync(journalPath, "utf8");
      const rewritten = disk.replace('"A_NAME"', '"B_NAME"');
      expect(Buffer.byteLength(rewritten, "utf8")).toBe(Buffer.byteLength(disk, "utf8"));
      writeFileSync(journalPath, rewritten + encodeJournalEntries([actor(257, "N_257")]), "utf8");
    });

    try {
      shadow!.reconcileJournal();
    } finally {
      unsub();
      shadow!.close();
    }
    expect(rewrote).toBe(true);

    // Primary promotion MUST detect that consumed bytes changed ("A_NAME" -> "B_NAME") and fail closed!
    let mismatchErr: unknown;
    try {
      await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: "node_r3_1",
        mode: "primary",
        endpointGcIntervalMs: 0,
      });
    } catch (err) {
      mismatchErr = err;
    }
    expect(mismatchErr).toBeInstanceOf(SpineJournalReconcileError);
    expect((mismatchErr as SpineJournalReconcileError).code).toBe("journal_generation_mismatch");
  });

  test("R3-2: mid-reconciliation journal truncation throws journal_truncated (never seals complete) and resumes cleanly after restore", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    // Build 257 exact 1,024-byte frames (263,168 bytes total; first 256 = 262,144 bytes).
    const makeFixedFrame = (idx: number): string => {
      const base: BrokerJournalEntry = {
        kind: "actor.upsert",
        actor: { id: `pad_${idx}`, kind: "agent", displayName: "" },
      };
      const emptyLen = Buffer.byteLength(encodeJournalEntries([base]), "utf8");
      const padLen = 1024 - emptyLen;
      expect(padLen).toBeGreaterThan(0);
      const padded: BrokerJournalEntry = {
        kind: "actor.upsert",
        actor: { id: `pad_${idx}`, kind: "agent", displayName: "x".repeat(padLen) },
      };
      const line = encodeJournalEntries([padded]);
      expect(Buffer.byteLength(line, "utf8")).toBe(1024);
      return line;
    };

    const first256 = Array.from({ length: 256 }, (_, i) => makeFixedFrame(i + 1)).join("");
    const frame257 = makeFixedFrame(257);
    const fullJournal = first256 + frame257;
    expect(Buffer.byteLength(first256, "utf8")).toBe(262_144);
    expect(Buffer.byteLength(fullJournal, "utf8")).toBe(263_168);
    writeFileSync(journalPath, fullJournal, "utf8");

    // Truncate journal to 262,144 bytes right after batch 256 commits during primary startup!
    const origCommitBatch = SpineWriter.prototype.commitBatch;
    let truncatedOnce = false;
    SpineWriter.prototype.commitBatch = function patchedCommitBatch(commands, opts) {
      const res = origCommitBatch.call(this, commands, opts);
      if (!truncatedOnce && commands.length === 256) {
        truncatedOnce = true;
        truncateSync(journalPath, 262_144);
      }
      return res;
    };

    let truncErr: unknown;
    try {
      await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: "node_r3_2",
        mode: "primary",
        endpointGcIntervalMs: 0,
      });
    } catch (err) {
      truncErr = err;
    } finally {
      SpineWriter.prototype.commitBatch = origCommitBatch;
    }

    expect(truncatedOnce).toBe(true);
    expect(truncErr).toBeInstanceOf(SpineJournalReconcileError);
    expect((truncErr as SpineJournalReconcileError).code).toBe("journal_truncated");

    // Verify status was NOT sealed complete.
    const probe = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_r3_2" });
    try {
      expect(probe.reader.head().seq).toBe(256);
      const sync = JSON.parse(probe.writer.getJournalSyncJson()!) as { status: string; byteOffset: number };
      expect(sync.status).toBe("in_progress");
      expect(sync.byteOffset).toBe(262_144);
    } finally {
      probe.close();
    }

    // Restore frame 257 and reopen primary -> imports all 257 and seals status=complete!
    appendFileSync(journalPath, frame257, "utf8");
    const recovered = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r3_2",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(recovered!);
    expect(recovered!.migration.status).toBe("complete");
    expect(recovered!.kernel.reader.head().seq).toBe(257);
    expect(recovered!.kernel.reader.get("actor", "pad_257").record).not.toBeNull();
  });

  test("R3-3: shared journalEntryProblem() quarantines whole physical batches with bad unprojected kinds or invalid metadata", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    const makeBatchLine = (entries: unknown[]): string => {
      const payload = JSON.stringify(entries);
      return `${JSON.stringify({
        kind: JOURNAL_BATCH_KIND,
        version: 1,
        count: entries.length,
        sha256: createHash("sha256").update(payload, "utf8").digest("hex"),
        payload,
      })}\n`;
    };

    const badBatch1 = makeBatchLine([
      { kind: "actor.upsert", actor: { id: "a_iso_1", kind: "agent", displayName: "Iso1" } },
      { kind: "binding.upsert" },
    ]);
    const badBatch2 = makeBatchLine([
      { kind: "actor.upsert", actor: { id: "a_iso_2", kind: "agent", displayName: "Iso2" } },
      { kind: "invocation.dispatch_job.record" },
    ]);
    const badBatch3 = makeBatchLine([
      { kind: "actor.upsert", actor: { id: "a_iso_3", kind: "agent", displayName: "Iso3" } },
      { kind: "actor.upsert", actor: { id: "a_bad_meta", kind: "agent", displayName: "BadMeta", metadata: 42 } },
    ]);
    const goodStandalone = encodeJournalEntries([
      { kind: "actor.upsert", actor: { id: "a_clean_only", kind: "agent", displayName: "CleanOnly" } },
    ]);

    writeFileSync(journalPath, badBatch1 + badBatch2 + badBatch3 + goodStandalone, "utf8");

    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r3_3",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge!);

    expect(bridge!.migration.status).toBe("complete");
    expect(bridge!.migration.journalEntriesDecoded).toBe(1);
    expect(bridge!.migration.malformedEntriesSkipped).toBe(6);
    expect(bridge!.kernel.reader.get("actor", "a_iso_1").record).toBeNull();
    expect(bridge!.kernel.reader.get("actor", "a_iso_2").record).toBeNull();
    expect(bridge!.kernel.reader.get("actor", "a_iso_3").record).toBeNull();
    expect(bridge!.kernel.reader.get("actor", "a_clean_only").record?.displayName).toBe("CleanOnly");
  });

  test("R3-4: validateSpineCommand() parity quarantines flight.record with invalid optional nextMoveOwner: 42 without aborting migration", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    const badFlightLine = `${JSON.stringify({
      kind: "flight.record",
      flight: {
        id: "flt_bad_nmo",
        invocationId: "inv_1",
        requesterId: "op_1",
        targetAgentId: "ag_1",
        state: "running",
        nextMoveOwner: 42,
      },
    })}\n`;
    const goodActor = encodeJournalEntries([
      { kind: "actor.upsert", actor: { id: "a_after_flt", kind: "agent", displayName: "AfterFlight" } },
    ]);

    writeFileSync(journalPath, badFlightLine + goodActor, "utf8");

    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r3_4",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge!);

    expect(bridge!.migration.status).toBe("complete");
    expect(bridge!.migration.malformedEntriesSkipped).toBe(1);
    expect(bridge!.kernel.reader.get("flight", "flt_bad_nmo").record).toBeNull();
    expect(bridge!.kernel.reader.get("actor", "a_after_flt").record?.displayName).toBe("AfterFlight");
  });

  test("R3-5: rejects raw .. path traversal before lexical resolve across dbPath, journalPath, and blobsDir with 0 bytes written to decoy", async () => {
    const root = makeTempDir();
    const control = join(root, "control");
    const decoy = join(root, "decoy");
    const decoyChild = join(decoy, "child");
    mkdirSync(control, { recursive: true });
    mkdirSync(decoyChild, { recursive: true });
    symlinkSync(decoyChild, join(control, "link"));

    // 1. dbPath with raw `..` through symlink: control/link/../other.sqlite -> would escape to decoy/other.sqlite!
    const traversalDb = `${control}/link/../other.sqlite`;
    await expect(
      createSpineDaemonBridge({
        controlHome: control,
        dbPath: traversalDb,
        nodeId: "node_r3_5",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/Path traversal/i);
    expect(existsSync(join(decoy, "other.sqlite"))).toBe(false);

    // 2. journalPath with raw `..`.
    const traversalJournal = `${control}/link/../broker-journal.jsonl`;
    await expect(
      createSpineDaemonBridge({
        controlHome: control,
        journalPath: traversalJournal,
        nodeId: "node_r3_5j",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/Path traversal/i);

    // 3. blobsDir with raw `..`.
    const traversalBlobs = `${control}/link/../blobs`;
    await expect(
      createSpineDaemonBridge({
        controlHome: control,
        blobsDir: traversalBlobs,
        nodeId: "node_r3_5b",
        mode: "primary",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/Path traversal/i);
  });

  test("R4-B1a & R4-B1b: direct primary seal fails closed on mid-migration in-place rewrite or atomic inode swap", async () => {
    const actor = (idx: number, name: string): BrokerJournalEntry => ({
      kind: "actor.upsert",
      actor: { id: `r4_b1_${idx}`, kind: "agent", displayName: name },
    });

    const build257 = () => Array.from({ length: 257 }, (_, i) =>
      encodeJournalEntries([actor(i + 1, i === 0 ? "A_NAME" : `N_${i + 1}`)]),
    ).join("");

    // R4-B1a: in-place rewrite of actor 1 ("A_NAME" -> "B_NAME", same length) + append actor 258 after batch 256.
    {
      const dir = makeTempDir();
      const journalPath = join(dir, "broker-journal.jsonl");
      writeFileSync(journalPath, build257(), "utf8");

      const origCommitBatch = SpineWriter.prototype.commitBatch;
      let mutated = false;
      SpineWriter.prototype.commitBatch = function patched(commands, opts) {
        const res = origCommitBatch.call(this, commands, opts);
        if (!mutated && commands.length === 256) {
          mutated = true;
          const disk = readFileSync(journalPath, "utf8");
          const rewritten = disk.replace('"A_NAME"', '"B_NAME"');
          expect(Buffer.byteLength(rewritten, "utf8")).toBe(Buffer.byteLength(disk, "utf8"));
          writeFileSync(journalPath, rewritten + encodeJournalEntries([actor(258, "N_258")]), "utf8");
        }
        return res;
      };

      let err: unknown;
      try {
        await createSpineDaemonBridge({
          controlHome: dir,
          journalPath,
          nodeId: "node_r4_b1a",
          mode: "primary",
          endpointGcIntervalMs: 0,
        });
      } catch (caught) {
        err = caught;
      } finally {
        SpineWriter.prototype.commitBatch = origCommitBatch;
      }

      expect(mutated).toBe(true);
      expect(err).toBeInstanceOf(SpineJournalReconcileError);
      expect((err as SpineJournalReconcileError).code).toBe("journal_generation_mismatch");

      const probe = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_r4_b1a" });
      try {
        const sync = JSON.parse(probe.writer.getJournalSyncJson()!) as { status: string };
        expect(sync.status).toBe("in_progress");
      } finally {
        probe.close();
      }
    }

    // R4-B1b: atomic rename/inode swap after batch 256 (even with identical prefix bytes + actor 258).
    {
      const dir = makeTempDir();
      const journalPath = join(dir, "broker-journal.jsonl");
      const content = build257();
      writeFileSync(journalPath, content, "utf8");

      const origCommitBatch = SpineWriter.prototype.commitBatch;
      let swapped = false;
      SpineWriter.prototype.commitBatch = function patched(commands, opts) {
        const res = origCommitBatch.call(this, commands, opts);
        if (!swapped && commands.length === 256) {
          swapped = true;
          const replacement = join(dir, "broker-journal.replacement.jsonl");
          writeFileSync(replacement, content + encodeJournalEntries([actor(258, "N_258")]), "utf8");
          renameSync(replacement, journalPath);
        }
        return res;
      };

      let err: unknown;
      try {
        await createSpineDaemonBridge({
          controlHome: dir,
          journalPath,
          nodeId: "node_r4_b1b",
          mode: "primary",
          endpointGcIntervalMs: 0,
        });
      } catch (caught) {
        err = caught;
      } finally {
        SpineWriter.prototype.commitBatch = origCommitBatch;
      }

      expect(swapped).toBe(true);
      expect(err).toBeInstanceOf(SpineJournalReconcileError);
      expect((err as SpineJournalReconcileError).code).toBe("journal_generation_mismatch");

      const probe = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_r4_b1b" });
      try {
        const sync = JSON.parse(probe.writer.getJournalSyncJson()!) as { status: string };
        expect(sync.status).toBe("in_progress");
      } finally {
        probe.close();
      }
    }
  });

  test("R4-B2a & R4-B2b: atomic pre-seal check drains concurrent appends before sealing and fails closed on last-moment truncation", async () => {
    const makeFixed1024Frame = (idx: number): string => {
      const base: BrokerJournalEntry = {
        kind: "actor.upsert",
        actor: { id: `r4_b2_${idx}`, kind: "agent", displayName: "" },
      };
      const padLen = 1024 - Buffer.byteLength(encodeJournalEntries([base]), "utf8");
      const line = encodeJournalEntries([{
        kind: "actor.upsert",
        actor: { id: `r4_b2_${idx}`, kind: "agent", displayName: "p".repeat(padLen) },
      }]);
      expect(Buffer.byteLength(line, "utf8")).toBe(1024);
      return line;
    };

    // R4-B2a: append frame 2 right before the final seal commitBatch() executes -> drained & imported!
    {
      const dir = makeTempDir();
      const journalPath = join(dir, "broker-journal.jsonl");
      const frame1 = makeFixed1024Frame(1);
      const frame2 = makeFixed1024Frame(2);
      writeFileSync(journalPath, frame1, "utf8");

      const origCommitBatch = SpineWriter.prototype.commitBatch;
      let appended = false;
      SpineWriter.prototype.commitBatch = function patched(commands, opts) {
        if (!appended && opts?.journalSyncJson && JSON.parse(opts.journalSyncJson).status === "complete") {
          appended = true;
          appendFileSync(journalPath, frame2, "utf8");
        }
        return origCommitBatch.call(this, commands, opts);
      };

      let bridge: SpineDaemonBridge | null = null;
      try {
        bridge = await createSpineDaemonBridge({
          controlHome: dir,
          journalPath,
          nodeId: "node_r4_b2a",
          mode: "primary",
          endpointGcIntervalMs: 0,
        });
      } finally {
        SpineWriter.prototype.commitBatch = origCommitBatch;
      }

      openBridges.push(bridge!);
      expect(appended).toBe(true);
      expect(bridge!.migration.status).toBe("complete");
      expect(bridge!.status().journalSync?.byteOffset).toBe(2048);
      expect(bridge!.kernel.reader.head().seq).toBe(2);
      expect(bridge!.kernel.reader.get("actor", "r4_b2_2").record).not.toBeNull();
    }

    // R4-B2b: truncate journal to 0 bytes right before the final seal commitBatch() executes -> fails closed!
    {
      const dir = makeTempDir();
      const journalPath = join(dir, "broker-journal.jsonl");
      writeFileSync(journalPath, makeFixed1024Frame(1), "utf8");

      const origCommitBatch = SpineWriter.prototype.commitBatch;
      let truncated = false;
      SpineWriter.prototype.commitBatch = function patched(commands, opts) {
        if (!truncated && opts?.journalSyncJson && JSON.parse(opts.journalSyncJson).status === "complete") {
          truncated = true;
          truncateSync(journalPath, 0);
        }
        return origCommitBatch.call(this, commands, opts);
      };

      let err: unknown;
      try {
        await createSpineDaemonBridge({
          controlHome: dir,
          journalPath,
          nodeId: "node_r4_b2b",
          mode: "primary",
          endpointGcIntervalMs: 0,
        });
      } catch (caught) {
        err = caught;
      } finally {
        SpineWriter.prototype.commitBatch = origCommitBatch;
      }

      expect(truncated).toBe(true);
      expect(err).toBeInstanceOf(SpineJournalReconcileError);
      expect((err as SpineJournalReconcileError).code).toBe("journal_truncated");

      const probe = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_r4_b2b" });
      try {
        const sync = JSON.parse(probe.writer.getJournalSyncJson()!) as { status: string };
        expect(sync.status).toBe("in_progress");
      } finally {
        probe.close();
      }
    }
  });

  test("R4-B3: single-pass child overlay sees earlier uncommitted frames and quarantines invalid delivery.status.update (1e999) without aborting", async () => {
    for (const badField of ["leaseGeneration", "nextAttemptAt"] as const) {
      const dir = makeTempDir();
      const journalPath = join(dir, "broker-journal.jsonl");

      const frame1 = encodeJournalEntries([{
        kind: "deliveries.record",
        deliveries: [{
          id: `d_r4_${badField}`,
          targetId: "w1",
          targetKind: "agent",
          policy: "durable",
          reason: "invocation",
          transport: "local_socket",
          status: "pending",
        }],
      }]);
      // Raw JSON with 1e999 parses to Infinity in JS, which fails SpineWriter finite-number validation.
      const frame2 = `{"kind":"delivery.status.update","deliveryId":"d_r4_${badField}","status":"leased","metadata":{"${badField}":1e999}}\n`;
      const frame3 = encodeJournalEntries([{
        kind: "actor.upsert",
        actor: { id: "a_r4_after", kind: "agent", displayName: "AfterBadDeliveryUpdate" },
      }]);

      writeFileSync(journalPath, frame1 + frame2 + frame3, "utf8");

      const bridge = await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: `node_r4_b3_${badField}`,
        mode: "primary",
        endpointGcIntervalMs: 0,
      });
      openBridges.push(bridge!);

      expect(bridge!.migration.status).toBe("complete");
      expect(bridge!.migration.malformedEntriesSkipped).toBe(1);
      expect(bridge!.kernel.reader.get("delivery", `d_r4_${badField}`).record?.status).toBe("pending");
      expect(bridge!.kernel.reader.get("actor", "a_r4_after").record?.displayName).toBe("AfterBadDeliveryUpdate");
    }
  });

  test("R4-B4: operational SpineReaderPool.get() error propagates without quarantining valid actor or advancing checkpoint", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");

    const frame1 = encodeJournalEntries([{
      kind: "actor.upsert",
      actor: { id: "a_r4_op_1", kind: "agent", displayName: "OpActor1" },
    }]);
    const frame2 = encodeJournalEntries([{
      kind: "actor.upsert",
      actor: { id: "a_r4_op_2", kind: "agent", displayName: "OpActor2" },
    }]);
    writeFileSync(journalPath, frame1 + frame2, "utf8");

    const origGet = SpineReaderPool.prototype.get;
    let threwOnce = false;
    SpineReaderPool.prototype.get = function patchedGet(collection, id, opts) {
      if (!threwOnce && collection === "actor" && id === "a_r4_op_1") {
        threwOnce = true;
        throw new Error("simulated operational reader failure");
      }
      return origGet.call(this, collection, id, opts);
    };

    let err: unknown;
    try {
      await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: "node_r4_b4",
        mode: "primary",
        endpointGcIntervalMs: 0,
      });
    } catch (caught) {
      err = caught;
    } finally {
      SpineReaderPool.prototype.get = origGet;
    }

    expect(threwOnce).toBe(true);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("simulated operational reader failure");

    // Verify checkpoint was NOT advanced and a_r4_op_1 was NOT quarantined.
    const probe = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_r4_b4" });
    try {
      expect(probe.reader.head().seq).toBe(0);
      expect(probe.writer.getJournalSyncJson()).toBeNull();
    } finally {
      probe.close();
    }

    // Retry without fault -> BOTH a_r4_op_1 and a_r4_op_2 are imported cleanly!
    const recovered = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_r4_b4",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(recovered!);
    expect(recovered!.migration.status).toBe("complete");
    expect(recovered!.migration.malformedEntriesSkipped).toBe(0);
    expect(recovered!.kernel.reader.head().seq).toBe(2);
    expect(recovered!.kernel.reader.get("actor", "a_r4_op_1").record?.displayName).toBe("OpActor1");
    expect(recovered!.kernel.reader.get("actor", "a_r4_op_2").record?.displayName).toBe("OpActor2");
  });

  test("R5-1a & R5-1b: post-hash stat revalidation catches appends and in-place rewrites occurring during the seal SHA-256 pass", async () => {
    const makeFixed1024Actor = (id: string, prefix: string): string => {
      const base: BrokerJournalEntry = {
        kind: "actor.upsert",
        actor: { id, kind: "agent", displayName: prefix },
      };
      const padLen = 1024 - Buffer.byteLength(encodeJournalEntries([base]), "utf8");
      const line = encodeJournalEntries([{
        kind: "actor.upsert",
        actor: { id, kind: "agent", displayName: prefix + "z".repeat(padLen) },
      }]);
      expect(Buffer.byteLength(line, "utf8")).toBe(1024);
      return line;
    };

    const hashProto = Object.getPrototypeOf(createHash("sha256")) as {
      update: (this: unknown, data: unknown, enc?: unknown) => unknown;
    };

    // R5-1a: append frame 2 *during* SHA-256 hashing inside verifySealInTx -> rolls back seal, drains frame 2, seals complete!
    {
      const dir = makeTempDir();
      const journalPath = join(dir, "broker-journal.jsonl");
      const frame1 = makeFixed1024Actor("r5_1a_1", "A_ONE_");
      const frame2 = makeFixed1024Actor("r5_1a_2", "A_TWO_");
      writeFileSync(journalPath, frame1, "utf8");

      const origCommitBatch = SpineWriter.prototype.commitBatch;
      const origHashUpdate = hashProto.update;
      let injectedDuringHash = false;

      SpineWriter.prototype.commitBatch = function patchedCommit(commands, opts) {
        const isSeal = Boolean(opts?.journalSyncJson && JSON.parse(opts.journalSyncJson).status === "complete");
        if (isSeal && !injectedDuringHash) {
          hashProto.update = function patchedUpdate(data, enc) {
            const ret = origHashUpdate.call(this, data, enc);
            if (!injectedDuringHash) {
              injectedDuringHash = true;
              appendFileSync(journalPath, frame2, "utf8");
            }
            return ret;
          };
          try {
            return origCommitBatch.call(this, commands, opts);
          } finally {
            hashProto.update = origHashUpdate;
          }
        }
        return origCommitBatch.call(this, commands, opts);
      };

      let bridge: SpineDaemonBridge | null = null;
      try {
        bridge = await createSpineDaemonBridge({
          controlHome: dir,
          journalPath,
          nodeId: "node_r5_1a",
          mode: "primary",
          endpointGcIntervalMs: 0,
        });
      } finally {
        hashProto.update = origHashUpdate;
        SpineWriter.prototype.commitBatch = origCommitBatch;
      }

      openBridges.push(bridge!);
      expect(injectedDuringHash).toBe(true);
      expect(bridge!.migration.status).toBe("complete");
      expect(bridge!.status().journalSync?.byteOffset).toBe(2048);
      expect(bridge!.kernel.reader.head().seq).toBe(2);
      expect(bridge!.kernel.reader.get("actor", "r5_1a_2").record).not.toBeNull();
    }

    // R5-1b: same-length in-place rewrite ("A_ONE_" -> "B_ONE_") *during* SHA-256 hashing inside verifySealInTx -> fails closed!
    {
      const dir = makeTempDir();
      const journalPath = join(dir, "broker-journal.jsonl");
      const frame1 = makeFixed1024Actor("r5_1b_1", "A_ONE_");
      writeFileSync(journalPath, frame1, "utf8");

      const origCommitBatch = SpineWriter.prototype.commitBatch;
      const origHashUpdate = hashProto.update;
      let rewroteDuringHash = false;

      SpineWriter.prototype.commitBatch = function patchedCommit(commands, opts) {
        const isSeal = Boolean(opts?.journalSyncJson && JSON.parse(opts.journalSyncJson).status === "complete");
        if (isSeal && !rewroteDuringHash) {
          hashProto.update = function patchedUpdate(data, enc) {
            const ret = origHashUpdate.call(this, data, enc);
            if (!rewroteDuringHash) {
              rewroteDuringHash = true;
              const rewritten = frame1.replace("A_ONE_", "B_ONE_");
              expect(Buffer.byteLength(rewritten, "utf8")).toBe(1024);
              writeFileSync(journalPath, rewritten, "utf8");
            }
            return ret;
          };
          try {
            return origCommitBatch.call(this, commands, opts);
          } finally {
            hashProto.update = origHashUpdate;
          }
        }
        return origCommitBatch.call(this, commands, opts);
      };

      let err: unknown;
      try {
        await createSpineDaemonBridge({
          controlHome: dir,
          journalPath,
          nodeId: "node_r5_1b",
          mode: "primary",
          endpointGcIntervalMs: 0,
        });
      } catch (caught) {
        err = caught;
      } finally {
        hashProto.update = origHashUpdate;
        SpineWriter.prototype.commitBatch = origCommitBatch;
      }

      expect(rewroteDuringHash).toBe(true);
      expect(err).toBeInstanceOf(SpineJournalReconcileError);
      expect((err as SpineJournalReconcileError).code).toBe("journal_generation_mismatch");

      const probe = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_r5_1b" });
      try {
        const sync = JSON.parse(probe.writer.getJournalSyncJson()!) as { status: string };
        expect(sync.status).toBe("in_progress");
      } finally {
        probe.close();
      }
    }
  });

  test("R5-2: missing-journal primary fast path routes through guarded beforeCommitInTx seal and reconciles a journal created right before commit", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");
    expect(existsSync(journalPath)).toBe(false);

    const base: BrokerJournalEntry = {
      kind: "actor.upsert",
      actor: { id: "r5_2_late", kind: "agent", displayName: "" },
    };
    const padLen = 1024 - Buffer.byteLength(encodeJournalEntries([base]), "utf8");
    const lateFrame = encodeJournalEntries([{
      kind: "actor.upsert",
      actor: { id: "r5_2_late", kind: "agent", displayName: "k".repeat(padLen) },
    }]);
    expect(Buffer.byteLength(lateFrame, "utf8")).toBe(1024);

    const origCommitBatch = SpineWriter.prototype.commitBatch;
    let createdLateJournal = false;
    SpineWriter.prototype.commitBatch = function patchedCommit(commands, opts) {
      if (!createdLateJournal && commands.length === 0 && opts?.journalSyncJson && JSON.parse(opts.journalSyncJson).status === "complete") {
        createdLateJournal = true;
        writeFileSync(journalPath, lateFrame, "utf8");
      }
      return origCommitBatch.call(this, commands, opts);
    };

    let bridge: SpineDaemonBridge | null = null;
    try {
      bridge = await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: "node_r5_2",
        mode: "primary",
        endpointGcIntervalMs: 0,
      });
    } finally {
      SpineWriter.prototype.commitBatch = origCommitBatch;
    }

    openBridges.push(bridge!);
    expect(createdLateJournal).toBe(true);
    expect(bridge!.migration.status).toBe("complete");
    expect(bridge!.status().journalSync?.byteOffset).toBe(1024);
    expect(bridge!.kernel.reader.head().seq).toBe(1);
    expect(bridge!.kernel.reader.get("actor", "r5_2_late").record).not.toBeNull();
  });

  test("R5-3: bounded seal retry ceiling terminates deterministically with journal_still_growing under continuous appends", async () => {
    const makeFrame = (idx: number): string => {
      const base: BrokerJournalEntry = {
        kind: "actor.upsert",
        actor: { id: `r5_3_${idx}`, kind: "agent", displayName: "" },
      };
      const padLen = 1024 - Buffer.byteLength(encodeJournalEntries([base]), "utf8");
      return encodeJournalEntries([{
        kind: "actor.upsert",
        actor: { id: `r5_3_${idx}`, kind: "agent", displayName: "g".repeat(padLen) },
      }]);
    };

    const runBoundedCheck = async (maxSealRetries: number | undefined, expectedSealAttempts: number) => {
      const dir = makeTempDir();
      const journalPath = join(dir, "broker-journal.jsonl");
      writeFileSync(journalPath, makeFrame(0), "utf8");

      const origCommitBatch = SpineWriter.prototype.commitBatch;
      let sealAttempts = 0;
      SpineWriter.prototype.commitBatch = function patchedCommit(commands, opts) {
        if (commands.length === 0 && opts?.journalSyncJson && JSON.parse(opts.journalSyncJson).status === "complete") {
          sealAttempts += 1;
          appendFileSync(journalPath, makeFrame(sealAttempts), "utf8");
        }
        return origCommitBatch.call(this, commands, opts);
      };

      let err: unknown;
      try {
        await createSpineDaemonBridge({
          controlHome: dir,
          journalPath,
          nodeId: `node_r5_3_${maxSealRetries ?? "default"}`,
          mode: "primary",
          endpointGcIntervalMs: 0,
          ...(maxSealRetries !== undefined ? { maxSealRetries } : {}),
        });
      } catch (caught) {
        err = caught;
      } finally {
        SpineWriter.prototype.commitBatch = origCommitBatch;
      }

      expect(err).toBeInstanceOf(SpineJournalReconcileError);
      expect((err as SpineJournalReconcileError).code).toBe("journal_still_growing");
      expect(sealAttempts).toBe(expectedSealAttempts);

      const probe = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_r5_3_probe" });
      try {
        const sync = JSON.parse(probe.writer.getJournalSyncJson()!) as { status: string };
        expect(sync.status).toBe("in_progress");
      } finally {
        probe.close();
      }
    };

    // Explicit maxSealRetries: 4 -> 5 total seal attempts (initial + 4 retries), then journal_still_growing.
    await runBoundedCheck(4, 5);
    // Default maxSealRetries (16) -> 17 total seal attempts, bounded cleanly.
    await runBoundedCheck(undefined, 17);
    // Non-finite maxSealRetries (NaN, Infinity) fall back to default 16 and cannot disable retry ceiling.
    await runBoundedCheck(Number.NaN, 17);
    await runBoundedCheck(Number.POSITIVE_INFINITY, 17);
  });

  test("R5-4: endpoint reassignment + old-owner agent.delete preserves endpoint under new owner identically within or across 256-entry batches", async () => {
    for (const prefixCount of [0, 254, 255] as const) {
      const dir = makeTempDir();
      const journalPath = join(dir, "broker-journal.jsonl");

      const prefixLines = Array.from({ length: prefixCount }, (_, i) =>
        encodeJournalEntries([{
          kind: "actor.upsert",
          actor: { id: `pad_ep_${i}`, kind: "agent", displayName: `Pad ${i}` },
        }]),
      ).join("");

      const frame1 = encodeJournalEntries([{
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep_reassigned",
          agentId: "agent_x",
          nodeId: "node_r5_4",
          transport: "local_socket",
          state: "active",
        },
      }]);
      const frame2 = encodeJournalEntries([{
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep_reassigned",
          agentId: "agent_y",
          nodeId: "node_r5_4",
          transport: "local_socket",
          state: "active",
        },
      }]);
      const frame3 = encodeJournalEntries([{
        kind: "agent.delete",
        agentId: "agent_x",
      }]);

      writeFileSync(journalPath, prefixLines + frame1 + frame2 + frame3, "utf8");

      const bridge = await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: `node_r5_4_${prefixCount}`,
        mode: "primary",
        endpointGcIntervalMs: 0,
      });
      openBridges.push(bridge!);

      expect(bridge!.migration.status).toBe("complete");
      const ep = bridge!.kernel.reader.get("endpoint", "ep_reassigned").record;
      expect(ep).not.toBeNull();
      expect(ep?.actorId).toBe("agent_y");
      expect(ep?.agentId).toBe("agent_y");
    }
  });

  test("R6-1: same-length in-place rewrite between postFdStat and postPathStat fails closed with journal_generation_mismatch", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");
    const base: BrokerJournalEntry = {
      kind: "actor.upsert",
      actor: { id: "r6_1", kind: "agent", displayName: "A_MARK_" },
    };
    const padLen = 1024 - Buffer.byteLength(encodeJournalEntries([base]), "utf8");
    const frame = encodeJournalEntries([{
      kind: "actor.upsert",
      actor: { id: "r6_1", kind: "agent", displayName: `A_MARK_${"r".repeat(padLen)}` },
    }]);
    expect(Buffer.byteLength(frame, "utf8")).toBe(1024);
    writeFileSync(journalPath, frame, "utf8");

    const origLstat = fs.lstatSync;
    let rewroteBetweenPostStats = false;
    const lstatSpy = spyOn(fs, "lstatSync").mockImplementation(((pathArg: fs.PathLike, opts?: fs.StatSyncOptions) => {
      // Trigger rewrite right when verifySealInTx calls fs.lstatSync(safeJournalPath, { bigint: true })
      // immediately AFTER postFdStat has already been captured!
      if (!rewroteBetweenPostStats && opts && (opts as { bigint?: boolean }).bigint === true && String(pathArg).endsWith("broker-journal.jsonl")) {
        rewroteBetweenPostStats = true;
        const rewritten = frame.replace("A_MARK_", "B_MARK_");
        expect(Buffer.byteLength(rewritten, "utf8")).toBe(1024);
        writeFileSync(journalPath, rewritten, "utf8");
      }
      return origLstat(pathArg, opts as never);
    }) as typeof fs.lstatSync);

    let err: unknown;
    try {
      await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: "node_r6_1",
        mode: "primary",
        endpointGcIntervalMs: 0,
      });
    } catch (caught) {
      err = caught;
    } finally {
      lstatSpy.mockRestore();
    }

    expect(rewroteBetweenPostStats).toBe(true);
    expect(err).toBeInstanceOf(SpineJournalReconcileError);
    expect((err as SpineJournalReconcileError).code).toBe("journal_generation_mismatch");

    const probe = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_r6_1" });
    try {
      const sync = JSON.parse(probe.writer.getJournalSyncJson()!) as { status: string };
      expect(sync.status).toBe("in_progress");
    } finally {
      probe.close();
    }
  });

  test("primary mode preserves legacy GET /v1/node and non-GET collection writes while routing Spine clients and mirroring live commits to SSE", async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, "broker-journal.jsonl");
    writeFileSync(
      journalPath,
      encodeJournalEntries([
        {
          kind: "node.upsert",
          node: { id: "node_primary_live", meshId: "mesh_live", name: "Primary Node", advertiseScope: "local", registeredAt: 10 },
        },
        {
          kind: "conversation.upsert",
          conversation: {
            id: "conv_live",
            kind: "channel",
            title: "Live Room",
            visibility: "workspace",
            shareMode: "local",
            authorityNodeId: "node_primary_live",
            participantIds: ["operator", "worker"],
          },
        },
      ]),
      "utf8",
    );

    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_primary_live",
      mode: "primary",
      endpointGcIntervalMs: 0,
    });
    expect(bridge).not.toBeNull();
    openBridges.push(bridge!);
    expect(bridge!.migration.status).toBe("complete");

    const { baseUrl, fallbackHits } = await mountOnNodeHttp(bridge!);
    const client = createSpineClient({ baseUrl });

    // 1. Bare GET /v1/node (even with query params) falls through to legacy broker-http-router.ts (public signed node card).
    const bareNodeRes = await fetch(`${baseUrl}/v1/node`);
    expect(bareNodeRes.status).toBe(200);
    expect(await bareNodeRes.json()).toEqual({ legacy: true, pathname: "/v1/node" });
    expect(fallbackHits).toContain("GET /v1/node");

    // 2. Spine client list("node") -> GET /v1/nodes, GET /v1/nodes?limit=10, GET /v1/node/<id>,
    //    and GET /v1/nodes/<id> all route cleanly to Spine with zero custom headers!
    const spineList = await client.list<{ id: string }>("node");
    expect(spineList.items.map((n) => n.id)).toEqual(["node_primary_live"]);

    const queryNodeRes = await fetch(`${baseUrl}/v1/nodes?limit=10`);
    expect(queryNodeRes.status).toBe(200);
    const queryNodeJson = (await queryNodeRes.json()) as { collection: string; items: Array<{ id: string }> };
    expect(queryNodeJson.collection).toBe("node");
    expect(queryNodeJson.items.map((n) => n.id)).toEqual(["node_primary_live"]);

    const pointNodeRes = await fetch(`${baseUrl}/v1/node/node_primary_live`);
    expect(pointNodeRes.status).toBe(200);
    const pointNodeJson = (await pointNodeRes.json()) as { collection: string; record: { id: string } };
    expect(pointNodeJson.collection).toBe("node");
    expect(pointNodeJson.record.id).toBe("node_primary_live");

    const prefixedNodeRes = await fetch(`${baseUrl}/spine/v1/nodes`);
    expect(prefixedNodeRes.status).toBe(200);
    const prefixedNodeJson = (await prefixedNodeRes.json()) as { collection: string; items: Array<{ id: string }> };
    expect(prefixedNodeJson.collection).toBe("node");
    expect(prefixedNodeJson.items.map((n) => n.id)).toEqual(["node_primary_live"]);

    // 3. Legacy plural broker routes (GET/POST /v1/messages, GET /v1/flights, etc.) fall through untouched.
    const legacyPostRes = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "msg_legacy_post" }),
    });
    expect(legacyPostRes.status).toBe(200);
    expect(await legacyPostRes.json()).toEqual({ legacy: true, pathname: "/v1/messages" });
    expect(fallbackHits).toContain("POST /v1/messages");

    // 4. In primary mode, notifyCommitted() mirrors live legacy writes into spine.sqlite,
    //    advances head().seq, preserves the complete checkpoint, and streams immediately over SSE!
    const seqBefore = bridge!.kernel.reader.head().seq;
    const checkpointBefore = bridge!.kernel.writer.getJournalSyncJson();

    const ac = new AbortController();
    const streamed: Array<{ collection: string; id: string; seq: number }> = [];
    const streamTask = (async () => {
      for await (const ev of client.streamChanges({ after: seqBefore, signal: ac.signal })) {
        streamed.push({ collection: ev.collection, id: ev.id, seq: ev.seq });
        if (streamed.length >= 2) {
          ac.abort();
          break;
        }
      }
    })();

    // Give SSE stream a brief tick to attach before committing live entries.
    await new Promise((resolve) => setTimeout(resolve, 25));

    bridge!.notifyCommitted([
      {
        kind: "message.record",
        message: {
          id: "msg_primary_live_1",
          conversationId: "conv_live",
          actorId: "operator",
          originNodeId: "node_primary_live",
          class: "agent",
          body: "live mirrored in primary mode",
          visibility: "workspace",
          policy: "durable",
          createdAt: 1_000,
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt_primary_live_1",
          invocationId: "inv_primary_live_1",
          requesterId: "operator",
          targetAgentId: "worker",
          state: "running",
          summary: "active work",
          startedAt: 1_001,
        },
      },
    ]);

    await streamTask;

    expect(bridge!.kernel.reader.head().seq).toBeGreaterThan(seqBefore);
    expect(bridge!.kernel.writer.getJournalSyncJson()).toBe(checkpointBefore);
    expect(bridge!.kernel.reader.get("message", "msg_primary_live_1").record?.body).toBe("live mirrored in primary mode");
    expect(bridge!.kernel.reader.get("flight", "flt_primary_live_1").record?.state).toBe("running");
    expect(streamed.map((e) => `${e.collection}:${e.id}`)).toEqual([
      "message:msg_primary_live_1",
      "flight:flt_primary_live_1",
    ]);
  });
});

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BrokerJournalEntry } from "../broker-mutations.js";
import { createInMemoryControlRuntime } from "../broker.js";
import { BrokerReadCursorStore } from "../broker-read-cursor-store.js";
import { BrokerStartupTrafficGate } from "../broker-startup-traffic-gate.js";
import { loadScoutBrokerContext } from "../scout-broker.js";
import { SpineBrokerStore } from "../spine-broker-store.js";
import { SQLiteControlPlaneStore } from "../sqlite-store.js";
import { createSpineClient } from "../../../client/src/index.js";
import {
  canonicalizeSpineGateTarget,
  createSpineDaemonBridge,
  resolveMountedSpinePath,
  type SpineDaemonBridge,
} from "./daemon-bridge.js";
import { decodeLegacyJournalLine, migrateLegacyJournalOnce } from "./legacy-migrator.js";

const tempDirs: string[] = [];
const openBridges: SpineDaemonBridge[] = [];
const openServers: Server[] = [];

function makeTempDir(prefix = "scout-spine-bridge-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function encodeLegacyEntries(entries: readonly BrokerJournalEntry[]): string {
  if (entries.length === 0) return "";
  if (entries.length === 1) return `${JSON.stringify(entries[0])}\n`;
  return `${JSON.stringify({ kind: "journal.batch.v1", entries })}\n`;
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
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("Spine daemon bridge (unconditional primary + one-shot migration)", () => {
  test("route resolution mounts canonical Spine paths and leaves broker routes untouched", () => {
    expect(resolveMountedSpinePath("/v1/head")).toEqual({ kind: "spine", rewrittenPath: "/v1/head" });
    expect(resolveMountedSpinePath("/v1/changes")).toEqual({ kind: "spine", rewrittenPath: "/v1/changes" });
    expect(resolveMountedSpinePath("/v1/changes/stream")).toEqual({ kind: "spine", rewrittenPath: "/v1/changes/stream" });
    expect(resolveMountedSpinePath("/v1/nodes")).toEqual({ kind: "spine", rewrittenPath: "/v1/nodes" });
    expect(resolveMountedSpinePath("/v1/message")).toEqual({ kind: "spine", rewrittenPath: "/v1/message" });
    expect(resolveMountedSpinePath("/v1/commands")).toEqual({ kind: "spine", rewrittenPath: "/v1/commands" });
    expect(resolveMountedSpinePath("/v1/work/board")).toBeNull();
    expect(resolveMountedSpinePath("/v1/work_event")).toBeNull();
    expect(resolveMountedSpinePath("/v1/spine/work")).toEqual({ kind: "spine", rewrittenPath: "/v1/work" });
    expect(resolveMountedSpinePath("/spine/v1/head")).toEqual({ kind: "spine", rewrittenPath: "/v1/head" });
    expect(resolveMountedSpinePath("/v1/spine/message")).toEqual({ kind: "spine", rewrittenPath: "/v1/message" });
    expect(resolveMountedSpinePath("/v1/spine/status")).toEqual({ kind: "status" });
    expect(resolveMountedSpinePath("/spine/v1/status")).toEqual({ kind: "status" });

    // Bare /v1/node stays with broker-http-router.ts (signed local NodeDefinition),
    // and plural legacy routes fall through cleanly.
    expect(resolveMountedSpinePath("/v1/node")).toBeNull();
    expect(resolveMountedSpinePath("/v1/messages")).toBeNull();
    expect(resolveMountedSpinePath("/v1/flights")).toBeNull();
    expect(resolveMountedSpinePath("/v1/snapshot")).toBeNull();

    expect(canonicalizeSpineGateTarget("/spine/v1/commands?foo=1")).toBe("/v1/commands?foo=1");
    expect(canonicalizeSpineGateTarget("/v1/spine/status")).toBe("/v1/spine/status");
    expect(canonicalizeSpineGateTarget("/v1/messages")).toBe("/v1/messages");
  });

  test("migrates legacy broker-journal.jsonl once into Spine + aux SQLite and renames to .migrated", async () => {
    const dir = makeTempDir("scout-spine-migrate-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const auxStore = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"));

    const entries: BrokerJournalEntry[] = [
      {
        kind: "node.upsert",
        node: {
          id: "node_1",
          meshId: "mesh_1",
          name: "Primary Host",
          advertiseScope: "local",
        },
      },
      {
        kind: "actor.upsert",
        actor: {
          id: "operator",
          kind: "person",
          displayName: "Operator",
          handle: "operator",
          createdAt: 1000,
        },
      },
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv_1",
          kind: "channel",
          title: "General",
          visibility: "workspace",
          shareMode: "local",
          authorityNodeId: "node_1",
          participantIds: ["operator"],
          createdAt: 1000,
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg_1",
          conversationId: "conv_1",
          actorId: "operator",
          originNodeId: "node_1",
          class: "agent",
          body: "Hello from legacy journal",
          visibility: "workspace",
          policy: "durable",
          createdAt: 1100,
        },
      },
      {
        kind: "collaboration.record",
        record: {
          id: "work_1",
          kind: "work_item",
          title: "Finish Wave 3C",
          state: "open",
          acceptanceState: "none",
          createdById: "operator",
          createdAt: 1200,
          updatedAt: 1200,
        },
      },
    ];

    const payload = [
      `${JSON.stringify({ kind: "journal.generation.v1", generationId: "gen_test_1", createdAt: 900 })}\n`,
      encodeLegacyEntries(entries.slice(0, 3)),
      "{malformed-json-line\n",
      encodeLegacyEntries(entries.slice(3)),
    ].join("");
    writeFileSync(journalPath, payload, "utf8");

    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      journalPath,
      nodeId: "node_1",
      auxStore,
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);

    try {
      expect(bridge.mode).toBe("primary");
      expect(bridge.migration.status).toBe("ok");
      expect(bridge.migration.error).toBeNull();
      expect(bridge.migrationReport).toEqual(bridge.migration);
      expect(bridge.migrationError).toBeNull();
      expect(bridge.migration.attempted).toBe(true);
      expect(bridge.migration.migrated).toBe(true);
      expect(bridge.migration.entriesDecoded).toBe(5);
      expect(bridge.migration.auxEntriesApplied).toBe(1);
      expect(bridge.migration.malformedLinesSkipped).toBe(1);
      expect(bridge.migration.renamedTo).toBe(`${journalPath}.migrated`);
      expect(existsSync(journalPath)).toBe(false);
      expect(existsSync(`${journalPath}.migrated`)).toBe(true);

      // Verify Spine collections received all core records.
      expect(bridge.kernel.reader.get("node", "node_1").record?.name).toBe("Primary Host");
      expect(bridge.kernel.reader.get("conversation", "conv_1").record?.title).toBe("General");
      expect(bridge.kernel.reader.get("message", "msg_1").record?.body).toBe("Hello from legacy journal");
      expect(bridge.kernel.reader.list("member", { conversationId: "conv_1" }).items.map((m) => m.actorId)).toEqual(["operator"]);

      // Verify aux SQLite received the collaboration record.
      expect(auxStore.getCollaborationRecord("work_1")?.title).toBe("Finish Wave 3C");
      const seqAfterMigration = bridge.kernel.reader.head().seq;
      expect(seqAfterMigration).toBeGreaterThan(0);

      // Second boot with no broker-journal.jsonl on disk is a 0ms no-op and preserves seq.
      bridge.close();
      openBridges.pop();
      const rebooted = await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: "node_1",
        auxStore,
        endpointGcIntervalMs: 0,
      });
      openBridges.push(rebooted);
      expect(rebooted.migration.status).toBe("skipped");
      expect(rebooted.migration.error).toBeNull();
      expect(rebooted.migration.attempted).toBe(false);
      expect(rebooted.migration.migrated).toBe(false);
      expect(rebooted.kernel.reader.head().seq).toBe(seqAfterMigration);
    } finally {
      auxStore.close();
    }
  });

  test("serves Spine HTTP + SSE routes, enforces startupGate 503, and falls through on bare /v1/node", async () => {
    const dir = makeTempDir("scout-spine-http-");
    const gate = new BrokerStartupTrafficGate();
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_http",
      startupGate: gate,
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);

    const { baseUrl, fallbackHits } = await mountOnNodeHttp(bridge);

    // While startup gate has not admitted mutations, POST /v1/commands returns 503.
    const blocked = await fetch(`${baseUrl}/v1/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commands: [] }),
    });
    expect(blocked.status).toBe(503);

    expect((await fetch(`${baseUrl}/v1/spine/work`)).status).toBe(503);
    expect((await fetch(`${baseUrl}/v1/spine/head`)).status).toBe(200);

    // Admit traffic and test live Spine client write/read/status.
    gate.admitCore();
    gate.admitHistory();
    gate.admitMutations();

    const statusRes = await fetch(`${baseUrl}/v1/spine/status`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { mode: string };
    expect(statusJson.mode).toBe("primary");

    const badStatusMethod = await fetch(`${baseUrl}/v1/spine/status`, { method: "POST" });
    expect(badStatusMethod.status).toBe(405);

    for (const coll of ["work", "work_event"]) {
      const result = await fetch(`${baseUrl}/v1/spine/${coll}`);
      expect(await result.json()).toMatchObject({ collection: coll, items: [] });
    }
    await fetch(`${baseUrl}/v1/work/board`);
    expect(fallbackHits).toContain("GET /v1/work/board");

    // Bare /v1/node falls through to legacy router.
    const bareNodeRes = await fetch(`${baseUrl}/v1/node`);
    expect(bareNodeRes.status).toBe(200);
    expect(fallbackHits).toContain("GET /v1/node");

    // Spine client writes & reads via canonical Spine HTTP endpoints.
    const client = createSpineClient({ baseUrl });
    await client.command({
      operation: "node.put",
      idem: "node_http_put",
      payload: {
        id: "node_http",
        meshId: "mesh_1",
        name: "HTTP Host",
        advertiseScope: "local",
      },
    });

    const head = await client.head();
    expect(head.head.seq).toBe(1);
    const nodes = await client.list<{ id: string }>("nodes");
    expect(nodes.items.map((n) => n.id)).toEqual(["node_http"]);
  });

  test("runEndpointGc deletes expired endpoint leases and retains live ones", async () => {
    const dir = makeTempDir("scout-spine-gc-");
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_gc",
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);

    bridge.kernel.writer.commitBatch([
      {
        op: "endpoint.put",
        idem: "ep_expired",
        record: {
          id: "ep_expired",
          actorId: "agent_1",
          nodeId: "node_gc",
          harness: "native",
          transport: "local_socket",
          state: "offline",
          leaseUntil: 500,
        },
      },
      {
        op: "endpoint.put",
        idem: "ep_live",
        record: {
          id: "ep_live",
          actorId: "agent_1",
          nodeId: "node_gc",
          harness: "native",
          transport: "local_socket",
          state: "active",
          leaseUntil: 9_999_999,
        },
      },
    ]);

    const gc = bridge.runEndpointGc(1000);
    expect(gc.deleted).toBe(1);
    expect(gc.deletedIds).toEqual(["ep_expired"]);
    expect(bridge.kernel.reader.get("endpoint", "ep_expired").record).toBeNull();
    expect(bridge.kernel.reader.get("endpoint", "ep_live").record?.id).toBe("ep_live");
  });

  test("refuses symlinked legacy journal paths", async () => {
    const dir = makeTempDir("scout-spine-symlink-");
    const target = join(dir, "real.jsonl");
    const link = join(dir, "broker-journal.jsonl");
    writeFileSync(target, "", "utf8");
    symlinkSync(target, link);

    await expect(
      createSpineDaemonBridge({
        controlHome: dir,
        journalPath: link,
        nodeId: "node_sym",
        endpointGcIntervalMs: 0,
      }),
    ).rejects.toThrow(/symlink/i);
  });

  test("SpineBrokerStore writes directly to Spine + aux SQLite and hydrates working state without loading messages into RAM", async () => {
    const dir = makeTempDir("scout-spine-store-");
    const auxStore = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"));
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_store",
      auxStore,
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);

    try {
      const store = new SpineBrokerStore({
        kernel: bridge.kernel,
        aux: auxStore,
      });

      await store.commitEntries([
        {
          kind: "node.upsert",
          node: { id: "node_store", meshId: "mesh_1", name: "Store Node", advertiseScope: "local" },
        },
        {
          kind: "actor.upsert",
          actor: { id: "operator", kind: "person", displayName: "Operator", handle: "operator", createdAt: 1000 },
        },
        {
          kind: "conversation.upsert",
          conversation: {
            id: "conv_direct",
            kind: "direct",
            title: "Direct",
            visibility: "private",
            shareMode: "local",
            authorityNodeId: "node_store",
            participantIds: ["operator"],
            createdAt: 1000,
          },
        },
        {
          kind: "message.record",
          message: {
            id: "msg_direct_1",
            conversationId: "conv_direct",
            actorId: "operator",
            originNodeId: "node_store",
            class: "agent",
            body: "Direct Spine write",
            visibility: "private",
            policy: "durable",
            createdAt: 1050,
          },
        },
        {
          kind: "collaboration.record",
          record: {
            id: "rec_direct_1",
            kind: "question",
            title: "Ready?",
            state: "open",
            acceptanceState: "none",
            createdById: "operator",
            createdAt: 1100,
            updatedAt: 1100,
          },
        },
      ]);

      // Zero legacy broker-journal.jsonl file created on disk.
      expect(existsSync(join(dir, "broker-journal.jsonl"))).toBe(false);

      // Working snapshot omits historical messages from RAM while keeping nodes/actors/conversations/collaborationRecords.
      const working = store.hydrateWorkingSnapshot();
      expect(Object.keys(working.nodes)).toEqual(["node_store"]);
      expect(Object.keys(working.actors)).toEqual(["operator"]);
      expect(Object.keys(working.conversations)).toEqual(["conv_direct"]);
      expect(Object.keys(working.messages)).toEqual([]);
      expect(working.collaborationRecords["rec_direct_1"]?.title).toBe("Ready?");

      // Direct Spine reads return messages and bounded activity items cleanly.
      expect([...store.readMessages(["msg_direct_1"]).keys()]).toEqual(["msg_direct_1"]);
      let servedPendingTimer = false;
      setTimeout(() => { servedPendingTimer = true; }, 1);
      expect((await store.listActivityItems({ limit: 10 })).some((item) => item.messageId === "msg_direct_1")).toBe(true);
      expect(servedPendingTimer).toBe(true);
      expect(store.getCollaborationRecord("rec_direct_1")?.title).toBe("Ready?");

      // decodeLegacyJournalLine handles single entries, batches, and skips generation headers.
      expect(decodeLegacyJournalLine(JSON.stringify({ kind: "journal.generation.v1", generationId: "g1" }))).toEqual([]);
      expect(migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath: join(dir, "missing.jsonl") }).attempted).toBe(false);
    } finally {
      auxStore.close();
    }
  });

  test("Finding 1: pre-Wave-3C completed Spine checkpoint still migrates aux entries independently before archiving", async () => {
    const dir = makeTempDir("scout-spine-aux-checkpoint-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const auxStore = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"), { auxOnly: true });

    try {
      const bridge1 = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_aux", auxStore, endpointGcIntervalMs: 0 });
      openBridges.push(bridge1);
      // Simulate pre-Wave-3C checkpoint with status:"complete" but NO auxMigrated:true.
      bridge1.kernel.writer.commitBatch(
        [{ op: "node.put", idem: "seed-node", record: { id: "node_aux", meshId: "m1", name: "N", advertiseScope: "local" } }],
        { journalSyncJson: JSON.stringify({ version: 2, status: "complete", generationId: "gen-pre-w3c" }) },
      );
      const seqBefore = bridge1.kernel.reader.head().seq;

      writeFileSync(
        journalPath,
        encodeLegacyEntries([
          {
            kind: "node.upsert",
            node: { id: "node_aux", meshId: "m1", name: "Stale Name", advertiseScope: "local" },
          },
          {
            kind: "invocation.dispatch_job.record",
            job: {
              id: "job_legacy_1",
              invocationId: "inv_legacy_1",
              state: "queued",
              createdAt: 1000,
              updatedAt: 1000,
            } as never,
          },
        ]),
        "utf8",
      );

      // Without auxStore, aux entries MUST fail closed and leave broker-journal.jsonl intact.
      expect(() => migrateLegacyJournalOnce({ kernel: bridge1.kernel, journalPath })).toThrow(/auxStore/i);
      expect(existsSync(journalPath)).toBe(true);

      // With auxStore, ONLY aux entries migrate (Spine seq untouched), checkpoint gets auxMigrated:true, and file archives.
      const report = migrateLegacyJournalOnce({ kernel: bridge1.kernel, journalPath, auxStore });
      expect(report.migrated).toBe(true);
      expect(report.auxEntriesApplied).toBe(1);
      expect(bridge1.kernel.reader.head().seq).toBe(seqBefore);
      expect(bridge1.kernel.reader.get("node", "node_aux").record?.name).toBe("N");
      expect(auxStore.getInvocationDispatchJob("job_legacy_1")?.invocationId).toBe("inv_legacy_1");
      expect(JSON.parse(bridge1.kernel.writer.getJournalSyncJson() ?? "{}").auxMigrated).toBe(true);
      expect(existsSync(journalPath)).toBe(false);
      expect(existsSync(`${journalPath}.migrated`)).toBe(true);
    } finally {
      auxStore.close();
    }
  });

  test("Finding 2: missing/incomplete checkpoint never downgrades newer or terminal live Spine or aux rows", async () => {
    const dir = makeTempDir("scout-spine-no-downgrade-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const auxStore = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"), { auxOnly: true });

    try {
      const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_nd", auxStore, endpointGcIntervalMs: 0 });
      openBridges.push(bridge);

      // Seed live terminal flight in Spine and live completed dispatch job + newer collaboration record in aux SQLite,
      // with NO completed journal_sync_json checkpoint.
      bridge.kernel.writer.commitBatch([
        {
          op: "flight.put",
          idem: "live-flight-complete",
          record: {
            id: "flt_live",
            invocationId: "inv_live",
            requesterId: "op",
            targetActorId: "agent_1",
            state: "completed",
            startedAt: 1000,
            completedAt: 5000,
            output: "final live result",
          },
        },
      ]);
      auxStore.upsertInvocationDispatchJob({
        id: "job_live",
        invocationId: "inv_live",
        state: "completed",
        createdAt: 1000,
        updatedAt: 5000,
      } as never);
      auxStore.recordCollaborationRecord({
        id: "work_live",
        kind: "work_item",
        title: "Newer live title",
        state: "done",
        acceptanceState: "accepted",
        createdById: "op",
        createdAt: 1000,
        updatedAt: 5000,
      });

      writeFileSync(
        journalPath,
        encodeLegacyEntries([
          {
            kind: "flight.record",
            flight: {
              id: "flt_live",
              invocationId: "inv_live",
              requesterId: "op",
              targetAgentId: "agent_1",
              state: "running",
              startedAt: 1000,
            },
          },
          {
            kind: "invocation.dispatch_job.record",
            job: {
              id: "job_live",
              invocationId: "inv_live",
              state: "queued",
              createdAt: 1000,
              updatedAt: 1000,
            } as never,
          },
          {
            kind: "collaboration.record",
            record: {
              id: "work_live",
              kind: "work_item",
              title: "Stale journal title",
              state: "open",
              acceptanceState: "none",
              createdById: "op",
              createdAt: 1000,
              updatedAt: 1000,
            },
          },
          {
            kind: "collaboration.record",
            record: {
              id: "work_missing",
              kind: "work_item",
              title: "Backfilled missing item",
              state: "open",
              acceptanceState: "none",
              createdById: "op",
              createdAt: 1200,
              updatedAt: 1200,
            },
          },
        ]),
        "utf8",
      );

      const report = migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath, auxStore });
      expect(report.migrated).toBe(true);
      expect(bridge.kernel.reader.get("flight", "flt_live").record?.state).toBe("completed");
      expect(auxStore.getInvocationDispatchJob("job_live")?.state).toBe("completed");
      expect(auxStore.getCollaborationRecord("work_live")?.title).toBe("Newer live title");
      expect(auxStore.getCollaborationRecord("work_missing")?.title).toBe("Backfilled missing item");
    } finally {
      auxStore.close();
    }
  });

  test("Finding 3: migration fails closed on persistence/translation errors without sealing checkpoint or archiving journal", async () => {
    const dir = makeTempDir("scout-spine-fail-closed-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const auxStore = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"), { auxOnly: true });

    try {
      const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_fc", auxStore, endpointGcIntervalMs: 0 });
      openBridges.push(bridge);

      // Invalid Spine entry (empty conversation id triggers SpineError during translation/commit).
      writeFileSync(
        journalPath,
        `${JSON.stringify({
          kind: "conversation.upsert",
          conversation: {
            id: "",
            kind: "channel",
            title: "Broken",
            visibility: "workspace",
            shareMode: "local",
            authorityNodeId: "node_fc",
            participantIds: [],
          },
        })}\n`,
        "utf8",
      );

      expect(() => migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath, auxStore })).toThrow();
      expect(bridge.kernel.writer.getJournalSyncJson()).toBeNull();
      expect(existsSync(journalPath)).toBe(true);
      expect(existsSync(`${journalPath}.migrated`)).toBe(false);
    } finally {
      auxStore.close();
    }
  });

  test("Finding 4: durable messages and read cursors remain visible after full restart with zero historical messages in RAM", async () => {
    const dir = makeTempDir("scout-spine-restart-visibility-");
    const auxPath = join(dir, "control-plane.sqlite");

    // Boot 1: write conversation, durable message, and read cursor + attention preferences.
    {
      const aux1 = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
      const bridge1 = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_rv", auxStore: aux1, endpointGcIntervalMs: 0 });
      try {
        const store1 = new SpineBrokerStore({ kernel: bridge1.kernel, aux: aux1 });
        await store1.commitEntries([
          { kind: "actor.upsert", actor: { id: "op", kind: "person", displayName: "Op", handle: "op", createdAt: 1000 } },
          {
            kind: "conversation.upsert",
            conversation: {
              id: "conv_rv",
              kind: "direct",
              title: "Restart Room",
              visibility: "private",
              shareMode: "local",
              authorityNodeId: "node_rv",
              participantIds: ["op"],
              createdAt: 1000,
            },
          },
          {
            kind: "message.record",
            message: {
              id: "msg_rv_1",
              conversationId: "conv_rv",
              actorId: "op",
              originNodeId: "node_rv",
              class: "agent",
              body: "Persisted before restart",
              visibility: "private",
              policy: "durable",
              createdAt: 1500,
            },
          },
          {
            kind: "conversation.read_cursor.upsert",
            cursor: {
              conversationId: "conv_rv",
              actorId: "op",
              readerNodeId: "node_rv",
              lastReadMessageId: "msg_rv_1",
              lastReadSeq: 3,
              lastReadAt: 1600,
              updatedAt: 1600,
              metadata: { chatAttention: { muted: true } },
            },
          },
        ]);
      } finally {
        bridge1.close();
        aux1.close();
      }
    }

    // Boot 2: fresh Spine + runtime hydrated from working snapshot (zero messages in RAM).
    const aux2 = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    const bridge2 = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_rv", auxStore: aux2, endpointGcIntervalMs: 0 });
    openBridges.push(bridge2);
    try {
      const store2 = new SpineBrokerStore({ kernel: bridge2.kernel, aux: aux2 });
      const working = store2.hydrateWorkingSnapshot();
      expect(Object.keys(working.messages)).toEqual([]);
      expect(working.readCursors["conv_rv\u0000op"]?.lastReadMessageId).toBe("msg_rv_1");

      // Durable messages remain visible across all listMessages query shapes.
      expect(store2.listMessages({ conversationId: "conv_rv" }, working.conversations).map((m) => m.id)).toEqual(["msg_rv_1"]);
      expect(store2.listMessages({ participantId: "op" }, working.conversations).map((m) => m.id)).toEqual(["msg_rv_1"]);
      expect(store2.listMessages({}, working.conversations).map((m) => m.id)).toEqual(["msg_rv_1"]);

      // BrokerReadCursorStore sees pre-restart read cursor AND latest durable message after restart.
      const runtime2 = createInMemoryControlRuntime(working, { localNodeId: "node_rv" });
      const cursorStore = new BrokerReadCursorStore({
        runtime: runtime2,
        projection: { latestThreadSeq: async () => 3 },
        durableStore: store2,
        operatorActorId: "op",
        nodeId: "node_rv",
        ensureActor: async () => {},
        readMessage: async (id) => store2.getMessage(id),
        readConversation: async (id) => store2.getConversation(id),
        readLatestMessage: (cid) => store2.latestMessageForConversation(cid),
        readCursorFromStore: (cid, aid) => store2.getReadCursor(cid, aid),
        listCursorsFromStore: (cid) => store2.listReadCursorsForConversation(cid),
        journal: store2,
        updateDeliveryStatusIf: async () => false,
      });

      const listed = cursorStore.listForConversation("conv_rv");
      expect(listed).toHaveLength(1);
      expect(listed[0]?.lastReadMessageId).toBe("msg_rv_1");
      expect(listed[0]?.metadata?.chatAttention).toEqual({ muted: true });

      const resolved = await cursorStore.resolve("conv_rv", { actorId: "op" });
      expect(resolved.lastReadMessageId).toBe("msg_rv_1");
      expect(resolved.lastReadSeq).toBe(3);
    } finally {
      aux2.close();
    }
  });

  test("Finding 5: recovery paginates past >256 KiB records and >200 flights and matches canonical workPromotion & taskFollowup contracts", async () => {
    const dir = makeTempDir("scout-spine-recovery-");
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_rec", endpointGcIntervalMs: 0 });
    openBridges.push(bridge);
    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });

    // Seed 205 completed flights: #0 is >270 KiB (exceeding public 256 KiB wire cap!) and #204 carries canonical workPromotion.status === "pending".
    const flightEntries: BrokerJournalEntry[] = [];
    for (let i = 0; i < 205; i += 1) {
      flightEntries.push({
        kind: "flight.record",
        flight: {
          id: `flt_${String(i).padStart(4, "0")}`,
          invocationId: `inv_${i}`,
          requesterId: "op",
          targetAgentId: "agent_1",
          state: "completed",
          startedAt: 1000 + i,
          completedAt: 2000 + i,
          output: i === 0 ? "X".repeat(270 * 1024) : "ok",
          ...(i === 204
            ? {
                metadata: {
                  workPromotion: {
                    version: 1,
                    status: "pending",
                    workId: "work_204",
                    invocationId: "inv_204",
                    flightId: "flt_0204",
                    flightState: "completed",
                    eventId: "evt_204",
                    expectedRecordHash: null,
                    at: 2204,
                  },
                },
              }
            : {}),
        },
      });
    }
    await store.commitEntries(flightEntries);

    const pendingPromotions = store.listPendingWorkPromotionFlights();
    expect(pendingPromotions.map((f) => f.id)).toEqual(["flt_0204"]);

    // Canonical queued taskFollowup contract (metadata.taskFollowup.invocationId + audience.delivery === "none").
    await store.commitEntries([
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv_fu",
          kind: "direct",
          title: "Followup",
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node_rec",
          participantIds: ["op", "agent_1"],
        },
      },
      {
        kind: "invocation.record",
        invocation: {
          id: "inv_fu",
          requesterId: "op",
          requesterNodeId: "node_rec",
          targetAgentId: "agent_1",
          action: "consult",
          task: "Do work",
          conversationId: "conv_fu",
          createdAt: 1000,
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt_fu",
          invocationId: "inv_fu",
          requesterId: "op",
          targetAgentId: "agent_1",
          state: "queued",
          startedAt: 1000,
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg_fu_1",
          conversationId: "conv_fu",
          actorId: "op",
          originNodeId: "node_rec",
          class: "status",
          body: "Extra context while queued",
          audience: { delivery: "none" },
          visibility: "private",
          policy: "durable",
          createdAt: 1100,
          metadata: {
            source: "scout-task-followup",
            taskFollowup: { invocationId: "inv_fu", cancel: false },
          },
        },
      },
    ]);

    expect((await store.pendingTaskFollowups("inv_fu")).map((m) => m.id)).toEqual(["msg_fu_1"]);

    // Once the current flight is terminal, pendingTaskFollowups returns [].
    await store.commitEntries({
      kind: "flight.record",
      flight: {
        id: "flt_fu",
        invocationId: "inv_fu",
        requesterId: "op",
        targetAgentId: "agent_1",
        state: "completed",
        startedAt: 1000,
        completedAt: 1500,
      },
    });
    expect(await store.pendingTaskFollowups("inv_fu")).toEqual([]);
  });

  test("Finding 6: loadScoutBrokerContext reads via Spine endpoints with zero /v1/snapshot calls", async () => {
    const dir = makeTempDir("scout-spine-broker-ctx-");
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_ctx", endpointGcIntervalMs: 0 });
    openBridges.push(bridge);
    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });
    await store.commitEntries([
      { kind: "actor.upsert", actor: { id: "op", kind: "person", displayName: "Operator", handle: "op", createdAt: 1000 } },
      {
        kind: "agent.upsert",
        agent: {
          id: "agent_ctx",
          kind: "agent",
          definitionId: "def_ctx",
          displayName: "Agent Ctx",
          handle: "agent-ctx",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "manual",
          homeNodeId: "node_ctx",
          authorityNodeId: "node_ctx",
          advertiseScope: "local",
        },
      },
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv_ctx",
          kind: "channel",
          title: "Ctx",
          visibility: "workspace",
          shareMode: "local",
          authorityNodeId: "node_ctx",
          participantIds: ["op", "agent_ctx"],
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg_ctx_1",
          conversationId: "conv_ctx",
          actorId: "op",
          originNodeId: "node_ctx",
          class: "agent",
          body: "hello ctx",
          visibility: "workspace",
          policy: "durable",
          createdAt: 1050,
        },
      },
    ]);

    const { baseUrl, fallbackHits } = await mountOnNodeHttp(bridge, (pathname) => {
      if (pathname === "/health") return { status: 200, body: { ok: true } };
      if (pathname === "/v1/node") return { status: 200, body: { id: "node_ctx" } };
      if (pathname === "/v1/messages") return { status: 200, body: store.listMessages({}) };
      if (pathname === "/v1/snapshot") return { status: 404, body: { error: "retired" } };
      return { status: 404, body: { error: "not_found" } };
    });

    const ctx = await loadScoutBrokerContext(baseUrl);
    expect(ctx).not.toBeNull();
    expect(ctx!.node.id).toBe("node_ctx");
    expect(ctx!.snapshot.agents.agent_ctx?.displayName).toBe("Agent Ctx");
    expect(ctx!.snapshot.conversations.conv_ctx?.title).toBe("Ctx");
    expect(ctx!.snapshot.messages.msg_ctx_1?.body).toBe("hello ctx");
    expect(fallbackHits.some((h) => h.includes("/v1/snapshot"))).toBe(false);
  });

  test("Round 2 B1: protects completed/acknowledged deliveries per-item and guards historical deletes on pre-populated Spine", async () => {
    const dir = makeTempDir("scout-spine-r2-b1-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_b1", endpointGcIntervalMs: 0 });
    openBridges.push(bridge);

    bridge.kernel.writer.commitBatch([
      {
        op: "actor.put",
        idem: "live-agent",
        record: { id: "agent_alive", kind: "agent", displayName: "Alive", updatedAt: 5000 },
      },
      {
        op: "delivery.put",
        idem: "live-del-completed",
        record: { id: "del_completed", targetId: "agent_alive", targetKind: "agent", transport: "local_socket", reason: "mention", policy: "durable", status: "completed" },
      },
      {
        op: "delivery.put",
        idem: "live-del-acked",
        record: { id: "del_acked", targetId: "agent_alive", targetKind: "agent", transport: "local_socket", reason: "mention", policy: "durable", status: "acknowledged" },
      },
    ]);

    writeFileSync(
      journalPath,
      encodeLegacyEntries([
        {
          kind: "deliveries.record",
          deliveries: [
            { id: "del_completed", targetId: "agent_alive", targetKind: "agent", transport: "local_socket", reason: "mention", policy: "durable", status: "pending" },
            { id: "del_acked", targetId: "agent_alive", targetKind: "agent", transport: "local_socket", reason: "mention", policy: "durable", status: "pending" },
            { id: "del_new_sibling", targetId: "agent_alive", targetKind: "agent", transport: "local_socket", reason: "mention", policy: "durable", status: "pending" },
          ],
        },
        { kind: "agent.delete", agentId: "agent_alive" },
      ]),
      "utf8",
    );

    const report = migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath });
    expect(report.migrated).toBe(true);
    expect(bridge.kernel.reader.get("delivery", "del_completed").record?.status).toBe("completed");
    expect(bridge.kernel.reader.get("delivery", "del_acked").record?.status).toBe("acknowledged");
    expect(bridge.kernel.reader.get("delivery", "del_new_sibling").record?.status).toBe("pending");
    expect(bridge.kernel.reader.get("actor", "agent_alive").record?.displayName).toBe("Alive");
  });

  test("Round 2 B2: ordered aux replay applies latest journal state for migrated rows while protecting preexisting live rows and heartbeats", async () => {
    const dir = makeTempDir("scout-spine-r2-b2-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const auxStore = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"), { auxOnly: true });
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_b2", auxStore, endpointGcIntervalMs: 0 });
    openBridges.push(bridge);

    try {
      // Seed preexisting live binding + durable action with newer heartbeat.
      auxStore.upsertBinding({
        id: "bind_live",
        conversationId: "conv_1",
        platform: "slack",
        mode: "bridge",
        externalChannelId: "live-chan",
      });
      auxStore.recordDurableAction({
        id: "act_live",
        kind: "dispatch",
        subjectId: "inv_1",
        authorityCellId: "node_b2",
        state: "running",
        leaseOwner: "worker-1",
        leaseGeneration: 2,
        leaseExpiresAt: 65_000,
        createdAt: 1000,
        updatedAt: 5000,
      });

      writeFileSync(
        journalPath,
        encodeLegacyEntries([
          {
            kind: "binding.upsert",
            binding: { id: "bind_live", conversationId: "conv_1", platform: "slack", mode: "bridge", externalChannelId: "stale-chan" },
          },
          {
            kind: "binding.upsert",
            binding: { id: "bind_new", conversationId: "conv_1", platform: "slack", mode: "bridge", externalChannelId: "chan-v1" },
          },
          {
            kind: "binding.upsert",
            binding: { id: "bind_new", conversationId: "conv_1", platform: "slack", mode: "bridge", externalChannelId: "chan-v2" },
          },
          {
            kind: "durable.action.record",
            action: {
              id: "act_new",
              kind: "dispatch",
              subjectId: "inv_2",
              authorityCellId: "node_b2",
              state: "running",
              leaseOwner: "worker-1",
              leaseGeneration: 1,
              leaseExpiresAt: 10_000,
              createdAt: 1000,
              updatedAt: 1000,
            },
          },
          {
            kind: "durable.attempt.record",
            attempt: { id: "att_new", actionId: "act_new", attempt: 1, state: "running", leaseGeneration: 1, startedAt: 1000 },
          },
          {
            kind: "durable.attempt.record",
            attempt: { id: "att_new", actionId: "act_new", attempt: 1, state: "completed", leaseGeneration: 1, startedAt: 1000, completedAt: 2000 },
          },
          {
            kind: "durable.action.heartbeat",
            input: { actionId: "act_live", owner: "worker-1", generation: 2, heartbeatAt: 2000, leaseMs: 10_000 },
          },
        ]),
        "utf8",
      );

      const report = migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath, auxStore });
      expect(report.migrated).toBe(true);
      const bindings = new Map(auxStore.listBindings().map((b) => [b.id, b]));
      expect(bindings.get("bind_live")?.externalChannelId).toBe("live-chan");
      expect(bindings.get("bind_new")?.externalChannelId).toBe("chan-v2");
      expect(auxStore.getDurableAction("act_live")?.leaseExpiresAt).toBe(65_000);
      expect(auxStore.getDurableAction("act_live")?.updatedAt).toBe(5000);
      expect(auxStore.listDurableAttempts("act_new")[0]?.state).toBe("completed");
    } finally {
      auxStore.close();
    }
  });

  test("Round 2 B3: fails closed on malformed journal.batch.v1 members and resumes from persisted sourceEntryIndex", async () => {
    expect(() =>
      decodeLegacyJournalLine(JSON.stringify({ kind: "journal.batch.v1", entries: [{ kind: "actor.upsert" }, { bad: true }] })),
    ).toThrow(/Malformed entry/i);

    const dir = makeTempDir("scout-spine-r2-b3-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_b3", endpointGcIntervalMs: 0 });
    openBridges.push(bridge);

    // Pre-write an in_progress checkpoint saying source entries 0 and 1 were already consumed.
    bridge.kernel.writer.commitBatch([], {
      journalSyncJson: JSON.stringify({
        version: 2,
        status: "in_progress",
        auxMigrated: false,
        generationId: "gen-resume-1",
        sourceEntryIndex: 2,
        entryIndex: 0,
      }),
    });

    writeFileSync(
      journalPath,
      [
        `${JSON.stringify({ kind: "journal.generation.v1", generationId: "gen-resume-1", createdAt: 900 })}\n`,
        encodeLegacyEntries([
          { kind: "actor.upsert", actor: { id: "skip_0", kind: "person", displayName: "Skip 0", createdAt: 1000 } },
          { kind: "actor.upsert", actor: { id: "skip_1", kind: "person", displayName: "Skip 1", createdAt: 1000 } },
          { kind: "actor.upsert", actor: { id: "apply_2", kind: "person", displayName: "Apply 2", createdAt: 1000 } },
        ]),
      ].join(""),
      "utf8",
    );

    const report = migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath });
    expect(report.migrated).toBe(true);
    expect(bridge.kernel.reader.get("actor", "skip_0").record).toBeNull();
    expect(bridge.kernel.reader.get("actor", "skip_1").record).toBeNull();
    expect(bridge.kernel.reader.get("actor", "apply_2").record?.displayName).toBe("Apply 2");
    expect(JSON.parse(bridge.kernel.writer.getJournalSyncJson() ?? "{}").sourceEntryIndex).toBe(3);
  });

  test("Round 2 B4 & B5: hydrates >64 KiB blob messages, computes true global top-N messages, reads >256 KiB flights, and enumerates >200 operator tasks", async () => {
    const dir = makeTempDir("scout-spine-r2-b45-");
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_b45", endpointGcIntervalMs: 0 });
    openBridges.push(bridge);
    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });

    const bigBody = "B".repeat(70 * 1024);
    await store.commitEntries([
      {
        kind: "conversation.upsert",
        conversation: { id: "conv_hot", kind: "channel", title: "Hot", visibility: "workspace", shareMode: "local", authorityNodeId: "node_b45", participantIds: ["op"] },
      },
      {
        kind: "conversation.upsert",
        conversation: { id: "conv_cool", kind: "channel", title: "Cool", visibility: "workspace", shareMode: "local", authorityNodeId: "node_b45", participantIds: ["op"] },
      },
      {
        kind: "invocation.record",
        invocation: {
          id: "inv_blob",
          requesterId: "op",
          requesterNodeId: "node_b45",
          targetAgentId: "agent_1",
          action: "consult",
          task: "Blob followup",
          conversationId: "conv_cool",
          createdAt: 1000,
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt_blob",
          invocationId: "inv_blob",
          requesterId: "op",
          targetAgentId: "agent_1",
          state: "queued",
          startedAt: 1000,
          output: "F".repeat(270 * 1024),
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg_blob_fu",
          conversationId: "conv_cool",
          actorId: "op",
          originNodeId: "node_b45",
          class: "status",
          body: bigBody,
          audience: { delivery: "none" },
          visibility: "workspace",
          policy: "durable",
          createdAt: 1050,
          metadata: { source: "scout-task-followup", taskFollowup: { invocationId: "inv_blob", cancel: false } },
        },
      },
    ]);

    // 1. >256 KiB current flight read via listInternal (never throws 422).
    expect(store.getCurrentFlightForInvocation("inv_blob")?.id).toBe("flt_blob");

    // 2. >64 KiB blob hydration in BOTH listMessages() and pendingTaskFollowups().
    const followups = await store.pendingTaskFollowups("inv_blob");
    expect(followups).toHaveLength(1);
    expect(followups[0]?.body).toBe(bigBody);
    const coolMsgs = store.listMessages({ conversationId: "conv_cool" });
    expect(coolMsgs.find((m) => m.id === "msg_blob_fu")?.body).toBe(bigBody);

    // 3. True global top-N messages: 25 newest messages all in conv_hot beat older messages in conv_cool.
    const hotEntries: BrokerJournalEntry[] = [];
    for (let i = 0; i < 25; i += 1) {
      hotEntries.push({
        kind: "message.record",
        message: {
          id: `msg_hot_${String(i).padStart(2, "0")}`,
          conversationId: "conv_hot",
          actorId: "op",
          originNodeId: "node_b45",
          class: "agent",
          body: `hot ${i}`,
          visibility: "workspace",
          policy: "durable",
          createdAt: 5000 + i,
        },
      });
    }
    await store.commitEntries(hotEntries);
    const top20 = store.listMessages({ limit: 20 });
    expect(top20).toHaveLength(20);
    expect(top20[0]?.id).toBe("msg_hot_05");
    expect(top20[19]?.id).toBe("msg_hot_24");

    // 4. Exhaustive openOperatorTasks() past 200 newer completed invocations.
    const opEntries: BrokerJournalEntry[] = [
      {
        kind: "invocation.record",
        invocation: {
          id: "inv_op_old",
          requesterId: "agent_1",
          requesterNodeId: "node_b45",
          targetAgentId: "op",
          action: "consult",
          task: "Need operator decision",
          createdAt: 100,
          metadata: { humanOwned: true, defaultAction: "proceed", operatorAnswerDeadline: 500 },
        },
      },
      {
        kind: "flight.record",
        flight: {
          id: "flt_op_old",
          invocationId: "inv_op_old",
          requesterId: "agent_1",
          targetAgentId: "op",
          state: "waiting",
          startedAt: 100,
        },
      },
    ];
    for (let i = 0; i < 205; i += 1) {
      opEntries.push(
        {
          kind: "invocation.record",
          invocation: {
            id: `inv_done_${i}`,
            requesterId: "op",
            requesterNodeId: "node_b45",
            targetAgentId: "agent_1",
            action: "consult",
            task: `done ${i}`,
            createdAt: 2000 + i,
          },
        },
        {
          kind: "flight.record",
          flight: {
            id: `flt_done_${i}`,
            invocationId: `inv_done_${i}`,
            requesterId: "op",
            targetAgentId: "agent_1",
            state: "completed",
            startedAt: 2000 + i,
            completedAt: 3000 + i,
          },
        },
      );
    }
    await store.commitEntries(opEntries);
    expect([...store.openOperatorTasks()].map((inv) => inv.id)).toContain("inv_op_old");
  });

  test("Round 3 F1: baselineSeq allows cross-batch deletes of migrated entities while blocking live deletes and terminal delivery overwrites", async () => {
    const dir = makeTempDir("scout-spine-r3-f1-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_r3f1", endpointGcIntervalMs: 0 });
    openBridges.push(bridge);

    // Preexisting live state (`seq <= baselineSeq`).
    bridge.kernel.writer.commitBatch([
      { op: "actor.put", idem: "live-actor", record: { id: "agent_live", kind: "agent", displayName: "Live Agent", updatedAt: 5000 } },
      {
        op: "delivery.put",
        idem: "live-del",
        record: { id: "del_live_done", targetId: "agent_live", targetKind: "agent", transport: "local_socket", reason: "mention", policy: "durable", status: "completed" },
      },
    ]);

    const entries: BrokerJournalEntry[] = [
      {
        kind: "agent.upsert",
        agent: {
          id: "agent_migrated_temp",
          kind: "agent",
          definitionId: "def_temp",
          displayName: "Temp Migrated",
          agentClass: "general",
          capabilities: ["chat"],
          wakePolicy: "manual",
          homeNodeId: "node_r3f1",
          authorityNodeId: "node_r3f1",
          advertiseScope: "local",
        },
      },
    ];
    // Push >256 entries so the delete lands in a subsequent flushed batch!
    for (let i = 0; i < 260; i += 1) {
      entries.push({ kind: "actor.upsert", actor: { id: `pad_${i}`, kind: "person", displayName: `Pad ${i}`, createdAt: 1000 + i } });
    }
    entries.push(
      { kind: "agent.delete", agentId: "agent_migrated_temp" },
      { kind: "actor.delete", actorId: "agent_migrated_temp" },
      { kind: "agent.delete", agentId: "agent_live" },
      { kind: "actor.delete", actorId: "agent_live" },
      {
        kind: "deliveries.record",
        deliveries: [
          { id: "del_live_done", targetId: "agent_live", targetKind: "agent", transport: "local_socket", reason: "mention", policy: "durable", status: "failed" },
        ],
      },
      { kind: "delivery.status.update", deliveryId: "del_live_done", status: "failed" },
    );
    writeFileSync(journalPath, encodeLegacyEntries(entries), "utf8");

    const report = migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath });
    expect(report.migrated).toBe(true);
    expect(bridge.kernel.reader.get("actor", "agent_migrated_temp").record).toBeNull();
    expect(bridge.kernel.reader.get("actor", "agent_live").record?.displayName).toBe("Live Agent");
    expect(bridge.kernel.reader.get("delivery", "del_live_done").record?.status).toBe("completed");
  });

  test("Round 3 F2 & Round 4 F2: atomic generation-scoped aux ownership survives crash between aux commit and Spine checkpoint", async () => {
    const dir = makeTempDir("scout-spine-r4-f2-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const auxStore = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"), { auxOnly: true });
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_r4f2", auxStore, endpointGcIntervalMs: 0 });
    openBridges.push(bridge);

    try {
      // Preexisting live binding P present before migration starts.
      auxStore.upsertBinding({ id: "bind_live", conversationId: "c1", platform: "slack", mode: "bridge", externalChannelId: "live-chan" });

      // Simulate a crash AFTER control-plane.sqlite committed binding A (v1) + ownership
      // in the same SQLite transaction, BEFORE spine.sqlite wrote any journal_sync_json!
      auxStore.enableAuxMode();
      auxStore.ensureLegacyMigrationAuxOwnershipTable();
      auxStore.runReplayTransaction(() => {
        auxStore.applyMigratedAuxEntry(
          { kind: "binding.upsert", binding: { id: "bind_resume", conversationId: "c1", platform: "slack", mode: "bridge", externalChannelId: "v1" } },
          "gen-aux-crash",
        );
      });
      expect(bridge.kernel.writer.getJournalSyncJson()).toBeNull();

      writeFileSync(
        journalPath,
        [
          `${JSON.stringify({ kind: "journal.generation.v1", generationId: "gen-aux-crash", createdAt: 900 })}\n`,
          encodeLegacyEntries([
            { kind: "binding.upsert", binding: { id: "bind_resume", conversationId: "c1", platform: "slack", mode: "bridge", externalChannelId: "v1" } },
            { kind: "binding.upsert", binding: { id: "bind_resume", conversationId: "c1", platform: "slack", mode: "bridge", externalChannelId: "v2" } },
            { kind: "binding.upsert", binding: { id: "bind_live", conversationId: "c1", platform: "slack", mode: "bridge", externalChannelId: "stale-chan" } },
          ]),
        ].join(""),
        "utf8",
      );

      const report = migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath, auxStore });
      expect(report.migrated).toBe(true);
      const bindings = new Map(auxStore.listBindings().map((b) => [b.id, b]));
      expect(bindings.get("bind_resume")?.externalChannelId).toBe("v2");
      expect(bindings.get("bind_live")?.externalChannelId).toBe("live-chan");
    } finally {
      auxStore.close();
    }
  });

  test("Round 3 F3: unknown legacy journal entry kinds fail closed without sealing or archiving", async () => {
    const dir = makeTempDir("scout-spine-r3-f3-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_r3f3", endpointGcIntervalMs: 0 });
    openBridges.push(bridge);

    writeFileSync(journalPath, `${JSON.stringify({ kind: "future.unknown.v9", payload: {} })}\n`, "utf8");
    expect(() => migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath })).toThrow(/Unsupported legacy journal entry kind/i);
    expect(bridge.kernel.writer.getJournalSyncJson()).toBeNull();
    expect(existsSync(journalPath)).toBe(true);

    writeFileSync(
      journalPath,
      `${JSON.stringify({ kind: "journal.batch.v1", entries: [{ kind: "future.unknown.v9" }] })}\n`,
      "utf8",
    );
    expect(() => migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath })).toThrow(/Unsupported legacy journal entry kind/i);
    expect(bridge.kernel.writer.getJournalSyncJson()).toBeNull();
    expect(existsSync(journalPath)).toBe(true);
  });

  test("Round 3 F4: unfiltered listMessages returns exact global top-N past >20 filtered broker-timeout messages and out-of-order timestamps", async () => {
    const dir = makeTempDir("scout-spine-r3-f4-");
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_r3f4", endpointGcIntervalMs: 0 });
    openBridges.push(bridge);
    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });

    const entries: BrokerJournalEntry[] = [
      {
        kind: "conversation.upsert",
        conversation: { id: "conv_oom", kind: "channel", title: "OOM", visibility: "workspace", shareMode: "local", authorityNodeId: "node_r3f4", participantIds: ["op"] },
      },
      {
        kind: "conversation.upsert",
        conversation: { id: "conv_other", kind: "channel", title: "Other", visibility: "workspace", shareMode: "local", authorityNodeId: "node_r3f4", participantIds: ["op"] },
      },
      // Ingested FIRST (lowest seq) with highest createdAt (out-of-order!).
      {
        kind: "message.record",
        message: {
          id: "msg_hi_ooo",
          conversationId: "conv_oom",
          actorId: "op",
          originNodeId: "node_r3f4",
          class: "agent",
          body: "out of order newest",
          visibility: "workspace",
          policy: "durable",
          createdAt: 9999,
        },
      },
    ];
    // 30 filtered broker-timeout status messages in between.
    for (let i = 0; i < 30; i += 1) {
      entries.push({
        kind: "message.record",
        message: {
          id: `msg_timeout_${i}`,
          conversationId: "conv_oom",
          actorId: "broker",
          originNodeId: "node_r3f4",
          class: "status",
          body: "Scout stopped waiting for a synchronous result",
          visibility: "workspace",
          policy: "durable",
          createdAt: 5000 + i,
          metadata: { source: "broker" },
        },
      });
    }
    // 5 regular messages at 4000..4004 + 3 older in conv_other at 3000..3002.
    for (let i = 0; i < 5; i += 1) {
      entries.push({
        kind: "message.record",
        message: {
          id: `msg_reg_${i}`,
          conversationId: "conv_oom",
          actorId: "op",
          originNodeId: "node_r3f4",
          class: "agent",
          body: `reg ${i}`,
          visibility: "workspace",
          policy: "durable",
          createdAt: 4000 + i,
        },
      });
    }
    for (let i = 0; i < 3; i += 1) {
      entries.push({
        kind: "message.record",
        message: {
          id: `msg_other_${i}`,
          conversationId: "conv_other",
          actorId: "op",
          originNodeId: "node_r3f4",
          class: "agent",
          body: `other ${i}`,
          visibility: "workspace",
          policy: "durable",
          createdAt: 3000 + i,
        },
      });
    }
    await store.commitEntries(entries);

    const top5 = store.listMessages({ limit: 5 });
    expect(top5.map((m) => m.id)).toEqual(["msg_reg_1", "msg_reg_2", "msg_reg_3", "msg_reg_4", "msg_hi_ooo"]);
  });

  test("Round 4 F1: monotonic migratedSpineKeys lets a migrated endpoint be deleted and recreated in the same subsequent batch", async () => {
    const dir = makeTempDir("scout-spine-r4-f1-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_r4f1", endpointGcIntervalMs: 0 });
    openBridges.push(bridge);

    // Preexisting live state (`baselineSeq > 0`).
    bridge.kernel.writer.commitBatch([
      { op: "actor.put", idem: "live-actor", record: { id: "agent_live", kind: "agent", displayName: "Live", updatedAt: 5000 } },
    ]);

    const entries: BrokerJournalEntry[] = [
      {
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep_recreate",
          agentId: "agent_live",
          nodeId: "node_r4f1",
          harness: "native",
          transport: "local_socket",
          state: "idle",
          address: "addr-v1",
          metadata: { leaseUntil: 9_000 },
        },
      },
    ];
    // Push >256 entries so delete + recreate land together in batch 2!
    for (let i = 0; i < 260; i += 1) {
      entries.push({ kind: "actor.upsert", actor: { id: `pad_ep_${i}`, kind: "person", displayName: `Pad ${i}`, createdAt: 1000 + i } });
    }
    entries.push(
      { kind: "agent.endpoint.delete", endpointId: "ep_recreate" },
      {
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "ep_recreate",
          agentId: "agent_live",
          nodeId: "node_r4f1",
          harness: "native",
          transport: "local_socket",
          state: "active",
          address: "addr-v2-recreated",
          metadata: { leaseUntil: 1_000 },
        },
      },
    );
    writeFileSync(journalPath, encodeLegacyEntries(entries), "utf8");

    const report = migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath });
    expect(report.migrated).toBe(true);
    const ep = bridge.kernel.reader.get("endpoint", "ep_recreate").record;
    expect(ep?.state).toBe("active");
    expect(ep?.address).toBe("addr-v2-recreated");
  });

  test("Round 5: accepted updates to preexisting pending durable actions and dispatch jobs claim ownership for subsequent equal-timestamp updates", async () => {
    const dir = makeTempDir("scout-spine-r5-eqts-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const auxStore = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"), { auxOnly: true });
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_r5", auxStore, endpointGcIntervalMs: 0 });
    openBridges.push(bridge);

    try {
      // Preexisting pending durable action & queued dispatch job at updatedAt=100.
      auxStore.recordDurableAction({
        id: "act_eq",
        kind: "dispatch",
        subjectId: "inv_eq",
        authorityCellId: "node_r5",
        state: "pending",
        leaseGeneration: 0,
        createdAt: 100,
        updatedAt: 100,
      });
      auxStore.recordDurableAction({
        id: "act_hb_eq",
        kind: "dispatch",
        subjectId: "inv_hb_eq",
        authorityCellId: "node_r5",
        state: "running",
        leaseGeneration: 1,
        leaseOwner: "worker_1",
        leaseExpiresAt: 150,
        createdAt: 100,
        updatedAt: 100,
      });
      auxStore.upsertInvocationDispatchJob({
        id: "job_eq",
        invocationId: "inv_eq",
        state: "queued",
        createdAt: 100,
        updatedAt: 100,
      } as never);

      // Ordered journal updates at equal timestamp 200: running@200 -> completed@200,
      // and preexisting running@100 -> heartbeat@200 -> completed@200.
      writeFileSync(
        journalPath,
        encodeLegacyEntries([
          {
            kind: "durable.action.record",
            action: {
              id: "act_eq",
              kind: "dispatch",
              subjectId: "inv_eq",
              authorityCellId: "node_r5",
              state: "running",
              leaseGeneration: 1,
              createdAt: 100,
              updatedAt: 200,
            },
          },
          {
            kind: "durable.action.record",
            action: {
              id: "act_eq",
              kind: "dispatch",
              subjectId: "inv_eq",
              authorityCellId: "node_r5",
              state: "completed",
              leaseGeneration: 1,
              createdAt: 100,
              updatedAt: 200,
            },
          },
          {
            kind: "durable.action.heartbeat",
            input: {
              actionId: "act_hb_eq",
              generation: 1,
              owner: "worker_1",
              heartbeatAt: 200,
              leaseMs: 100,
            },
          },
          {
            kind: "durable.action.record",
            action: {
              id: "act_hb_eq",
              kind: "dispatch",
              subjectId: "inv_hb_eq",
              authorityCellId: "node_r5",
              state: "completed",
              leaseGeneration: 1,
              leaseOwner: "worker_1",
              leaseExpiresAt: 300,
              createdAt: 100,
              updatedAt: 200,
            },
          },
          {
            kind: "invocation.dispatch_job.record",
            job: { id: "job_eq", invocationId: "inv_eq", state: "running", createdAt: 100, updatedAt: 200 } as never,
          },
          {
            kind: "invocation.dispatch_job.record",
            job: { id: "job_eq", invocationId: "inv_eq", state: "completed", createdAt: 100, updatedAt: 200 } as never,
          },
        ]),
        "utf8",
      );

      const report = migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath, auxStore });
      expect(report.migrated).toBe(true);
      expect(auxStore.getDurableAction("act_eq")?.state).toBe("completed");
      expect(auxStore.getDurableAction("act_hb_eq")?.state).toBe("completed");
      expect(auxStore.getInvocationDispatchJob("job_eq")?.state).toBe("completed");
    } finally {
      auxStore.close();
    }
  });

  test("decodes framed journal.generation and journal.batch (version 1 payload+sha256) lines", async () => {
    const dir = makeTempDir("scout-spine-v1-frames-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_v1f", endpointGcIntervalMs: 0 });
    openBridges.push(bridge);

    const payload = JSON.stringify([
      { kind: "actor.upsert", actor: { id: "actor_framed", kind: "person", displayName: "Framed", createdAt: 100 } },
    ]);
    const { createHash } = await import("node:crypto");
    const sha256 = createHash("sha256").update(payload, "utf8").digest("hex");
    writeFileSync(
      journalPath,
      [
        JSON.stringify({ kind: "journal.generation", version: 1, id: "gen-v1-test" }),
        JSON.stringify({ kind: "journal.batch", version: 1, count: 1, sha256, payload }),
      ].join("\n") + "\n",
      "utf8",
    );

    const report = migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath });
    expect(report.migrated).toBe(true);
    expect(bridge.kernel.reader.get("actor", "actor_framed").record?.displayName).toBe("Framed");
  });

  test("preserves monotonic byteOffset and entryIndex across multi-batch aux-only migration when core checkpoint is already complete", async () => {
    const dir = makeTempDir("scout-spine-aux-monotonic-");
    const journalPath = join(dir, "broker-journal.jsonl");
    const auxStore = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"), { auxOnly: true });
    const bridge = await createSpineDaemonBridge({ controlHome: dir, nodeId: "node_auxm", auxStore, endpointGcIntervalMs: 0 });
    openBridges.push(bridge);

    try {
      // Simulate pre-Wave-3C complete core checkpoint with large byteOffset & entryIndex.
      bridge.kernel.writer.commitBatch([], {
        journalSyncJson: JSON.stringify({
          version: 2,
          status: "complete",
          generationId: "gen-pre-wave3c",
          fullBlocks: 100,
          fullBlocksChainSha256: "a".repeat(64),
          tailSha256: "b".repeat(64),
          byteOffset: 250_000_000,
          entryIndex: 135_000,
          updatedAt: Date.now(),
        }),
      });

      // >256 aux entries so intermediate flushBatch() runs during aux-only pass!
      const entries: BrokerJournalEntry[] = [];
      for (let i = 0; i < 300; i += 1) {
        entries.push({
          kind: "invocation.dispatch_job.record",
          job: { id: `job_m_${i}`, invocationId: `inv_m_${i}`, state: "completed", createdAt: 100 + i, updatedAt: 200 + i } as never,
        });
      }
      writeFileSync(journalPath, encodeLegacyEntries(entries), "utf8");

      const report = migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath, auxStore });
      expect(report.migrated).toBe(true);
      expect(report.auxEntriesApplied).toBe(300);
      expect(existsSync(`${journalPath}.migrated`)).toBe(true);
    } finally {
      auxStore.close();
    }
  });

  test("boots cleanly on spine.sqlite when legacy journal migration fails on an unsupported entry kind", async () => {
    const dir = makeTempDir("scout-spine-nonfatal-migration-");
    const journalPath = join(dir, "broker-journal.jsonl");

    // 1. Seed a healthy, populated spine.sqlite first.
    const seedBridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_nonfatal",
      endpointGcIntervalMs: 0,
    });
    seedBridge.kernel.writer.commitBatch([
      {
        op: "actor.put",
        idem: "seed-actor-1",
        record: {
          id: "actor_existing",
          kind: "person",
          displayName: "Existing Operator",
          handle: "existing",
          createdAt: 1000,
        },
      },
      {
        op: "conversation.put",
        idem: "seed-conv-1",
        record: {
          id: "conv_existing",
          kind: "channel",
          title: "Healthy Channel",
          visibility: "workspace",
          shareMode: "local",
          authorityNodeId: "node_nonfatal",
          participantIds: ["actor_existing"],
          createdAt: 1000,
        },
      },
    ]);
    const seededSeq = seedBridge.kernel.reader.head().seq;
    expect(seededSeq).toBe(2);
    seedBridge.close();

    // 2. Place a legacy broker-journal.jsonl containing an unsupported entry kind next to spine.sqlite.
    const rawJournal = `${JSON.stringify({ kind: "future.unknown", id: "x1" })}\n`;
    writeFileSync(journalPath, rawJournal, "utf8");

    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const logs: string[] = [];
    try {
      // 3. createSpineDaemonBridge must NOT throw — broker boots cleanly on spine.sqlite.
      const bridge = await createSpineDaemonBridge({
        controlHome: dir,
        journalPath,
        nodeId: "node_nonfatal",
        endpointGcIntervalMs: 0,
        log: (msg) => logs.push(msg),
      });
      openBridges.push(bridge);

      // Journal is preserved untouched on disk (NOT renamed to .migrated).
      expect(existsSync(journalPath)).toBe(true);
      expect(existsSync(`${journalPath}.migrated`)).toBe(false);
      expect(readFileSync(journalPath, "utf8")).toBe(rawJournal);

      // Loud error warning logged and structured migration error exposed.
      expect(errorSpy).toHaveBeenCalled();
      expect(
        errorSpy.mock.calls.some((call) => String(call[0]).includes("legacy journal migration failed")),
      ).toBe(true);
      expect(logs.some((line) => line.includes("legacy journal migration failed"))).toBe(true);

      expect(bridge.migration.status).toBe("failed");
      expect(bridge.migration.attempted).toBe(true);
      expect(bridge.migration.migrated).toBe(false);
      expect(bridge.migration.renamedTo).toBeNull();
      expect(bridge.migration.error).toMatch(/Unsupported legacy journal entry kind "future\.unknown"/i);
      expect(bridge.migrationReport).toEqual(bridge.migration);
      expect(bridge.migrationError).toBe(bridge.migration.error);

      const snapshot = bridge.status();
      expect(snapshot.migration.status).toBe("failed");
      expect(snapshot.migration.error).toBe(bridge.migration.error);
      expect(snapshot.migrationReport).toEqual(snapshot.migration);
      expect(snapshot.migrationError).toBe(bridge.migration.error);

      // Existing Spine records remain readable.
      expect(bridge.kernel.reader.get("actor", "actor_existing").record?.displayName).toBe("Existing Operator");
      expect(bridge.kernel.reader.get("conversation", "conv_existing").record?.title).toBe("Healthy Channel");

      // Live Spine writes and HTTP /v1/head + /v1/spine/status work normally.
      const writeResult = bridge.kernel.writer.commitBatch([
        {
          op: "actor.put",
          idem: "live-actor-after-failed-migration",
          record: {
            id: "actor_live",
            kind: "agent",
            displayName: "Live Agent",
            createdAt: 2000,
          },
        },
      ]);
      expect(writeResult[0]?.seq).toBe(seededSeq + 1);
      expect(bridge.kernel.reader.head().seq).toBe(seededSeq + 1);
      expect(bridge.kernel.reader.get("actor", "actor_live").record?.displayName).toBe("Live Agent");

      const { baseUrl } = await mountOnNodeHttp(bridge);
      const headRes = await fetch(`${baseUrl}/v1/head`);
      expect(headRes.status).toBe(200);
      const headJson = (await headRes.json()) as { seq: number };
      expect(headJson.seq).toBe(seededSeq + 1);

      const statusRes = await fetch(`${baseUrl}/v1/spine/status`);
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        migration: { status: string; error: string | null };
        migrationReport: { status: string; error: string | null };
        migrationError: string | null;
      };
      expect(statusJson.migration.status).toBe("failed");
      expect(statusJson.migration.error).toMatch(/future\.unknown/);
      expect(statusJson.migrationReport).toEqual(statusJson.migration);
      expect(statusJson.migrationError).toBe(statusJson.migration.error);

      // Direct callers of migrateLegacyJournalOnce still fail closed.
      expect(() => migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath })).toThrow(
        /Unsupported legacy journal entry kind "future\.unknown"/i,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});

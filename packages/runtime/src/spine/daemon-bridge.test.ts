import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BrokerJournalEntry } from "../broker-mutations.js";
import { BrokerStartupTrafficGate } from "../broker-startup-traffic-gate.js";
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

      // Working snapshot omits historical messages from RAM while keeping nodes/actors/conversations.
      const working = store.hydrateWorkingSnapshot();
      expect(Object.keys(working.nodes)).toEqual(["node_store"]);
      expect(Object.keys(working.actors)).toEqual(["operator"]);
      expect(Object.keys(working.conversations)).toEqual(["conv_direct"]);
      expect(Object.keys(working.messages)).toEqual([]);

      // Direct Spine reads return messages and bounded activity items cleanly.
      expect([...store.readMessages(["msg_direct_1"]).keys()]).toEqual(["msg_direct_1"]);
      expect((await store.listActivityItems({ limit: 10 })).some((item) => item.messageId === "msg_direct_1")).toBe(true);
      expect(store.getCollaborationRecord("rec_direct_1")?.title).toBe("Ready?");

      // decodeLegacyJournalLine handles single entries, batches, and skips generation headers.
      expect(decodeLegacyJournalLine(JSON.stringify({ kind: "journal.generation.v1", generationId: "g1" }))).toEqual([]);
      expect(migrateLegacyJournalOnce({ kernel: bridge.kernel, journalPath: join(dir, "missing.jsonl") }).attempted).toBe(false);
    } finally {
      auxStore.close();
    }
  });
});

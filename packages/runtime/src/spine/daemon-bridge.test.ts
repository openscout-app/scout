import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrokerJournalEntry } from "../broker-journal.js";
import { encodeJournalEntries } from "../broker-journal-framing.js";
import { createSpineClient } from "../../../client/src/index.js";
import {
  createSpineDaemonBridge,
  resolveMountedSpinePath,
  resolveSpineMode,
  type SpineDaemonBridge,
} from "./daemon-bridge.js";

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
  test("resolveSpineMode defaults to off and rejects unknown modes", async () => {
    expect(resolveSpineMode({})).toBe("off");
    expect(resolveSpineMode({ OPENSCOUT_SPINE_MODE: "" })).toBe("off");
    expect(resolveSpineMode({ OPENSCOUT_SPINE_MODE: "off" })).toBe("off");
    expect(resolveSpineMode({ OPENSCOUT_SPINE_MODE: "shadow" })).toBe("shadow");
    expect(resolveSpineMode({ OPENSCOUT_SPINE_MODE: "PRIMARY" })).toBe("primary");
    expect(() => resolveSpineMode({ OPENSCOUT_SPINE_MODE: "bogus" })).toThrow(/Invalid OPENSCOUT_SPINE_MODE/);

    const dir = makeTempDir();
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_off",
      env: {},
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

    // Route collision matrix verification.
    expect(resolveMountedSpinePath("/v1/messages", "shadow")).toBeNull();
    expect(resolveMountedSpinePath("/v1/flights", "shadow")).toBeNull();
    expect(resolveMountedSpinePath("/v1/commands", "shadow")).toBeNull();
    expect(resolveMountedSpinePath("/v1/head", "shadow")).toEqual({ kind: "spine", rewrittenPath: "/v1/head" });
    expect(resolveMountedSpinePath("/v1/changes", "shadow")).toEqual({ kind: "spine", rewrittenPath: "/v1/changes" });
    expect(resolveMountedSpinePath("/v1/changes/stream", "shadow")).toEqual({ kind: "spine", rewrittenPath: "/v1/changes/stream" });
    expect(resolveMountedSpinePath("/spine/v1/messages", "shadow")).toEqual({ kind: "spine", rewrittenPath: "/v1/messages" });
    expect(resolveMountedSpinePath("/v1/spine/messages", "shadow")).toEqual({ kind: "spine", rewrittenPath: "/v1/messages" });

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
    const client = createSpineClient({ baseUrl: `${baseUrl}/spine` });
    const head = await client.head();
    expect(head.head.seq).toBe(2);
    expect(head.head.nodeId).toBe("node_shadow");

    const listed = await client.list<{ id: string; body: string }>("messages", {
      filter: { conversationId: "conv_shadow_1" },
    });
    expect(listed.items.map((m) => m.id)).toEqual(["msg_shadow_1"]);
    expect(listed.items[0]!.body).toBe("hello from legacy journal");

    const directHead = await fetch(`${baseUrl}/v1/head`);
    expect(directHead.status).toBe(200);
    expect(((await directHead.json()) as { seq: number }).seq).toBe(2);

    const prefixedGet = await fetch(`${baseUrl}/v1/spine/messages/msg_shadow_1`);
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
    expect(statusJson.head.seq).toBe(2);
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
    expect(bridge1!.migration.resultingSeq).toBe(3);

    const { baseUrl, server, fallbackHits } = await mountOnNodeHttp(bridge1!);
    const client = createSpineClient({ baseUrl });

    const migratedMsg = await client.get<{ id: string; body: string }>("messages", "msg_mig_1");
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
    expect(liveWrite.seq).toBe(4);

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

    // Second boot: spine.sqlite already has seq > 0, so one-shot migration does NOT re-run.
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
    expect(bridge2!.kernel.reader.head().seq).toBe(5);
    expect(bridge2!.status().endpointGc.enabled).toBe(true);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ConversationDefinition,
  FlightRecord,
  InvocationRequest,
  MessageRecord,
} from "@openscout/protocol";
import { openSpineKernel, type SpineKernel } from "./spine/index.js";
import { SpineBrokerStore } from "./spine-broker-store.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";

const tempDirs: string[] = [];
const kernels: SpineKernel[] = [];
const auxStores: SQLiteControlPlaneStore[] = [];

afterEach(() => {
  for (const aux of auxStores.splice(0)) {
    try { aux.close(); } catch {}
  }
  for (const kernel of kernels.splice(0)) {
    try { kernel.close(); } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Seam 7 PR 3: zero core aux double-writes (conversation, message, flight)", () => {
  test("commitEntries writes zero rows to aux conversations, messages, flights, and thread_events while preserving Spine and budget_usage_events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-seam7-zero-dw-"));
    tempDirs.push(dir);
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node-1", heartbeatMs: 0 });
    kernels.push(kernel);
    const aux = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"), { auxOnly: true });
    auxStores.push(aux);
    const store = new SpineBrokerStore({ kernel, aux });

    const conv: ConversationDefinition = {
      id: "conv-zero-dw",
      kind: "channel",
      title: "Zero Double-Write Channel",
      visibility: "workspace",
      shareMode: "shared",
      authorityNodeId: "node-1",
      participantIds: ["operator", "agent-1"],
    };
    const msg: MessageRecord = {
      id: "msg-zero-dw-1",
      conversationId: conv.id,
      actorId: "operator",
      originNodeId: "node-1",
      class: "agent",
      body: "Hello Spine-only world",
      visibility: "workspace",
      policy: "durable",
      createdAt: 1_700_000_000_000,
    };
    const inv: InvocationRequest = {
      id: "inv-zero-dw-1",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "agent-1",
      action: "consult",
      task: "reply",
      conversationId: conv.id,
      messageId: msg.id,
      ensureAwake: true,
      stream: false,
      createdAt: 1_700_000_001_000,
    };
    const flight: FlightRecord = {
      id: "flt-zero-dw-1",
      invocationId: inv.id,
      requesterId: "operator",
      targetAgentId: "agent-1",
      state: "completed",
      summary: "Replied",
      startedAt: 1_700_000_001_000,
      completedAt: 1_700_000_002_000,
      metadata: {
        harness: "claude",
        model: "claude-haiku-4-5",
        usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125, costUsd: 0.0005 },
      },
    };

    await store.commitEntries(
      [
        { kind: "conversation.upsert", conversation: conv },
        { kind: "message.record", message: msg },
        { kind: "invocation.record", invocation: inv },
        { kind: "flight.record", flight },
      ],
      async () => {},
    );

    // Core reads come cleanly from Spine.
    expect(store.getConversation(conv.id)?.title).toBe("Zero Double-Write Channel");
    expect(store.getMessage(msg.id)?.body).toBe("Hello Spine-only world");
    expect(store.getFlight(flight.id)?.state).toBe("completed");
    const snap = await store.getThreadSnapshot(conv.id);
    expect(snap?.messages).toHaveLength(1);
    expect(snap?.latestSeq).toBe(2);

    // Aux core tables received ZERO rows.
    for (const table of ["conversations", "messages", "flights", "thread_events"]) {
      const count = aux.readerDb.query<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count;
      expect(count).toBe(0);
    }

    // Aux budget_usage_events still received the flight's usage.
    const budgetCount = aux.readerDb.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM budget_usage_events WHERE flight_id = ?1",
    ).get(flight.id)!.count;
    expect(budgetCount).toBe(1);
  });

  test("legacy aux thread_events hydrate updated message bodies from Spine instead of replaying stale aux text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-seam7-stale-body-"));
    tempDirs.push(dir);
    const auxPath = join(dir, "control-plane.sqlite");
    const spinePath = join(dir, "spine.sqlite");

    const conv: ConversationDefinition = {
      id: "conv-hydrate",
      kind: "direct",
      title: "Hydrate",
      visibility: "workspace",
      shareMode: "shared",
      authorityNodeId: "node-1",
      participantIds: ["operator", "agent-1"],
    };
    const originalMsg: MessageRecord = {
      id: "msg-corrected-1",
      conversationId: conv.id,
      actorId: "operator",
      originNodeId: "node-1",
      class: "agent",
      body: "Original pre-cut body",
      visibility: "workspace",
      policy: "durable",
      createdAt: 1_700_000_000_000,
    };

    // Seed pre-upgrade aux thread_event (seq 1) with the original body.
    const legacyAux = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    legacyAux.upsertConversation(conv);
    legacyAux.recordMessage(originalMsg);
    legacyAux.close();

    const kernel = openSpineKernel({ dbPath: spinePath, nodeId: "node-1", heartbeatMs: 0 });
    kernels.push(kernel);
    const aux = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    auxStores.push(aux);
    const store = new SpineBrokerStore({ kernel, aux });

    // Correct the message in Spine directly (without creating a second Spine thread_event
    // for the same message), then append a new post-cut message at seq 2 in Spine.
    kernel.createShadowMirror().mirrorEntries([
      { kind: "conversation.upsert", conversation: conv },
      { kind: "message.record", message: { ...originalMsg, body: "Corrected Spine body" } },
    ]);
    await store.commitEntries(
      [
        {
          kind: "message.record",
          message: {
            ...originalMsg,
            id: "msg-after-cut-2",
            body: "Second message",
            createdAt: 1_700_000_005_000,
          },
        },
      ],
      async () => {},
    );

    const events = await store.listThreadEvents({ conversationId: conv.id, afterSeq: 0 });
    const first = events.find((e) => e.seq === 1);
    expect((first?.payload as { message?: { body?: string } })?.message?.body).toBe("Corrected Spine body");
  });
});

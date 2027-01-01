import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ConversationDefinition,
  FlightRecord,
  InvocationRequest,
  MessageRecord,
  ThreadEventEnvelope,
} from "@openscout/protocol";

import { SpineBrokerStore } from "./spine-broker-store.js";
import { openSpineKernel } from "./spine/index.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";

const roots = new Set<string>();

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
});

function createHarness(options: { withAux?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "openscout-seam6-"));
  roots.add(root);
  const kernel = openSpineKernel({ dbPath: join(root, "spine.sqlite"), nodeId: "node-1" });
  const aux = options.withAux ? new SQLiteControlPlaneStore(join(root, "control-plane.sqlite")) : null;
  const published: ThreadEventEnvelope[] = [];
  const store = new SpineBrokerStore({
    kernel,
    aux,
    threadEvents: {
      publish: (events) => { published.push(...events); },
    },
  });
  return {
    root,
    kernel,
    aux,
    store,
    published,
    close: () => {
      aux?.close();
      kernel.close();
    },
  };
}

async function seedActorsAndChannel(
  store: SpineBrokerStore,
  shareMode: ConversationDefinition["shareMode"] = "shared",
) {
  await store.commitEntries([
    {
      kind: "node.upsert",
      node: {
        id: "node-1",
        meshId: "mesh-1",
        name: "Local",
        advertiseScope: "local",
        registeredAt: 1_000,
      },
    },
    { kind: "actor.upsert", actor: { id: "actor-1", kind: "person", displayName: "Maya" } },
    { kind: "actor.upsert", actor: { id: "actor-2", kind: "agent", displayName: "Codex" } },
    {
      kind: "conversation.upsert",
      conversation: {
        id: "chn-1",
        kind: "channel",
        title: "general",
        visibility: "workspace",
        shareMode,
        authorityNodeId: "node-1",
        participantIds: ["actor-1", "actor-2"],
      },
    },
    {
      kind: "conversation.upsert",
      conversation: {
        id: "thr-1",
        kind: "thread",
        title: "reply thread",
        visibility: "workspace",
        shareMode,
        authorityNodeId: "node-1",
        parentConversationId: "chn-1",
        participantIds: ["actor-1", "actor-2"],
      },
    },
    {
      kind: "conversation.upsert",
      conversation: {
        id: "chn-other",
        kind: "channel",
        title: "other",
        visibility: "workspace",
        shareMode: "shared",
        authorityNodeId: "node-1",
        participantIds: ["actor-1"],
      },
    },
  ]);
}

describe("Seam 6: Spine-authoritative thread-events, thread-snapshot, and reactions", () => {
  test("thread-events, thread-snapshot, and reactions work with zero aux SQLite", async () => {
    const h = createHarness({ withAux: false });
    try {
      await seedActorsAndChannel(h.store, "shared");

      const m1: MessageRecord = {
        id: "m1",
        conversationId: "chn-1",
        actorId: "actor-1",
        originNodeId: "node-1",
        class: "agent",
        body: "kick off seam 6",
        visibility: "workspace",
        policy: "durable",
        createdAt: 1_700_000_001_000,
      };
      const m2: MessageRecord = {
        id: "m2",
        conversationId: "chn-1",
        actorId: "actor-2",
        originNodeId: "node-1",
        class: "agent",
        body: "replying to kick off",
        replyToMessageId: "m1",
        visibility: "workspace",
        policy: "durable",
        createdAt: 1_700_000_002_000,
      };
      const mThread: MessageRecord = {
        id: "m-thread",
        conversationId: "thr-1",
        actorId: "actor-2",
        originNodeId: "node-1",
        class: "agent",
        body: "inside child thread",
        visibility: "workspace",
        policy: "durable",
        createdAt: 1_700_000_002_500,
      };
      const inv1: InvocationRequest = {
        id: "inv-1",
        requesterId: "actor-1",
        requesterNodeId: "node-1",
        targetAgentId: "actor-2",
        conversationId: "chn-1",
        action: "consult",
        task: "check seam 6",
        collaboration: { mode: "none" },
        ensureAwake: true,
        stream: false,
        createdAt: 1_700_000_003_000,
      };
      const fltRunning: FlightRecord = {
        id: "flt-1",
        invocationId: "inv-1",
        requesterId: "actor-1",
        targetAgentId: "actor-2",
        state: "running",
        summary: "working on seam 6",
        startedAt: 1_700_000_003_100,
      };
      const invDone: InvocationRequest = {
        ...inv1,
        id: "inv-2",
        createdAt: 1_700_000_003_500,
      };
      const fltDone: FlightRecord = {
        id: "flt-2",
        invocationId: "inv-2",
        requesterId: "actor-1",
        targetAgentId: "actor-2",
        state: "completed",
        summary: "done",
        startedAt: 1_700_000_003_500,
        completedAt: 1_700_000_004_000,
      };

      await h.store.commitEntries([
        { kind: "message.record", message: m1 },
        { kind: "message.record", message: m2 },
        { kind: "message.record", message: mThread },
        { kind: "invocation.record", invocation: inv1 },
        { kind: "flight.record", flight: fltRunning },
        { kind: "invocation.record", invocation: invDone },
        { kind: "flight.record", flight: fltDone },
      ]);

      // 1. thread-events: oldest, latest, list, hydrated payloads & notifications
      expect(await h.store.oldestThreadSeq("chn-1")).toBe(1);
      expect(await h.store.latestThreadSeq("chn-1")).toBe(4);
      const events = await h.store.listThreadEvents({ conversationId: "chn-1", afterSeq: 0, limit: 20 });
      expect(events.map((e) => [e.seq, e.kind])).toEqual([
        [1, "message.posted"],
        [2, "message.posted"],
        [3, "flight.updated"],
        [4, "flight.updated"],
      ]);
      expect((events[0]!.payload as { message: MessageRecord }).message.body).toBe("kick off seam 6");
      expect(events[1]!.notification?.reason).toBe("thread_reply");
      expect(events[1]!.notification?.targetActorIds).toEqual(["actor-1"]);
      expect(events[3]!.notification?.reason).toBe("flight_completed");
      expect(events[3]!.notification?.targetActorIds).toEqual(["actor-1"]);

      // Live publisher received the exact same Spine events (4 in chn-1 + 1 in thr-1)
      expect(h.published).toHaveLength(5);

      // 2. thread-snapshot: conversation + latestSeq + messages + active flights only
      const snap = await h.store.getThreadSnapshot("chn-1");
      expect(snap).not.toBeNull();
      expect(snap!.conversation.id).toBe("chn-1");
      expect(snap!.latestSeq).toBe(4);
      expect((snap!.messages as MessageRecord[]).map((m) => m.id)).toEqual(["m1", "m2"]);
      expect((snap!.activeFlights as FlightRecord[]).map((f) => f.id)).toEqual(["flt-1"]);
      expect(await h.store.getThreadSnapshot("does-not-exist")).toBeNull();

      // 3. message_reactions: direct channel + child thread + idempotency + 404 guards
      expect(h.store.upsertMessageReaction({
        channelId: "chn-1",
        messageId: "m1",
        actorId: "actor-1",
        emoji: "👍",
        createdAt: 100,
      })).toEqual({ replayed: false });
      expect(h.store.upsertMessageReaction({
        channelId: "chn-1",
        messageId: "m1",
        actorId: "actor-1",
        emoji: "👍",
        createdAt: 200,
      })).toEqual({ replayed: true });
      expect(h.store.upsertMessageReaction({
        channelId: "chn-1",
        messageId: "m-thread",
        actorId: "actor-2",
        emoji: "🔥",
        createdAt: 150,
      })).toEqual({ replayed: false });

      expect(h.store.listMessageReactions("chn-1")).toEqual([
        { messageId: "m1", actorId: "actor-1", emoji: "👍", createdAt: 100 },
        { messageId: "m-thread", actorId: "actor-2", emoji: "🔥", createdAt: 150 },
      ]);

      expect(() => h.store.upsertMessageReaction({
        channelId: "chn-other",
        messageId: "m1",
        actorId: "actor-1",
        emoji: "🎉",
        createdAt: 300,
      })).toThrow("message is not in this channel");
      expect(() => h.store.upsertMessageReaction({
        channelId: "chn-1",
        messageId: "missing-msg",
        actorId: "actor-1",
        emoji: "🎉",
        createdAt: 300,
      })).toThrow("message not found");
      expect(() => h.store.upsertMessageReaction({
        channelId: "chn-1",
        messageId: "m1",
        actorId: "missing-actor",
        emoji: "🎉",
        createdAt: 300,
      })).toThrow("actor not found");

      expect(h.store.removeMessageReaction({
        channelId: "chn-1",
        messageId: "m1",
        actorId: "actor-1",
        emoji: "👍",
      })).toEqual({ replayed: false });
      expect(h.store.removeMessageReaction({
        channelId: "chn-1",
        messageId: "m1",
        actorId: "actor-1",
        emoji: "👍",
      })).toEqual({ replayed: true });
      expect(h.store.listMessageReactions("chn-1")).toEqual([
        { messageId: "m-thread", actorId: "actor-2", emoji: "🔥", createdAt: 150 },
      ]);
    } finally {
      h.close();
    }
  });

  test("works even when aux SQLite is present with zero rows in conversations/messages/flights/actors", async () => {
    const h = createHarness({ withAux: true });
    try {
      await seedActorsAndChannel(h.store, "summary");
      await h.store.commitEntries([
        {
          kind: "message.record",
          message: {
            id: "m-sum",
            conversationId: "chn-1",
            actorId: "actor-1",
            originNodeId: "node-1",
            class: "agent",
            body: "summary mode body",
            visibility: "workspace",
            policy: "durable",
            createdAt: 1_700_000_010_000,
          },
        },
      ]);

      // Wipe aux canonical tables to simulate disabled double-writes (PRAGMA foreign_keys = OFF).
      const auxDb = h.aux!.writerDb;
      auxDb.exec("PRAGMA foreign_keys = OFF;");
      auxDb.exec("DELETE FROM thread_events; DELETE FROM message_reactions; DELETE FROM messages; DELETE FROM flights; DELETE FROM conversations; DELETE FROM actors; DELETE FROM nodes;");
      auxDb.exec("PRAGMA foreign_keys = ON;");

      const snap = await h.store.getThreadSnapshot("chn-1");
      expect(snap).not.toBeNull();
      expect(snap!.latestSeq).toBe(1);
      expect(snap!.messages).toHaveLength(1);
      expect((snap!.messages[0] as { summary: string }).summary).toBe("summary mode body");

      const events = await h.store.listThreadEvents({ conversationId: "chn-1" });
      expect(events).toHaveLength(1);
      expect(events[0]!.seq).toBe(1);

      // Reaction succeeds without hitting aux FK constraints on empty aux tables!
      expect(h.store.upsertMessageReaction({
        channelId: "chn-1",
        messageId: "m-sum",
        actorId: "actor-1",
        emoji: "✅",
        createdAt: 500,
      })).toEqual({ replayed: false });
      expect(h.store.listMessageReactions("chn-1")).toEqual([
        { messageId: "m-sum", actorId: "actor-1", emoji: "✅", createdAt: 500 },
      ]);
    } finally {
      h.close();
    }
  });

  test("continues seq monotonically past pre-upgrade aux thread_events and merges legacy reactions", async () => {
    const h = createHarness({ withAux: true });
    try {
      // Seed pre-upgrade rows directly into aux SQLite (and matching base entities in Spine)
      const aux = h.aux!;
      const node = { id: "node-1", meshId: "mesh-1", name: "Local", advertiseScope: "local" as const, registeredAt: 1_000 };
      const actor1 = { id: "actor-1", kind: "person" as const, displayName: "Maya" };
      const conv: ConversationDefinition = {
        id: "chn-1",
        kind: "channel",
        title: "general",
        visibility: "workspace",
        shareMode: "shared",
        authorityNodeId: "node-1",
        participantIds: ["actor-1"],
      };
      const oldMsg: MessageRecord = {
        id: "m-old",
        conversationId: "chn-1",
        actorId: "actor-1",
        originNodeId: "node-1",
        class: "agent",
        body: "pre-upgrade message",
        visibility: "workspace",
        policy: "durable",
        createdAt: 1_700_000_000_000,
      };
      aux.upsertNode(node);
      aux.upsertActor(actor1);
      aux.upsertConversation(conv);
      aux.recordMessage(oldMsg);
      aux.upsertMessageReaction({
        channelId: "chn-1",
        messageId: "m-old",
        actorId: "actor-1",
        emoji: "🏛️",
        createdAt: 10,
      });

      // Mirror base entities to Spine without populating Spine's thread_event table
      const spineOnly = new SpineBrokerStore({ kernel: h.kernel, aux: null });
      await spineOnly.commitEntries([
        { kind: "node.upsert", node },
        { kind: "actor.upsert", actor: actor1 },
        { kind: "conversation.upsert", conversation: conv },
        { kind: "message.record", message: oldMsg },
      ]);
      // Clear Spine's thread_event table to simulate a pre-Seam-6 upgrade store
      h.kernel.writer.db.exec("DELETE FROM thread_event;");

      expect(aux.latestThreadSeq("chn-1")).toBe(1);

      // Now commit a new message through SpineBrokerStore
      await h.store.commitEntries([
        {
          kind: "message.record",
          message: {
            id: "m-new",
            conversationId: "chn-1",
            actorId: "actor-1",
            originNodeId: "node-1",
            class: "agent",
            body: "post-upgrade message",
            visibility: "workspace",
            policy: "durable",
            createdAt: 1_700_000_005_000,
          },
        },
      ]);

      // Spine seq must advance to 2, not reset to 1!
      expect(await h.store.latestThreadSeq("chn-1")).toBe(2);
      expect(await h.store.oldestThreadSeq("chn-1")).toBe(1);
      const merged = await h.store.listThreadEvents({ conversationId: "chn-1", afterSeq: 0 });
      expect(merged.map((e) => e.seq)).toEqual([1, 2]);

      // Add a new Spine reaction and confirm merge + legacy removal
      h.store.upsertMessageReaction({
        channelId: "chn-1",
        messageId: "m-new",
        actorId: "actor-1",
        emoji: "🚀",
        createdAt: 20,
      });
      expect(h.store.listMessageReactions("chn-1")).toEqual([
        { messageId: "m-old", actorId: "actor-1", emoji: "🏛️", createdAt: 10 },
        { messageId: "m-new", actorId: "actor-1", emoji: "🚀", createdAt: 20 },
      ]);
      expect(h.store.removeMessageReaction({
        channelId: "chn-1",
        messageId: "m-old",
        actorId: "actor-1",
        emoji: "🏛️",
      })).toEqual({ replayed: false });
      expect(h.store.listMessageReactions("chn-1")).toEqual([
        { messageId: "m-new", actorId: "actor-1", emoji: "🚀", createdAt: 20 },
      ]);
    } finally {
      h.close();
    }
  });

  test("pruneThreadEvents deletes aged rows while retaining latest seq per conversation", async () => {
    const h = createHarness({ withAux: false });
    try {
      await seedActorsAndChannel(h.store, "shared");
      await h.store.commitEntries([
        {
          kind: "message.record",
          message: {
            id: "m1",
            conversationId: "chn-1",
            actorId: "actor-1",
            originNodeId: "node-1",
            class: "agent",
            body: "old 1",
            visibility: "workspace",
            policy: "durable",
            createdAt: 1_700_000_001_000,
          },
        },
        {
          kind: "message.record",
          message: {
            id: "m2",
            conversationId: "chn-1",
            actorId: "actor-1",
            originNodeId: "node-1",
            class: "agent",
            body: "old 2",
            visibility: "workspace",
            policy: "durable",
            createdAt: 1_700_000_002_000,
          },
        },
      ]);

      expect(await h.store.latestThreadSeq("chn-1")).toBe(2);
      const deleted = h.store.pruneThreadEvents({ cutoff: 1_700_000_010_000, maxRows: 100 });
      expect(deleted).toBe(1);
      expect(await h.store.latestThreadSeq("chn-1")).toBe(2);
      expect(await h.store.oldestThreadSeq("chn-1")).toBe(2);
    } finally {
      h.close();
    }
  });
});

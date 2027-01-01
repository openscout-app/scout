import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  CollaborationEvent,
  CollaborationRecord,
  ConversationDefinition,
  FlightRecord,
  InvocationRequest,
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

function createStore(): { store: SpineBrokerStore; kernel: SpineKernel; aux: SQLiteControlPlaneStore } {
  const dir = mkdtempSync(join(tmpdir(), "openscout-seam7-prep-"));
  tempDirs.push(dir);
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node-1", heartbeatMs: 0 });
  kernels.push(kernel);
  const aux = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"), { auxOnly: true });
  auxStores.push(aux);
  const store = new SpineBrokerStore({ kernel, aux });
  return { store, kernel, aux };
}

function makeConversation(id: string, overrides: Partial<ConversationDefinition> = {}): ConversationDefinition {
  return {
    id,
    kind: "channel",
    title: id,
    visibility: "workspace",
    shareMode: "shared",
    authorityNodeId: "node-1",
    participantIds: ["operator", "agent-1"],
    ...overrides,
  };
}

describe("Seam 7 prep: budget extraction, Spine collab thread events, and Spine includeThreads", () => {
  test("recordFlightBudgetUsage records budget_usage_events without needing a row in aux flights", () => {
    const { aux } = createStore();
    const flight: FlightRecord = {
      id: "flt-budget-1",
      invocationId: "inv-budget-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      state: "completed",
      startedAt: 1_700_000_000_000,
      completedAt: 1_700_000_002_000,
      metadata: {
        harness: "claude",
        model: "claude-haiku-4-5",
        usage: {
          inputTokens: 1200,
          outputTokens: 340,
          totalTokens: 1540,
          costUsd: 0.0025,
        },
      },
    };
    const invocation: InvocationRequest = {
      id: "inv-budget-1",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "agent-1",
      action: "consult",
      task: "check",
      conversationId: "conv-1",
      messageId: "msg-1",
      collaborationRecordId: "work-1",
      ensureAwake: true,
      stream: false,
      createdAt: 1_700_000_000_000,
    };

    aux.recordFlightBudgetUsage(flight, invocation);

    const auxFlightsCount = aux.readerDb.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM flights",
    ).get()!.count;
    expect(auxFlightsCount).toBe(0);

    const usageRows = aux.readerDb.query<{
      flight_id: string;
      work_id: string | null;
      conversation_id: string | null;
      message_id: string | null;
      input_tokens: number | null;
      output_tokens: number | null;
    }>(
      "SELECT flight_id, work_id, conversation_id, message_id, input_tokens, output_tokens FROM budget_usage_events WHERE flight_id = ?1",
    ).all("flt-budget-1");

    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toEqual({
      flight_id: "flt-budget-1",
      work_id: "work-1",
      conversation_id: "conv-1",
      message_id: "msg-1",
      input_tokens: 1200,
      output_tokens: 340,
    });
  });

  test("same-batch conversation + collaboration record/event writes Spine thread_events with zero aux thread_events", async () => {
    const { store, aux } = createStore();
    const conv = makeConversation("conv-collab-batch");
    const question: CollaborationRecord = {
      id: "q-1",
      kind: "question",
      state: "open",
      acceptanceState: "none",
      title: "Which port?",
      summary: "Need port confirmation",
      createdById: "operator",
      askedById: "operator",
      ownerId: "agent-1",
      nextMoveOwnerId: "agent-1",
      conversationId: conv.id,
      createdAt: 1_700_000_001_000,
      updatedAt: 1_700_000_001_000,
    };
    const collabEvent: CollaborationEvent = {
      id: "ce-1",
      recordId: question.id,
      recordKind: "question",
      kind: "note",
      actorId: "operator",
      summary: "Checking local config",
      at: 1_700_000_002_000,
    };

    // Commit conversation, question, and event in ONE batch.
    // Previously aux ran before conversation.upsert so collab thread events returned [].
    await store.commitEntries(
      [
        { kind: "conversation.upsert", conversation: conv },
        { kind: "collaboration.record", record: question },
        { kind: "collaboration.event.record", event: collabEvent },
      ],
      async () => {},
    );

    const events = await store.listThreadEvents({ conversationId: conv.id, afterSeq: 0 });
    expect(events.map((e) => e.kind)).toEqual(["collaboration.upserted", "collaboration.event.appended"]);
    expect(events[0]!.notification?.reason).toBe("next_move");
    expect(events[0]!.notification?.targetActorIds).toEqual(["agent-1"]);

    // Verify aux thread_events received ZERO rows in spinePrimary mode.
    const auxThreadEventCount = aux.readerDb.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM thread_events",
    ).get()!.count;
    expect(auxThreadEventCount).toBe(0);
  });

  test("collaboration thread events succeed when aux conversations table is completely empty", async () => {
    const { store, aux } = createStore();
    const conv = makeConversation("conv-spine-only");
    await store.commitEntries([{ kind: "conversation.upsert", conversation: conv }], async () => {});

    // Simulate future Seam 7 cut where conversation.upsert no longer writes to aux.
    aux.writerDb.query("DELETE FROM conversations").run();
    expect(aux.readerDb.query<{ count: number }>("SELECT COUNT(*) AS count FROM conversations").get()!.count).toBe(0);

    const question: CollaborationRecord = {
      id: "q-spine-only",
      kind: "question",
      state: "open",
      acceptanceState: "none",
      title: "Ready to ship?",
      createdById: "operator",
      askedById: "operator",
      nextMoveOwnerId: "agent-1",
      conversationId: conv.id,
      createdAt: 1_700_000_010_000,
      updatedAt: 1_700_000_010_000,
    };
    const collabEvent: CollaborationEvent = {
      id: "ce-spine-only",
      recordId: question.id,
      recordKind: "question",
      kind: "comment",
      actorId: "agent-1",
      summary: "All checks green",
      at: 1_700_000_011_000,
    };

    await store.commitEntries(
      [
        { kind: "collaboration.record", record: question },
        { kind: "collaboration.event.record", event: collabEvent },
      ],
      async () => {},
    );

    const events = await store.listThreadEvents({ conversationId: conv.id, afterSeq: 0 });
    expect(events.map((e) => e.kind)).toEqual(["collaboration.upserted", "collaboration.event.appended"]);
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
  });

  test("listCollaborationRecords with includeThreads finds questions in Spine-only child threads", async () => {
    const { store, aux } = createStore();
    const parent = makeConversation("conv-parent");
    const child = makeConversation("conv-child-thread", {
      kind: "thread",
      parentConversationId: parent.id,
    });
    const unrelated = makeConversation("conv-unrelated");

    await store.commitEntries(
      [
        { kind: "conversation.upsert", conversation: parent },
        { kind: "conversation.upsert", conversation: child },
        { kind: "conversation.upsert", conversation: unrelated },
      ],
      async () => {},
    );

    // Wipe aux conversations so only Spine knows parent -> child thread relationship.
    aux.writerDb.query("DELETE FROM conversations").run();

    const makeQuestion = (id: string, conversationId: string, ts: number): CollaborationRecord => ({
      id,
      kind: "question",
      state: "open",
      acceptanceState: "none",
      title: `Question ${id}`,
      createdById: "operator",
      askedById: "operator",
      conversationId,
      createdAt: ts,
      updatedAt: ts,
    });

    await store.commitEntries(
      [
        { kind: "collaboration.record", record: makeQuestion("q-parent", parent.id, 1_700_000_020_000) },
        { kind: "collaboration.record", record: makeQuestion("q-child", child.id, 1_700_000_021_000) },
        { kind: "collaboration.record", record: makeQuestion("q-other", unrelated.id, 1_700_000_022_000) },
      ],
      async () => {},
    );

    const withThreads = store.listCollaborationRecords({
      conversationId: parent.id,
      includeThreads: true,
    });
    expect(withThreads.map((r) => r.id).sort()).toEqual(["q-child", "q-parent"]);

    const parentOnly = store.listCollaborationRecords({
      conversationId: parent.id,
      includeThreads: false,
    });
    expect(parentOnly.map((r) => r.id)).toEqual(["q-parent"]);
  });
});

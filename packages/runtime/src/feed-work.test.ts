import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Database } from "bun:sqlite";
import { FEED_WORK_LIMITS, type WorkItemRecord } from "@openscout/protocol";

import { feedWorkRead, handleFeedWorkRoute } from "./broker-feed-work-http.js";
import {
  FEED_WORK_SQL,
  feedWorkLimit,
  projectFeedWorkRow,
  queryFeedWork,
  queryFeedWorkFromSpine,
  readFeedPresentation,
  type FeedWorkRow,
} from "./feed-work.js";
import { openSpineKernel } from "./spine/index.js";
import { SpineBrokerStore } from "./spine-broker-store.js";
import { openControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";
import { assertPlan, counted, plan } from "./sql-gate.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const OPERATORS = ["operator"];

/** A real control plane: an agent with an endpoint, a conversation, and work items written through the store. */
function controlPlane() {
  const root = mkdtempSync(join(tmpdir(), "openscout-feed-work-"));
  roots.push(root);
  const dbPath = join(root, "control-plane.sqlite");
  const store = new SQLiteControlPlaneStore(dbPath);
  store.upsertNode({ id: "node-1", meshId: "mesh-1", name: "Test node", advertiseScope: "local", registeredAt: 1 });
  store.upsertActor({ id: "operator", kind: "person", displayName: "Operator" });
  store.upsertActor({ id: "agent-1", kind: "agent", displayName: "Agent One" });
  store.upsertAgent({
    id: "agent-1", kind: "agent", definitionId: "agent-1", displayName: "Agent One", agentClass: "general",
    capabilities: ["chat"], wakePolicy: "on_demand", homeNodeId: "node-1", authorityNodeId: "node-1", advertiseScope: "local",
  });
  store.upsertEndpoint({
    id: "endpoint-1", agentId: "agent-1", nodeId: "node-1", harness: "claude", transport: "claude_stream_json" as never,
    state: "active", sessionId: "session-1", cwd: "/repo-wt", projectRoot: "/repo", metadata: { branch: "fix/header" },
  });
  store.upsertConversation({
    id: "conv-1", kind: "direct", title: "Direct", visibility: "private", shareMode: "local",
    authorityNodeId: "node-1", participantIds: ["agent-1", "operator"],
  });
  const message = (id: string, actorId: string, body: string, createdAt: number, extra: Record<string, unknown> = {}) =>
    store.recordMessage({ id, conversationId: "conv-1", actorId, originNodeId: "node-1", class: "agent", body, visibility: "private", policy: "durable", createdAt, ...extra });
  const work = (id: string, state: WorkItemRecord["state"], at: number, invocationId?: string) =>
    store.recordCollaborationRecord({
      id, kind: "work_item", title: `Work ${id}`, state, acceptanceState: "none", createdById: "operator", ownerId: "agent-1",
      nextMoveOwnerId: "operator", requestedById: "operator", conversationId: "conv-1", createdAt: at, updatedAt: at,
      ...(invocationId ? { metadata: { lastInvocationId: invocationId } } : {}),
    } as WorkItemRecord);
  const read = () => openControlPlaneSqliteDatabase(dbPath, { readonly: true, create: false });
  return { store, message, work, read };
}

describe("queryFeedWork", () => {
  test("a finished turn comes with its owner's reply, where it worked, and the operator's next line", () => {
    const cp = controlPlane();
    cp.message("ask-1", "operator", "Fix the header.", 1_000);
    // The runtime writes the work item before its invocation; the store keeps the link only to a record it has.
    cp.work("w1", "done", 2_000, "inv-1");
    cp.store.recordInvocation({
      id: "inv-1", requesterId: "operator", requesterNodeId: "node-1", targetAgentId: "agent-1", action: "consult",
      task: "Fix the header.", collaborationRecordId: "w1", messageId: "ask-1", ensureAwake: true, stream: false, createdAt: 1_000,
    });
    cp.message("reply-1", "agent-1", "Fixed the header.", 1_900, { replyToMessageId: "ask-1" });
    cp.message("op-1", "operator", "Looks good.", 2_500);

    const { tasks, gone } = queryFeedWork(cp.read(), { mode: "window", since: 0, limit: -1 }, OPERATORS);
    expect(gone).toEqual([]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: "w1", state: "done", operatorAsked: true, ownerId: "agent-1", ownerName: "Agent One",
      harness: "claude", cwd: "/repo-wt", projectRoot: "/repo", branch: "fix/header",
      replyId: "reply-1", reply: "Fixed the header.", finishedAt: 1_900,
      operator: { id: "op-1", text: "Looks good.", at: 2_500 },
      presentation: { status: "missing", title: null, caption: null },
    });
  });

  test("each turn names the endpoint its session ran on, which holds when the session id is promoted", () => {
    const cp = controlPlane();
    const turn = (n: number, sessionId: string, at: number) => {
      cp.message(`ask-${n}`, "operator", `Ask ${n}.`, at - 500);
      cp.work(`w${n}`, "done", at, `inv-${n}`);
      cp.store.recordInvocation({
        id: `inv-${n}`, requesterId: "operator", requesterNodeId: "node-1", targetAgentId: "agent-1", action: "consult",
        task: `Ask ${n}.`, collaborationRecordId: `w${n}`, messageId: `ask-${n}`, ensureAwake: true, stream: false, createdAt: at - 500,
      });
      cp.store.recordFlight({
        id: `flt-${n}`, invocationId: `inv-${n}`, requesterId: "operator", targetAgentId: "agent-1", state: "completed",
        metadata: { sessionTrace: [{ sessionId, endpointId: "endpoint.session-a.tmux", startedAt: at - 400, lastAcknowledgedAt: at - 400 }] },
      } as never);
    };
    // The first turn records Scout's routing id; a later one, the harness id learned mid-run.
    turn(1, "session-a", 2_000);
    turn(2, "harness-uuid", 4_000);

    const byId = new Map(queryFeedWork(cp.read(), { mode: "window", since: 0, limit: -1 }, OPERATORS).tasks.map((task) => [task.id, task]));
    expect(byId.get("w1")).toMatchObject({ sessionId: "session-a", endpointId: "endpoint.session-a.tmux" });
    expect(byId.get("w2")).toMatchObject({ sessionId: "harness-uuid", endpointId: "endpoint.session-a.tmux" });
  });

  test("a turn with no flight names no endpoint", () => {
    const cp = controlPlane();
    cp.work("w-bare", "done", 2_000);
    expect(queryFeedWork(cp.read(), { mode: "window", since: 0, limit: -1 }, OPERATORS).tasks[0]).toMatchObject({ sessionId: null, endpointId: null });
  });

  test("an item in a state a feed does not keep comes back as gone", () => {
    const cp = controlPlane();
    cp.work("w-open", "open", 2_000);
    cp.work("w-done", "done", 2_000);
    const { tasks, gone } = queryFeedWork(cp.read(), { mode: "window", since: 0, limit: -1 }, OPERATORS);
    expect(tasks.map((task) => task.id)).toEqual(["w-done"]);
    expect(gone).toEqual(["w-open"]);
  });

  test("a window slice stops before its end", () => {
    const cp = controlPlane();
    cp.work("w-early", "done", 1_000);
    cp.work("w-late", "done", 3_000);
    const ids = (until?: number) => queryFeedWork(cp.read(), { mode: "window", since: 0, until, limit: -1 }, OPERATORS).tasks.map((task) => task.id).sort();
    expect(ids()).toEqual(["w-early", "w-late"]);
    expect(ids(3_000)).toEqual(["w-early"]);
  });

  test("a changed read takes items changed since the mark, and those whose conversation moved since it", () => {
    const cp = controlPlane();
    cp.work("w-old", "done", 1_000);
    expect(queryFeedWork(cp.read(), { mode: "changed", mark: 5_000, since: 0, limit: -1 }, OPERATORS).tasks).toEqual([]);
    cp.message("late", "operator", "One more thing.", 6_000);
    expect(queryFeedWork(cp.read(), { mode: "changed", mark: 5_000, since: 0, limit: -1 }, OPERATORS).tasks.map((task) => task.id)).toEqual(["w-old"]);
    // Older than the window: left out however its conversation moved.
    expect(queryFeedWork(cp.read(), { mode: "changed", mark: 5_000, since: 2_000, limit: -1 }, OPERATORS).tasks).toEqual([]);
  });
});

describe("projection", () => {
  const row = (partial: Partial<FeedWorkRow> = {}): FeedWorkRow => ({
    id: "w1", title: "Work", state: "review", acceptance_state: null, owner_id: "agent-1", owner_name: null, conversation_id: "c",
    parent_id: null, parent_title: null, created_at: "100", updated_at: 200, requested_by: "Arach", placement_revision: 3,
    presentation: null, reply_id: null, reply_body: "  ", reply_at: null, operator_id: null, operator_body: null, operator_at: null,
    harness: null, session_id: null, endpoint_id: null, cwd: null, project_root: null, branch: "  ", asked_from: null, ...partial,
  });

  test("an ask by any configured operator id counts as the operator's, and blank text reads as none", () => {
    const task = projectFeedWorkRow(row(), ["operator", "Arach"])!;
    expect(task).toMatchObject({ operatorAsked: true, createdAt: 100, finishedAt: 200, reply: null, branch: null });
    expect(projectFeedWorkRow(row(), ["operator"])!.operatorAsked).toBe(false);
  });

  test("a presentation is current only while it names the item's version", () => {
    const record = (version: string) => JSON.stringify({ schema: "openscout.derived.v1", kind: "presentation", sourceId: "w1", sourceVersion: version, body: { headline: "Header fixed", summary: "The header no longer wraps." } });
    expect(readFeedPresentation(record("r3.u200"), "w1", 200, 3)).toEqual({ status: "current", title: "Header fixed", caption: "The header no longer wraps." });
    expect(readFeedPresentation(record("r2.u100"), "w1", 200, 3).status).toBe("stale");
    expect(readFeedPresentation("not json", "w1", 200, 3).status).toBe("missing");
  });
});

describe("GET /v1/feed/work", () => {
  const reply = () => {
    const out = { status: 0, body: "" };
    return {
      out,
      response: {
        writeHead(status: number) { out.status = status; return this; },
        setHeader() {},
        end(body?: string) { out.body = body ?? ""; },
      } as never,
    };
  };
  const local = { transport: "local" } as never;

  test("the query string names the read", () => {
    expect(feedWorkRead(new URL("http://x/v1/feed/work?since=10"))).toEqual({ mode: "window", since: 10, limit: 5000 });
    expect(feedWorkRead(new URL("http://x/v1/feed/work?since=10&mark=20&limit=50"))).toEqual({ mode: "changed", mark: 20, since: 10, limit: 50 });
    expect(feedWorkRead(new URL("http://x/v1/feed/work?since=10&until=30"))).toEqual({ mode: "window", since: 10, until: 30, limit: 5000 });
    expect(() => feedWorkRead(new URL("http://x/v1/feed/work?since=10&until=30&mark=20"))).toThrow("invalid_feed_work_until");
    expect(() => feedWorkRead(new URL("http://x/v1/feed/work?since=-1"))).toThrow("invalid_feed_work_since");
    expect(() => feedWorkRead(new URL("http://x/v1/feed/work?limit=0"))).toThrow("invalid_feed_work_limit");
  });

  test("answers a local caller, and refuses a remote one", () => {
    const page = { tasks: [], gone: ["w-open"] };
    const ok = reply();
    expect(handleFeedWorkRoute({ method: "GET", transportContext: local } as never, ok.response, new URL("http://x/v1/feed/work?since=0"), { read: () => page })).toBe(true);
    expect(ok.out.status).toBe(200);
    expect(JSON.parse(ok.out.body)).toEqual(page);

    const remote = reply();
    handleFeedWorkRoute({ method: "GET", transportContext: { transport: "remote" } } as never, remote.response, new URL("http://x/v1/feed/work"), { read: () => page });
    expect(remote.out.status).toBe(403);

    const none = reply();
    handleFeedWorkRoute({ method: "GET", transportContext: local } as never, none.response, new URL("http://x/v1/feed/work"), {});
    expect(none.out.status).toBe(503);
  });

  test("leaves other paths to the next route", () => {
    expect(handleFeedWorkRoute({ method: "GET", transportContext: local } as never, reply().response, new URL("http://x/v1/feed"), {})).toBe(false);
    expect(handleFeedWorkRoute({ method: "POST", transportContext: local } as never, reply().response, new URL("http://x/v1/feed/work"), {})).toBe(false);
  });
});

function spineControlPlane() {
  const root = mkdtempSync(join(tmpdir(), "openscout-feed-work-spine-"));
  roots.push(root);
  const auxPath = join(root, "control-plane.sqlite");
  const spinePath = join(root, "spine.sqlite");
  const kernel = openSpineKernel({ dbPath: spinePath, nodeId: "node-1" });
  const aux = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
  const store = new SpineBrokerStore({ kernel, aux });

  const commit = (entries: Parameters<SpineBrokerStore["commitEntries"]>[0]) =>
    store.commitEntries(entries, async () => {});

  const seed = async () => {
    await commit([
      { kind: "node.upsert", node: { id: "node-1", meshId: "mesh-1", name: "Test node", advertiseScope: "local", registeredAt: 1 } },
      { kind: "actor.upsert", actor: { id: "operator", kind: "person", displayName: "Operator" } },
      { kind: "actor.upsert", actor: { id: "session-abc-123", kind: "agent", displayName: "openscout-app-epicurus-2" } },
      {
        kind: "agent.endpoint.upsert",
        endpoint: {
          id: "endpoint.session-abc-123.codex",
          agentId: "session-abc-123",
          nodeId: "node-1",
          harness: "codex",
          transport: "codex_app_server" as never,
          state: "idle",
          sessionId: "session-abc-123",
          cwd: "/repo-wt",
          projectRoot: "/repo",
          metadata: { branch: "feat/feed-spine" },
        },
      },
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv-1",
          kind: "direct",
          title: "Direct",
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node-1",
          participantIds: ["session-abc-123", "operator"],
        },
      },
    ]);
  };

  const work = (id: string, state: WorkItemRecord["state"], at: number, extra: Partial<WorkItemRecord> = {}) =>
    commit({
      kind: "collaboration.record",
      record: {
        id,
        kind: "work_item",
        title: `Work ${id}`,
        state,
        acceptanceState: "none",
        createdById: "operator",
        ownerId: "session-abc-123",
        nextMoveOwnerId: "operator",
        requestedById: "operator",
        conversationId: "conv-1",
        createdAt: at,
        updatedAt: at,
        ...extra,
      } as WorkItemRecord,
    });

  const message = (id: string, actorId: string, body: string, createdAt: number, extra: Record<string, unknown> = {}) =>
    commit({
      kind: "message.record",
      message: {
        id,
        conversationId: "conv-1",
        actorId,
        originNodeId: "node-1",
        class: "agent",
        body,
        visibility: "private",
        policy: "durable",
        createdAt,
        ...extra,
      },
    });

  const invocation = (id: string, workId: string, messageId: string, createdAt: number, extra: Record<string, unknown> = {}) =>
    commit({
      kind: "invocation.record",
      invocation: {
        id,
        requesterId: "operator",
        requesterNodeId: "node-1",
        targetAgentId: "session-abc-123",
        action: "consult",
        task: `Task ${workId}`,
        collaborationRecordId: workId,
        conversationId: "conv-1",
        messageId,
        ensureAwake: true,
        stream: false,
        createdAt,
        ...extra,
      },
    });

  const flight = (id: string, invocationId: string, metadata: Record<string, unknown>) =>
    commit({
      kind: "flight.record",
      flight: {
        id,
        invocationId,
        requesterId: "operator",
        targetAgentId: "session-abc-123",
        state: "completed",
        metadata,
      },
    });

  const read = (q: Parameters<typeof queryFeedWorkFromSpine>[2]) => {
    const auxDb = openControlPlaneSqliteDatabase(auxPath, { readonly: true, create: false });
    try {
      return queryFeedWorkFromSpine(auxDb, kernel.reader, q, OPERATORS);
    } finally {
      auxDb.close();
    }
  };

  const close = () => {
    kernel.close();
    aux.close();
  };

  return { seed, work, message, invocation, flight, read, close, commit, kernel, auxPath, spinePath };
}

describe("queryFeedWorkFromSpine", () => {
  test("joins aux work items with Spine actors, endpoints, invocations, flights, and messages under auxOnly", async () => {
    const cp = spineControlPlane();
    try {
      await cp.seed();
      await cp.message("ask-1", "operator", "Inventory 0.11.1", 1_000, {
        metadata: { collaborationRecordId: "w1", senderContext: { cwd: "/caller/repo" } },
      });
      await cp.work("w1", "done", 2_000, { metadata: { lastInvocationId: "inv-1" } });
      await cp.invocation("inv-1", "w1", "ask-1", 1_000);
      await cp.flight("flt-1", "inv-1", {
        sessionTrace: [{ sessionId: "harness-uuid-1", endpointId: "endpoint.session-abc-123.codex", startedAt: 1_100, lastAcknowledgedAt: 1_100 }],
      });
      await cp.message("reply-1", "session-abc-123", "Mini inventory complete.", 1_900, { replyToMessageId: "ask-1" });
      await cp.message("op-1", "operator", "Looks right.", 2_500);

      const { tasks, gone } = cp.read({ mode: "window", since: 0, limit: -1 });
      expect(gone).toEqual([]);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        id: "w1",
        state: "done",
        operatorAsked: true,
        askedFrom: "/caller/repo",
        ownerId: "session-abc-123",
        ownerName: "openscout-app-epicurus-2",
        harness: "codex",
        sessionId: "harness-uuid-1",
        endpointId: "endpoint.session-abc-123.codex",
        cwd: "/repo-wt",
        projectRoot: "/repo",
        branch: "feat/feed-spine",
        replyId: "reply-1",
        reply: "Mini inventory complete.",
        finishedAt: 1_900,
        operator: { id: "op-1", text: "Looks right.", at: 2_500 },
      });
    } finally {
      cp.close();
    }
  });

  test("changed mode detects older work items when Spine receives a new message in their conversation", async () => {
    const cp = spineControlPlane();
    try {
      await cp.seed();
      await cp.work("w-old", "done", 1_000);
      expect(cp.read({ mode: "changed", mark: 5_000, since: 0, limit: -1 }).tasks).toEqual([]);

      await cp.message("late-op", "operator", "Follow-up note.", 6_000);
      const changed = cp.read({ mode: "changed", mark: 5_000, since: 0, limit: -1 });
      expect(changed.tasks.map((t) => t.id)).toEqual(["w-old"]);
      expect(changed.tasks[0]?.operator).toEqual({ id: "late-op", text: "Follow-up note.", at: 6_000 });
      // Respects the `since` floor even when the conversation moved.
      expect(cp.read({ mode: "changed", mark: 5_000, since: 2_000, limit: -1 }).tasks).toEqual([]);
    } finally {
      cp.close();
    }
  });

  test("excludes an operator message that opens the next task within 60s", async () => {
    const cp = spineControlPlane();
    try {
      await cp.seed();
      await cp.work("w1", "done", 1_000);
      await cp.message("next-ask", "operator", "Start task two.", 5_000);
      await cp.work("w2", "done", 5_500);
      const byId = new Map(cp.read({ mode: "window", since: 0, limit: -1 }).tasks.map((t) => [t.id, t]));
      expect(byId.get("w1")?.operator).toBeNull();
    } finally {
      cp.close();
    }
  });

  test("hydrates blob-backed replies above the Spine inline body limit", async () => {
    const cp = spineControlPlane();
    try {
      await cp.seed();
      const bigBody = `Summary line. ${"x".repeat(70_000)}`;
      await cp.message("ask-big", "operator", "Write a long report.", 1_000);
      await cp.work("w-big", "done", 2_000, { metadata: { lastInvocationId: "inv-big" } });
      await cp.invocation("inv-big", "w-big", "ask-big", 1_000);
      await cp.message("reply-big", "session-abc-123", bigBody, 1_900);
      await cp.flight("flt-big", "inv-big", { taskFinalReplyMessageId: "reply-big" });

      const { tasks } = cp.read({ mode: "window", since: 0, limit: -1 });
      expect(tasks[0]?.replyId).toBe("reply-big");
      expect(tasks[0]?.reply?.startsWith("Summary line. xxx")).toBe(true);
      expect(tasks[0]?.reply?.length).toBe(6000);
    } finally {
      cp.close();
    }
  });

  test("keeps the turn reply and the first operator follow-up after the conversation advances past 500 messages", async () => {
    const cp = spineControlPlane();
    try {
      await cp.seed();
      await cp.message("ask", "operator", "Please check", 1_000);
      await cp.work("w1", "done", 2_000, { metadata: { lastInvocationId: "inv" } });
      await cp.invocation("inv", "w1", "ask", 1_000);
      await cp.message("reply", "session-abc-123", "Done.", 2_000, { replyToMessageId: "ask" });
      await cp.message("first", "operator", "Thanks.", 2_001);
      await cp.message("progress", "session-abc-123", "Late progress.", 2_002, {
        replyToMessageId: "ask", metadata: { completionReply: { kind: "progress" } },
      });
      await cp.commit(Array.from({ length: 501 }, (_, i) => ({
        kind: "message.record" as const,
        message: {
          id: `later-${i}`, conversationId: "conv-1", actorId: "operator", originNodeId: "node-1",
          class: "agent" as const, body: "More.", visibility: "private" as const, policy: "durable" as const, createdAt: 3_000 + i,
        },
      })));
      const result = cp.read({ mode: "changed", mark: 3_400, since: 0, limit: 1 });
      expect(result.tasks[0]).toMatchObject({ replyId: "reply", reply: "Done.", operator: { id: "first", text: "Thanks.", at: 2_001 } });
    } finally {
      cp.close();
    }
  });

  test("selects the owner's newest endpoint even when its id sorts after the first 50", async () => {
    const cp = spineControlPlane();
    try {
      await cp.seed();
      const now = Date.now();
      await cp.commit(Array.from({ length: 51 }, (_, i) => ({
        kind: "agent.endpoint.upsert" as const,
        endpoint: {
          id: `z-endpoint-${String(i).padStart(2, "0")}`, agentId: "session-abc-123", nodeId: "node-1",
          harness: "codex" as const, transport: "codex_app_server" as never, state: "idle" as const,
          sessionId: "session-abc-123", cwd: `/worktree-${i}`, updatedAt: now + i,
        },
      })));
      await cp.work("w1", "done", 2_000);
      expect(cp.read({ mode: "window", since: 0, limit: 1 }).tasks[0]?.cwd).toBe("/worktree-50");
    } finally {
      cp.close();
    }
  });
});

describe("queryFeedWorkFromSpine bounded work", () => {
  /** Seed `n` finished turns: each with an ask, an invocation, a flight, the owner's reply and an operator line. */
  async function seedTurns(cp: ReturnType<typeof spineControlPlane>, n: number, from = 0) {
    for (let i = from; i < from + n; i += 1) {
      const at = 10_000 + i * 10_000;
      await cp.message(`ask-${i}`, "operator", `Ask ${i}`, at, { metadata: { collaborationRecordId: `w${i}`, senderContext: { cwd: `/caller/${i}` } } });
      await cp.work(`w${i}`, "done", at + 2_000, { metadata: { lastInvocationId: `inv-${i}` } });
      await cp.invocation(`inv-${i}`, `w${i}`, `ask-${i}`, at);
      await cp.flight(`flt-${i}`, `inv-${i}`, { sessionTrace: [{ sessionId: `s-${i}`, endpointId: "endpoint.session-abc-123.codex" }] });
      await cp.message(`reply-${i}`, "session-abc-123", `Reply ${i}`, at + 1_000, { replyToMessageId: `ask-${i}` });
      await cp.message(`op-${i}`, "operator", `Thanks ${i}`, at + 3_000);
    }
  }

  /** Run one read with every statement on both databases counted, then plan each SELECT on its own database. */
  function countedRead(cp: ReturnType<typeof spineControlPlane>, q: Parameters<typeof queryFeedWorkFromSpine>[2]) {
    const auxDb = new Database(cp.auxPath, { readonly: true });
    const spineDb = new Database(cp.spinePath, { readonly: true });
    try {
      const spine = { readInternal: <T>(fn: (db: never) => T) => fn(spineDb as never), readBlob: (sha: string) => cp.kernel.reader.readBlob(sha) };
      let spineTally: ReturnType<typeof counted>["tally"] | undefined;
      const { result, tally: auxTally } = counted(auxDb, () => {
        const inner = counted(spineDb, () => queryFeedWorkFromSpine(auxDb as never, spine as never, q, OPERATORS));
        spineTally = inner.tally;
        return inner.result;
      });
      const plans: string[] = [];
      for (const [db, tally] of [[auxDb, auxTally], [spineDb, spineTally!]] as const) {
        for (const [sql, seen] of tally.sql) {
          // Merging the moved conversations' pages and the per-key LIMIT 1 tie order
          // sort only the matched rows, never a table.
          const allow = sql === FEED_WORK_SQL.changedInConversations || sql === FEED_WORK_SQL.askedFrom || sql === FEED_WORK_SQL.latestEndpoints
            ? (["sort"] as const) : [];
          assertPlan(db, sql, { params: seen.params, allow });
          plans.push(...plan(db, sql, seen.params).lines);
        }
      }
      return { result, statements: auxTally.statements + spineTally!.statements, rows: auxTally.rows + spineTally!.rows, plans };
    } finally {
      auxDb.close();
      spineDb.close();
    }
  }

  test("a window read runs the same statements for 5 items as for 40, and every plan is a SEARCH", async () => {
    const cp = spineControlPlane();
    try {
      await cp.seed();
      await seedTurns(cp, 5);
      const small = countedRead(cp, { mode: "window", since: 0, limit: -1 });
      expect(small.result.tasks).toHaveLength(5);
      expect(small.result.tasks[0]).toMatchObject({ id: "w4", replyId: "reply-4", sessionId: "s-4", askedFrom: "/caller/4", operator: { id: "op-4" } });
      await seedTurns(cp, 35, 5);
      const large = countedRead(cp, { mode: "window", since: 0, limit: -1 });
      expect(large.result.tasks).toHaveLength(40);
      expect(large.statements).toBe(small.statements);
      expect(large.statements).toBeLessThanOrEqual(11);
      // A page of 3 reads 3 items' rows, whatever the history holds.
      const page = countedRead(cp, { mode: "window", since: 0, limit: 3 });
      expect(page.result.tasks.map((t) => t.id)).toEqual(["w39", "w38", "w37"]);
      expect(page.statements).toBe(small.statements);
      expect(page.rows).toBeLessThanOrEqual(3 * 9);
      expect(page.plans.some((line) => /^SCAN (cr|parent|collaboration_records|message|flight|invocation|actor|endpoint|conversation)\b/.test(line))).toBe(false);
    } finally {
      cp.close();
    }
  });

  test("a changed read reads the moved conversations, not every work item since `since`", async () => {
    const cp = spineControlPlane();
    try {
      await cp.seed();
      await seedTurns(cp, 30);
      const mark = 10_000 + 30 * 10_000;
      expect(countedRead(cp, { mode: "changed", mark, since: 0, limit: -1 }).result.tasks).toEqual([]);
      await cp.message("late", "operator", "One more thing.", mark + 5_000);
      const changed = countedRead(cp, { mode: "changed", mark, since: 0, limit: -1 });
      // Every item lives in conv-1, so all 30 come back; the bound is the page, never the table.
      expect(changed.result.tasks).toHaveLength(30);
      const limited = countedRead(cp, { mode: "changed", mark, since: 0, limit: 2 });
      expect(limited.result.tasks.map((t) => t.id)).toEqual(["w29", "w28"]);
      expect(limited.rows).toBeLessThan(changed.rows);
      expect(limited.statements).toBe(changed.statements);
    } finally {
      cp.close();
    }
  });

  test("a limited changed read follows the latest moved conversations, past those without work", async () => {
    const cp = spineControlPlane();
    try {
      await cp.seed();
      const chat = (id: string) => ({ kind: "conversation.upsert" as const, conversation: { id, kind: "direct" as const, title: id, visibility: "private" as const,
        shareMode: "local" as const, authorityNodeId: "node-1", participantIds: ["session-abc-123", "operator"] } });
      await cp.commit(Array.from({ length: 32 }, (_, i) => chat("chat-" + i)));
      // Two items in each of the first six chats, then a mark, then a message in every chat.
      for (let i = 0; i < 12; i += 1) await cp.work("w" + i, "done", 10_000 + i, { conversationId: "chat-" + (i % 6) });
      const mark = 20_000;
      for (let i = 0; i < 32; i += 1) await cp.message("late-" + i, "operator", "More.", mark + 1 + i, { conversationId: "chat-" + i });
      const read = (limit: number) => countedRead(cp, { mode: "changed", mark, since: 0, limit });
      const ids = (limit: number) => read(limit).result.tasks.map((task) => task.id);
      const all = Array.from({ length: 12 }, (_, i) => "w" + (11 - i));
      expect(ids(-1)).toEqual(all);
      expect(ids(12)).toEqual(all);
      // The 26 chats that moved last hold no work, so the read goes on to those that do.
      expect(ids(2)).toEqual(all.slice(0, 2));
      expect(ids(3)).toEqual(all.slice(0, 3));
      // A chat gives at most one page of its own items, the newest.
      await cp.message("last", "operator", "And more.", mark + 100, { conversationId: "chat-0" });
      expect(ids(1)).toEqual(["w6"]);
    } finally {
      cp.close();
    }
  });

  test("a read without a limit is held to FEED_WORK_LIMITS.listLimit", () => {
    expect(feedWorkLimit(-1)).toBe(FEED_WORK_LIMITS.listLimit);
    expect(feedWorkLimit(10)).toBe(10);
    expect(feedWorkLimit(FEED_WORK_LIMITS.listLimit + 1)).toBe(FEED_WORK_LIMITS.listLimit);
  });
});

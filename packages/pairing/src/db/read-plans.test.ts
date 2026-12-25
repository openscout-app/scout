/**
 * Pairing read paths: exact results against full-history reference reads,
 * fixed statement counts, and seekable plans.
 *
 * The reference reads are the statements these paths replaced. They group or
 * sort a whole table, which is fine on a test store and is the point: the
 * bounded reads must return what the unbounded ones did.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertAction, assertPlan, counted, loadStat1, plan, type Stat1Row } from "@openscout/runtime/sql-gate";
import { SQLiteControlPlaneStore } from "../../../runtime/src/sqlite-store.ts";
import { queryHeartrate, HEARTRATE_BUCKETS_SQL } from "./activity.ts";
import { queryAgentIdsByEndpointSessionId, queryAgents } from "./agents.ts";
import {
  MESSAGE_LATEST_AT_ARMS_SQL,
  deliveryAttemptCountsSince,
  queryBrokerAttentionHints,
  queryMessageProjectionWatermark,
} from "./broker.ts";
import { queryFleetAskRows, queryFleetAttentionRows } from "./fleet.ts";
import { closeDb, db } from "./internal/db.ts";
import { LATEST_AGENT_ENDPOINT_JOIN, sqlTimestampMsCoalesceExpression, sqlTimestampMsExpression } from "./internal/sql-helpers.ts";
import {
  SESSION_RECENCY_BOUNDARY_SQL,
  querySessionById,
  querySessionConversationPage,
  querySessions,
} from "./sessions.ts";

const roots: string[] = [];
const stores: SQLiteControlPlaneStore[] = [];
const originalControlHome = process.env.OPENSCOUT_CONTROL_HOME;

afterEach(() => {
  closeDb();
  while (stores.length) stores.pop()!.close();
  if (originalControlHome === undefined) delete process.env.OPENSCOUT_CONTROL_HOME;
  else process.env.OPENSCOUT_CONTROL_HOME = originalControlHome;
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function createStore(): { store: SQLiteControlPlaneStore; raw: Database } {
  const root = mkdtempSync(join(tmpdir(), "scout-pairing-read-plans-"));
  roots.push(root);
  process.env.OPENSCOUT_CONTROL_HOME = root;
  const store = new SQLiteControlPlaneStore(join(root, "control-plane.sqlite"));
  stores.push(store);
  store.upsertNode({ id: "node-1", meshId: "mesh-1", name: "Test node", advertiseScope: "local", registeredAt: 1 });
  store.upsertActor({ id: "operator", kind: "person", displayName: "Operator" });
  for (const id of ["agent-1", "agent-2"]) {
    store.upsertActor({ id, kind: "agent", displayName: `Agent ${id}` });
    store.upsertAgent({
      id,
      kind: "agent",
      definitionId: id,
      displayName: `Agent ${id}`,
      agentClass: "general",
      capabilities: ["chat"],
      wakePolicy: "on_demand",
      homeNodeId: "node-1",
      authorityNodeId: "node-1",
      advertiseScope: "local",
    });
  }
  const raw = new Database(join(root, "control-plane.sqlite"));
  const close = store.close.bind(store);
  store.close = () => {
    raw.close();
    close();
  };
  return { store, raw };
}

/** Seeding writes a few hundred rows through the store; slow on a loaded machine. */
const SEEDED_TEST_TIMEOUT_MS = 30_000;
const LEGACY_SECONDS = 1_700_000_000; // legacy epoch seconds, about 1.7e12 ms
const BASE_MS = 1_800_000_000_000;

function addConversation(store: SQLiteControlPlaneStore, id: string, createdAt: number, raw: Database): void {
  store.upsertConversation({
    id,
    kind: "channel",
    title: id,
    visibility: "private",
    shareMode: "local",
    authorityNodeId: "node-1",
    participantIds: ["operator", "agent-1"],
  });
  raw.query("UPDATE conversations SET created_at = ?1 WHERE id = ?2").run(createdAt, id);
}

function addMessage(store: SQLiteControlPlaneStore, raw: Database, id: string, conversationId: string, createdAt: number): void {
  store.recordMessage({
    id,
    conversationId,
    actorId: "agent-1",
    originNodeId: "node-1",
    class: "agent",
    body: `body ${id}`,
    visibility: "private",
    policy: "durable",
    createdAt: BASE_MS,
  });
  raw.query("UPDATE messages SET created_at = ?1 WHERE id = ?2").run(createdAt, id);
}

/** Row counts of a long-lived store, in round magnitudes. */
const PRODUCTION_SHAPE: Record<string, number> = {
  actors: 10_000,
  agents: 10_000,
  agent_endpoints: 10_000,
  conversations: 10_000,
  conversation_members: 30_000,
  messages: 1_000_000,
  invocations: 100_000,
  collaboration_records: 10_000,
  activity_items: 1_000_000,
};

/**
 * Planner statistics shaped like a long-lived store, for every index on the
 * tables above: a unique key matches one row, any other leading column a
 * thousandth of the table, and later columns one row. A test store is too
 * small to plan like production on its own: scanning two agents is cheaper
 * than seeking them.
 */
function productionShapedStats(raw: Database): Stat1Row[] {
  const rows: Stat1Row[] = [];
  for (const [table, count] of Object.entries(PRODUCTION_SHAPE)) {
    rows.push([table, null, String(count)]);
    const indexes = raw.query(`SELECT name, "unique" AS is_unique, partial FROM pragma_index_list(?1)`)
      .all(table) as Array<{ name: string; is_unique: number; partial: number }>;
    for (const index of indexes) {
      const columns = (raw.query("SELECT COUNT(*) AS n FROM pragma_index_info(?1)").get(index.name) as { n: number }).n;
      const indexed = index.partial ? Math.round(count / 10) : count;
      const leading = index.is_unique && columns === 1 ? 1 : Math.max(2, Math.round(indexed / 1000));
      rows.push([table, index.name, [indexed, leading, ...Array(Math.max(0, columns - 1)).fill(1)].join(" ")]);
    }
  }
  return rows;
}

/** The session page read this change replaced: every message grouped, every session sorted. */
function referenceSessionPage(raw: Database, limit: number) {
  const messageCreatedAt = sqlTimestampMsExpression("created_at");
  const conversationCreatedAt = sqlTimestampMsExpression("c.created_at");
  return raw.query(
    `SELECT c.id, c.kind, c.title, c.metadata_json,
       COALESCE(ms.message_count, 0) AS message_count,
       ms.last_message_at
     FROM conversations c
     LEFT JOIN (
       SELECT conversation_id, COUNT(*) AS message_count, MAX(${messageCreatedAt}) AS last_message_at
       FROM messages
       GROUP BY conversation_id
     ) ms ON ms.conversation_id = c.id
     WHERE (c.id LIKE 'chn-%' AND length(c.id) > 4)
        OR (substr(c.id, 1, 5) = 'chat_' AND length(c.id) > 5)
        OR (c.id LIKE 'c.%' AND length(c.id) > 2)
     ORDER BY COALESCE(ms.last_message_at, ${conversationCreatedAt}, 0) DESC, ${conversationCreatedAt} DESC, c.id ASC
     LIMIT ?`,
  ).all(limit);
}

/**
 * Thirty sessions with millisecond and legacy-second messages, ties at the
 * newest time, recent sessions without messages, and a busy non-session
 * conversation whose messages the walk must skip.
 */
function seedSessions(store: SQLiteControlPlaneStore, raw: Database): void {
  for (let index = 0; index < 30; index += 1) {
    const id = `c.session-${String(index).padStart(2, "0")}`;
    const legacy = index % 5 === 0;
    addConversation(store, id, legacy ? LEGACY_SECONDS + index : BASE_MS + index, raw);
    if (index % 7 === 3) continue; // no messages: ranks by its creation time
    for (let message = 0; message < 1 + (index % 4); message += 1) {
      const at = legacy
        ? LEGACY_SECONDS + 100_000 + index * 37 + message // seconds: interleaves with the millisecond rows
        : BASE_MS - 200_000_000 + index * 37_000 + message;
      addMessage(store, raw, `m-${id}-${message}`, id, at);
    }
  }
  // Two sessions tied at the newest time, and a newer empty session.
  addMessage(store, raw, "m-tie-a", "c.session-01", BASE_MS + 5_000);
  addMessage(store, raw, "m-tie-b", "c.session-02", BASE_MS + 5_000);
  addConversation(store, "c.session-fresh", BASE_MS + 9_000, raw);
  // Not a session id: its newer messages are walked past, never listed.
  addConversation(store, "other-busy", BASE_MS, raw);
  for (let message = 0; message < 40; message += 1) {
    addMessage(store, raw, `m-other-${message}`, "other-busy", BASE_MS + 10_000 + message);
  }
}

describe("session list", () => {
  test("matches the full-history ranking for every page size, legacy seconds and ties included", () => {
    const { store, raw } = createStore();
    seedSessions(store, raw);

    for (const limit of [1, 2, 3, 5, 8, 12, 31, 40, -1]) {
      expect({ limit, page: querySessionConversationPage(limit) })
        .toEqual({ limit, page: referenceSessionPage(raw, limit) });
    }
  }, SEEDED_TEST_TIMEOUT_MS);

  test("walks the newest messages when they cover the page, and ranks every session only when they do not", () => {
    const { store, raw } = createStore();
    seedSessions(store, raw);

    const walked = counted(db(), () => querySessionConversationPage(3)).tally;
    expect([...walked.sql.keys()]).toContain(SESSION_RECENCY_BOUNDARY_SQL);

    // 31 sessions cannot fill a page of 40 from 320 messages: the fallback
    // ranks every session by two index seeks each.
    const fallback = counted(db(), () => querySessionConversationPage(40)).tally;
    expect([...fallback.sql.keys()]).not.toContain(SESSION_RECENCY_BOUNDARY_SQL);
  }, SEEDED_TEST_TIMEOUT_MS);

  test("runs a fixed number of statements, whatever the page holds", () => {
    const { store, raw } = createStore();
    seedSessions(store, raw);

    const small = counted(db(), () => querySessions(2)).tally;
    const large = counted(db(), () => querySessions(12)).tally;
    expect(small.statements).toBe(8);
    expect(large.statements).toBe(8);
    for (const tally of [small, large]) {
      for (const seen of tally.sql.values()) expect(seen.runs).toBe(1);
    }
  }, SEEDED_TEST_TIMEOUT_MS);

  test("every statement of the page seeks", () => {
    const { store, raw } = createStore();
    seedSessions(store, raw);
    loadStat1(raw, productionShapedStats(raw));
    closeDb(); // the reader loads the statistics when it opens

    const sessions = assertAction(db(), () => querySessions(3), { statements: 8 });
    // The page is the three newest sessions; the projection then orders them
    // by last message and message count, so the empty one goes last.
    expect(sessions.map((session) => session.id)).toEqual(["c.session-02", "c.session-01", "c.session-fresh"]);
  }, SEEDED_TEST_TIMEOUT_MS);
});

describe("session by id", () => {
  test("a channel with messages but no conversation row falls back to its messages", () => {
    const { raw } = createStore();
    const channelId = "chn-0123456789abcdef0123456789abcdef";
    raw.exec("PRAGMA foreign_keys = OFF");
    const insert = raw.query(
      `INSERT INTO messages (id, conversation_id, actor_id, origin_node_id, class, body, visibility, policy, created_at)
       VALUES (?1, ?2, ?3, 'node-1', 'agent', ?4, 'private', 'durable', ?5)`,
    );
    insert.run("fallback-1", channelId, "operator", "first", BASE_MS);
    insert.run("fallback-2", channelId, "agent-1", "latest reply", BASE_MS + 10);

    // The agent read joins agents and actors, which also carry created_at:
    // an unqualified created_at there failed with "ambiguous column name".
    const session = querySessionById(channelId);
    expect(session).toMatchObject({
      id: channelId,
      agentId: "agent-1",
      messageCount: 2,
      lastMessageAt: BASE_MS + 10,
      preview: "latest reply",
    });
  });
});

describe("heartrate", () => {
  test("buckets millisecond and legacy-second activity in SQL", () => {
    const { raw } = createStore();
    const now = BASE_MS + 3_600_000;
    const insert = raw.query("INSERT INTO activity_items (id, kind, ts) VALUES (?1, 'message_posted', ?2)");
    const legacySeconds = Math.floor((now - 30 * 60 * 60 * 1000) / 1000);
    const inWindow = [now - 10, now - 1_000_000, now - 1_000_001, legacySeconds * 1000];
    const stamps = [
      ...inWindow.slice(0, 3),
      legacySeconds, // the same instant, stored as legacy seconds
      now - 8 * 24 * 60 * 60 * 1000, // older than the 7-day window
      now + 60_000, // in the future
    ];
    stamps.forEach((ts, index) => insert.run(`ai-${index}`, ts));

    const buckets = 48;
    const { result, tally } = counted(db(), () => queryHeartrate(buckets, now));
    expect(tally.statements).toBe(1);
    expect([...tally.sql.keys()]).toEqual([HEARTRATE_BUCKETS_SQL]);

    const bucketMs = (7 * 24 * 60 * 60 * 1000) / buckets;
    const start = Math.floor(now / bucketMs) * bucketMs - (buckets - 1) * bucketMs;
    const expected = new Array<number>(buckets).fill(0);
    for (const ts of inWindow) expected[Math.min(buckets - 1, Math.floor((ts - start) / bucketMs))] += 1;
    expect(result.buckets.map((bucket) => bucket.count)).toEqual(expected);
  });
});

describe("roster reads", () => {
  test("the latest-endpoint join seeks each epoch arm and matches the normalized sort", () => {
    const { raw } = createStore();
    raw.exec("PRAGMA foreign_keys = OFF");
    const insert = raw.query(
      `INSERT INTO agent_endpoints (id, agent_id, node_id, harness, transport, state, updated_at)
       VALUES (?1, ?2, 'node-1', 'codex', 'codex_app_server', 'idle', ?3)`,
    );
    const seconds = Math.floor(BASE_MS / 1000);
    // agent-1: a legacy-second endpoint is newer than every millisecond one.
    insert.run("a1-ms-old", "agent-1", BASE_MS - 60_000);
    insert.run("a1-ms-mid", "agent-1", BASE_MS - 1_000);
    insert.run("a1-sec-new", "agent-1", seconds + 30);
    insert.run("a1-sec-old", "agent-1", seconds - 3_600);
    // agent-2: the millisecond endpoint is newer than the legacy-second one.
    insert.run("a2-sec", "agent-2", seconds - 10);
    insert.run("a2-ms", "agent-2", BASE_MS + 5_000);
    // agent-3 holds only legacy seconds, agent-4 only milliseconds, agent-5 none.
    for (const id of ["agent-3", "agent-4", "agent-5"]) {
      raw.query("INSERT INTO actors (id, kind, display_name) VALUES (?1, 'agent', ?1)").run(id);
      raw.query(
        `INSERT INTO agents (id, definition_id, agent_class, capabilities_json, wake_policy, home_node_id, authority_node_id, advertise_scope)
         VALUES (?1, ?1, 'general', '[]', 'on_demand', 'node-1', 'node-1', 'local')`,
      ).run(id);
    }
    insert.run("a3-sec-old", "agent-3", seconds - 100);
    insert.run("a3-sec-new", "agent-3", seconds - 50);
    insert.run("a4-ms-old", "agent-4", BASE_MS - 100);
    insert.run("a4-ms-new", "agent-4", BASE_MS + 100);

    const sql = `SELECT a.id AS agent_id, ep.id AS endpoint_id FROM agents a ${LATEST_AGENT_ENDPOINT_JOIN} ORDER BY a.id`;
    const reference = raw.query(
      `SELECT a.id AS agent_id, (
         SELECT ep2.id FROM agent_endpoints ep2 WHERE ep2.agent_id = a.id
         ORDER BY ${sqlTimestampMsCoalesceExpression("ep2.updated_at")} DESC LIMIT 1
       ) AS endpoint_id
       FROM agents a ORDER BY a.id`,
    ).all();
    expect(raw.query(sql).all()).toEqual(reference);
    expect(reference).toEqual([
      { agent_id: "agent-1", endpoint_id: "a1-sec-new" },
      { agent_id: "agent-2", endpoint_id: "a2-ms" },
      { agent_id: "agent-3", endpoint_id: "a3-sec-new" },
      { agent_id: "agent-4", endpoint_id: "a4-ms-new" },
      { agent_id: "agent-5", endpoint_id: null },
    ]);

    // Per agent the join is three index seeks, with no temp b-tree.
    assertPlan(db(), `SELECT ep.id FROM agents a ${LATEST_AGENT_ENDPOINT_JOIN} WHERE a.id = ?`, { params: ["agent-1"] });
    const { lines } = plan(db(), `SELECT ep.id FROM agents a ${LATEST_AGENT_ENDPOINT_JOIN} WHERE a.id = ?`, ["agent-1"]);
    expect(lines.join("\n")).not.toContain("TEMP B-TREE");
    expect(lines.filter((line) => line.includes("idx_agent_endpoints_agent_updated_at")).length).toBe(3);
  });

  test("the session-id map reads only the requested sessions, latest endpoint first", () => {
    const { store } = createStore();
    store.upsertEndpoint({
      id: "agent-1-old",
      agentId: "agent-1",
      nodeId: "node-1",
      harness: "codex",
      transport: "codex_app_server",
      state: "idle",
      sessionId: "session-shared",
    });
    store.upsertEndpoint({
      id: "agent-2-endpoint",
      agentId: "agent-2",
      nodeId: "node-1",
      harness: "claude",
      transport: "claude_stream_json",
      state: "idle",
      sessionId: "session-two",
    });

    expect(queryAgentIdsByEndpointSessionId([])).toEqual(new Map());
    const { result, tally } = counted(db(), () => queryAgentIdsByEndpointSessionId([" session-two ", "missing"]));
    expect(tally.statements).toBe(1);
    expect(result).toEqual(new Map([["session-two", "agent-2"]]));
  });

  test("the roster's statements do not grow with the roster", () => {
    const { store } = createStore();
    store.upsertEndpoint({
      id: "agent-1-endpoint",
      agentId: "agent-1",
      nodeId: "node-1",
      harness: "codex",
      transport: "codex_app_server",
      state: "idle",
    });
    // A page larger than the agents with endpoints adds one fallback read for
    // the agents without; nothing runs once per agent.
    const filled = counted(db(), () => queryAgents(1)).tally;
    const overfull = counted(db(), () => queryAgents(500)).tally;
    expect(overfull.statements).toBe(filled.statements + 1);
    for (const tally of [filled, overfull]) {
      for (const seen of tally.sql.values()) expect(seen.runs).toBe(1);
    }
  });
});

describe("fleet asks", () => {
  test("reads each requester's newest asks through its own recency arm", () => {
    const { store } = createStore();
    for (const [index, requesterId] of ["operator", "agent-2", "operator"].entries()) {
      store.recordInvocation({
        id: `ask-${index}`,
        requesterId,
        requesterNodeId: "node-1",
        targetAgentId: "agent-1",
        action: "consult",
        task: `Ask ${index}`,
        ensureAwake: false,
        stream: false,
        createdAt: BASE_MS + index,
      });
    }

    expect(queryFleetAskRows([], 10)).toEqual([]);
    expect(queryFleetAskRows(["operator", "agent-2"], 2).map((row) => row.invocation_id)).toEqual(["ask-2", "ask-1"]);
    expect(queryFleetAskRows(["operator", "operator"], 10).map((row) => row.invocation_id)).toEqual(["ask-2", "ask-0"]);
  });
});

describe("history and roster plans", () => {
  test("seek their indexes under production-shaped statistics", () => {
    const { store, raw } = createStore();
    seedSessions(store, raw);
    store.upsertEndpoint({
      id: "agent-1-endpoint",
      agentId: "agent-1",
      nodeId: "node-1",
      harness: "codex",
      transport: "codex_app_server",
      state: "idle",
    });
    PRODUCTION_SHAPE.scout_dispatches = 100_000;
    PRODUCTION_SHAPE.deliveries = 1_000_000;
    try {
      loadStat1(raw, productionShapedStats(raw));
    } finally {
      delete PRODUCTION_SHAPE.scout_dispatches;
      delete PRODUCTION_SHAPE.deliveries;
    }
    closeDb();

    // `sort`: each epoch arm sorts only rows tied on its timestamp, and the
    // merge sorts at most two pages.
    assertAction(db(), () => queryBrokerAttentionHints({ limit: 20 }), { statements: 3 }, ["sort"]);
    // `sort`, `unbounded`: one row per bucket, grouped from a range seek of
    // the window.
    assertAction(db(), () => queryHeartrate(48, BASE_MS), { statements: 1 }, ["sort", "unbounded"]);
    assertAction(db(), () => queryFleetAskRows(["operator", "agent-2"], 24), { statements: 1 }, ["sort"]);
    // `walk`: the roster reads live agents only, through their partial index,
    // and stops at its LIMIT.
    assertAction(db(), () => queryAgents(20), { statements: 7 }, ["walk", "sort"]);
  }, SEEDED_TEST_TIMEOUT_MS);
});

describe("attention and diagnostics plans", () => {
  function plannedStore() {
    const { store, raw } = createStore();
    PRODUCTION_SHAPE.collaboration_events = 100_000;
    PRODUCTION_SHAPE.delivery_attempts = 1_000_000;
    try {
      loadStat1(raw, productionShapedStats(raw));
    } finally {
      delete PRODUCTION_SHAPE.collaboration_events;
      delete PRODUCTION_SHAPE.delivery_attempts;
    }
    closeDb();
    return { store, raw };
  }

  test("the session-id map seeks each requested session, never the live agents", () => {
    const { raw } = plannedStore();
    const { lines } = plan(db(), "SELECT 1"); // warm the connection under the loaded stats
    expect(lines.length).toBeGreaterThan(0);
    assertAction(db(), () => queryAgentIdsByEndpointSessionId(["session-a", "session-b"]), { statements: 1 });
    const indexes = (raw.query("SELECT name FROM pragma_index_list('agent_endpoints')").all() as Array<{ name: string }>)
      .map((row) => row.name);
    expect(indexes).toContain("idx_agent_endpoints_session_updated");
  });

  test("live attention seeks each kind's next-move index instead of scanning collaboration records", () => {
    plannedStore();
    // `sort`: duplicates are ranked, and the page ordered, over the live rows only.
    assertAction(db(), () => queryFleetAttentionRows(["operator", "agent-2"], 12), { statements: 1 }, ["sort"]);
  });

  test("the message watermark seeks the newest time per epoch arm", () => {
    plannedStore();
    assertPlan(db(), `SELECT ${MESSAGE_LATEST_AT_ARMS_SQL}`);
    // The count is a b-tree count of one index, never a sort or a row decode.
    const counted = plan(db(), "SELECT COUNT(*) FROM messages");
    expect(counted.lines.some((line) => /USE TEMP B-TREE|AUTOMATIC/.test(line))).toBe(false);
  });

  test("delivery-attempt counts range-seek created_at per epoch arm", () => {
    plannedStore();
    for (const status of [undefined, "failed"]) {
      const query = deliveryAttemptCountsSince(BASE_MS, status);
      assertPlan(db(), query.sql, { params: query.params, allow: ["unbounded"] });
    }
  });
});

describe("attention and diagnostics results", () => {
  test("the message watermark takes the newest time across millisecond and legacy-second rows", () => {
    const { store, raw } = createStore();
    expect(queryMessageProjectionWatermark()).toEqual({ count: 0, latestAt: null });
    addConversation(store, "c.watermark", BASE_MS, raw);
    addMessage(store, raw, "m-ms", "c.watermark", BASE_MS);
    addMessage(store, raw, "m-legacy", "c.watermark", LEGACY_SECONDS);
    expect(queryMessageProjectionWatermark()).toEqual({ count: 2, latestAt: BASE_MS });
    // A legacy-second row newer than every millisecond row wins after scaling.
    raw.query("UPDATE messages SET created_at = ?1 WHERE id = 'm-ms'").run(LEGACY_SECONDS * 1000 - 5);
    expect(queryMessageProjectionWatermark()).toEqual({ count: 2, latestAt: LEGACY_SECONDS * 1000 });
  });

  test("delivery-attempt counts match the normalized-expression count", () => {
    const { raw } = createStore();
    const insert = raw.query(
      `INSERT INTO delivery_attempts (id, delivery_id, attempt, status, created_at) VALUES (?1, 'delivery-1', ?2, ?3, ?4)`,
    );
    const rows: Array<[string, number]> = [
      ["sent", BASE_MS - 10], ["failed", BASE_MS + 10], ["failed", LEGACY_SECONDS],
      ["sent", BASE_MS / 1000 + 5], ["failed", BASE_MS / 1000 - 5],
    ];
    rows.forEach(([status, at], index) => insert.run(`attempt-${index}`, index + 1, status, at));
    const expression = sqlTimestampMsExpression("created_at");
    for (const status of [undefined, "failed"]) {
      const expected = (raw.query(
        `SELECT COUNT(*) AS count FROM delivery_attempts WHERE ${expression} >= ?1${status ? " AND status = ?2" : ""}`,
      ).get(...(status ? [BASE_MS, status] : [BASE_MS])) as { count: number }).count;
      const query = deliveryAttemptCountsSince(BASE_MS, status);
      expect((db().prepare(query.sql).get(...query.params) as { count: number }).count).toBe(expected);
    }
  });

  test("live attention returns each kind's open records and drops the operator's own", () => {
    const { raw } = createStore();
    const at = Date.now() - 1_000;
    const insert = raw.query(
      `INSERT INTO collaboration_records
         (id, kind, state, acceptance_state, title, created_by_id, owner_id, next_move_owner_id, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'none', ?4, ?5, ?6, 'operator', ?7, ?7)`,
    );
    insert.run("work-1", "work_item", "working", "Build it", "agent-1", "agent-1", at);
    insert.run("question-1", "question", "open", "Which branch?", "agent-2", "agent-2", at + 1);
    insert.run("question-closed", "question", "closed", "Old", "agent-2", "agent-2", at + 2);
    insert.run("work-answered", "work_item", "answered", "Not a work state", "agent-1", "agent-1", at + 3);
    insert.run("work-mine", "work_item", "open", "Mine", "operator", "agent-1", at + 4);
    insert.run("work-stale", "work_item", "open", "Stale", "agent-1", "agent-1", 1);
    expect(queryFleetAttentionRows(["operator"], 10).map((row) => row.record_id)).toEqual(["question-1", "work-1"]);
  });

});

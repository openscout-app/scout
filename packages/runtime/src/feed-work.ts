/**
 * The feed's read of work items (`GET /v1/feed/work`), over the control
 * plane's own tables: each item with its owner's reply to the ask, the
 * operator's first words after it, where the owner worked, and its derived
 * presentation. Read-only; a feed keeps its own projection of the result.
 *
 * Two shapes of the same query:
 *   window   every work item that changed since a time (the first read)
 *   changed  work items that changed since a mark, and those whose
 *            conversation got a message since it (each later read)
 * Both match every state; items a feed does not keep come back as `gone`.
 */
import {
  FEED_WORK_LIMITS,
  type ScoutFeedWork,
  type ScoutFeedWorkPage,
  type ScoutFeedWorkPresentation,
  type ScoutFeedWorkRead,
  type ScoutFeedWorkState,
} from "@openscout/protocol";

import { spineInlineBodySql } from "./spine/body-compaction.js";
import type { SpineReaderPool } from "./spine/reader.js";
import { SPINE_CONVERSATION_ACTIVITY_SQL } from "./spine/schema.js";
import type { ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";

/** One read transaction for the page's lookups, and the blob store for bodies kept out of line. */
export type FeedWorkSpineReader = Pick<SpineReaderPool, "readInternal" | "readBlob">;

export type FeedWorkRow = {
  id: string;
  title: string;
  state: string;
  acceptance_state: string | null;
  owner_id: string | null;
  owner_name: string | null;
  conversation_id: string | null;
  parent_id: string | null;
  parent_title: string | null;
  created_at: number | string;
  updated_at: number | string;
  requested_by: string | null;
  placement_revision: number | string | null;
  presentation: string | null;
  reply_id: string | null;
  reply_body: string | null;
  reply_at: number | string | null;
  operator_id: string | null;
  operator_body: string | null;
  operator_at: number | string | null;
  harness: string | null;
  session_id: string | null;
  endpoint_id: string | null;
  cwd: string | null;
  project_root: string | null;
  branch: string | null;
  asked_from: string | null;
};

export function feedWorkState(state: string): ScoutFeedWorkState | null {
  return state === "done" || state === "review" || state === "working" ? state : null;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

export function queryFeedWork(db: ControlPlaneSqliteDatabase, read: ScoutFeedWorkRead, operatorIds: readonly string[]): ScoutFeedWorkPage {
  // No configured operator: no line can be the operator's.
  const operatorClause = operatorIds.length > 0 ? `om.actor_id IN (${placeholders(operatorIds.length)})` : "0";
  const operatorLine = (column: "id" | "body" | "created_at") => `(
      SELECT om.${column}
      FROM messages om
      WHERE om.conversation_id = r.conversation_id
        AND ${operatorClause}
        AND om.created_at > COALESCE(rm.created_at, r.updated_at)
        AND om.created_at <= COALESCE(rm.created_at, r.updated_at) + ${FEED_WORK_LIMITS.operatorWindowMs}
        -- A message that opened the next task is an ask, not a word on this one.
        AND NOT EXISTS (
          SELECT 1 FROM collaboration_records nx
          WHERE nx.kind = 'work_item'
            AND nx.conversation_id = r.conversation_id
            AND nx.id <> r.id
            AND nx.created_at > COALESCE(rm.created_at, r.updated_at)
            AND nx.created_at <= om.created_at + 60000
        )
      ORDER BY om.created_at ASC
      LIMIT 1
    )`;

  const where = read.mode === "window"
    ? read.until === undefined ? "cr.updated_at >= ?" : "cr.updated_at >= ? AND cr.updated_at < ?"
    : `cr.updated_at >= ? AND (cr.updated_at > ? OR cr.conversation_id IN (SELECT DISTINCT m2.conversation_id FROM messages m2 WHERE m2.created_at > ?))`;
  const whereArgs = read.mode === "window" ? [read.since, ...(read.until === undefined ? [] : [read.until])] : [read.since ?? 0, read.mark, read.mark];

  const sql = `WITH picked AS (
      SELECT cr.id, cr.title, cr.state, cr.acceptance_state, cr.owner_id, cr.conversation_id, cr.parent_id,
             cr.created_at, cr.updated_at,
             CASE WHEN json_valid(cr.detail_json) THEN json_extract(cr.detail_json, '$.metadata.lastInvocationId') END AS invocation_id,
             CASE WHEN json_valid(cr.detail_json) THEN json_extract(cr.detail_json, '$.requestedById') END AS requested_by,
             CASE WHEN json_valid(cr.detail_json) THEN json_extract(cr.detail_json, '$.metadata.workPlacement.revision') END AS placement_revision,
             CASE WHEN json_valid(cr.detail_json) THEN json_extract(cr.detail_json, '$.metadata.derived.presentation') END AS presentation
      FROM collaboration_records cr
      WHERE cr.kind = 'work_item' AND ${where}
      ORDER BY cr.updated_at DESC
      LIMIT ?
    ),
    replied AS MATERIALIZED (
      SELECT p.*,
        COALESCE(
          CASE WHEN json_valid(i.flight_metadata_json) THEN json_extract(i.flight_metadata_json, '$.sessionTrace[#-1].sessionId') END,
          CASE WHEN json_valid(i.execution_resolution_json) THEN json_extract(i.execution_resolution_json, '$.sessionId') END,
          CASE WHEN json_valid(i.execution_json) THEN json_extract(i.execution_json, '$.targetSessionId') END
        ) AS turn_session,
        -- The trace entry's endpoint stays put when its session id is promoted mid-run, so a feed can join the turns.
        CASE WHEN json_valid(i.flight_metadata_json) THEN json_extract(i.flight_metadata_json, '$.sessionTrace[#-1].endpointId') END AS turn_endpoint,
        COALESCE(
          CASE WHEN json_valid(i.flight_metadata_json) THEN json_extract(i.flight_metadata_json, '$.taskFinalReplyMessageId') END,
          (SELECT m.id FROM messages m
           WHERE m.conversation_id = p.conversation_id AND +m.actor_id = p.owner_id
             AND m.reply_to_message_id = i.message_id
             AND (p.state = 'working' OR COALESCE(CASE WHEN json_valid(m.metadata_json)
               THEN json_extract(m.metadata_json, '$.completionReply.kind') END, 'final') = 'final')
           ORDER BY m.created_at DESC, m.id LIMIT 1)
        ) AS reply_id
      FROM picked p LEFT JOIN invocations i ON i.id = p.invocation_id AND i.collaboration_record_id = p.id
    )
    SELECT
      r.id, r.title, r.state, r.acceptance_state, r.owner_id, owner.display_name AS owner_name,
      r.conversation_id, r.parent_id, parent.title AS parent_title, r.created_at, r.updated_at,
      r.requested_by, r.placement_revision, r.presentation,
      rm.id AS reply_id, substr(rm.body, 1, ${FEED_WORK_LIMITS.replyCharacters}) AS reply_body, rm.created_at AS reply_at,
      ${operatorLine("id")} AS operator_id,
      ${operatorLine("body")} AS operator_body,
      ${operatorLine("created_at")} AS operator_at,
      ep.harness, r.turn_session AS session_id, r.turn_endpoint AS endpoint_id, ep.cwd, ep.project_root,
      CASE WHEN json_valid(ep.metadata_json) THEN json_extract(ep.metadata_json, '$.branch') END AS branch,
      -- Where the ask was sent from: its own message, by the requester, naming this work item.
      -- Written with the work item, so a minute either side bounds the scan of a long conversation.
      -- "+am.actor_id" keeps SQLite on the conversation index: the operator's own index holds every message they sent.
      (
        SELECT json_extract(am.metadata_json, '$.senderContext.cwd')
        FROM messages am
        WHERE am.conversation_id = r.conversation_id
          AND am.created_at >= r.created_at - 60000
          AND am.created_at <= r.created_at + 60000
          AND +am.actor_id = r.requested_by
          AND json_valid(am.metadata_json)
          AND json_extract(am.metadata_json, '$.collaborationRecordId') = r.id
        ORDER BY am.created_at DESC
        LIMIT 1
      ) AS asked_from
    FROM replied r
    LEFT JOIN messages rm ON rm.id = r.reply_id AND rm.conversation_id = r.conversation_id AND rm.actor_id = r.owner_id
    LEFT JOIN actors owner ON owner.id = r.owner_id
    LEFT JOIN collaboration_records parent ON parent.id = r.parent_id
    LEFT JOIN agent_endpoints ep ON ep.id = (
      SELECT e.id FROM agent_endpoints e WHERE e.agent_id = r.owner_id ORDER BY e.updated_at DESC LIMIT 1
    )`;

  const rows = db.query<FeedWorkRow>(sql).all(...whereArgs, read.limit, ...operatorIds, ...operatorIds, ...operatorIds);
  const tasks: ScoutFeedWork[] = [];
  const gone: string[] = [];
  for (const row of rows) {
    const task = projectFeedWorkRow(row, operatorIds);
    if (task) tasks.push(task);
    else gone.push(row.id);
  }
  return { tasks, gone };
}

/** One picked work item, with the four detail fields the feed reads pulled out in SQL. */
type PickedWorkRow = {
  id: string;
  title: string;
  state: string;
  acceptance_state: string | null;
  owner_id: string | null;
  conversation_id: string | null;
  parent_id: string | null;
  parent_title: string | null;
  created_at: number | string;
  updated_at: number | string;
  invocation_id: unknown;
  requested_by: unknown;
  placement_revision: unknown;
  presentation: string | null;
};

/** A message row as the feed reads it: columns only, no `data_json`. */
type FeedMessageRow = {
  id: string;
  created_at: number;
  body: string | null;
  body_ref_only: number;
  body_blob_sha256: string | null;
};

// A text field of a JSON column, or NULL: an object or number there reads as no value,
// as `asString` did over the parsed record. `json_valid` guards aux detail written by older builds.
const text = (column: string, path: string) =>
  `CASE json_type(${column}, '${path}') WHEN 'text' THEN json_extract(${column}, '${path}') END`;
const detail = (path: string, type?: "text" | "object") =>
  `CASE WHEN json_valid(cr.detail_json) THEN ${type
    ? `CASE json_type(cr.detail_json, '${path}') WHEN '${type}' THEN json_extract(cr.detail_json, '${path}') END`
    : `json_extract(cr.detail_json, '${path}')`} END`;

const PICK_COLUMNS = `cr.id, cr.title, cr.state, cr.acceptance_state, cr.owner_id, cr.conversation_id,
         cr.parent_id, parent.title AS parent_title, cr.created_at, cr.updated_at,
         ${detail("$.metadata.lastInvocationId", "text")} AS invocation_id,
         ${detail("$.requestedById", "text")} AS requested_by,
         ${detail("$.metadata.workPlacement.revision")} AS placement_revision,
         ${detail("$.metadata.derived.presentation", "object")} AS presentation
  FROM collaboration_records cr
  LEFT JOIN collaboration_records parent ON parent.id = cr.parent_id`;
const PICK_ORDER = "ORDER BY cr.updated_at DESC, cr.id DESC";
const MESSAGE_COLUMNS = `m.id, m.created_at, ${spineInlineBodySql("m")} AS body, m.body_ref_only, m.body_blob_sha256`;
const arg = (field: string) => `json_extract(j.value, '$.${field}')`;

/**
 * The statements of one `/v1/feed/work` read, kept apart from their caller so
 * the plan test checks the very text that runs. Each reads one page's rows by
 * index: lists of ids and per-item lookups go in as one `json_each(?)`
 * argument, so a page of any size runs the same statements.
 */
export const FEED_WORK_SQL = {
  /** Aux: a window of work items, newest change first, on (kind, updated_at, id). */
  window: `SELECT ${PICK_COLUMNS}
  WHERE cr.kind = 'work_item' AND cr.updated_at >= ?1 AND cr.updated_at < ?2
  ${PICK_ORDER} LIMIT ?3`,
  /** Aux: items changed since the mark (and not before `since`). */
  changedSinceMark: `SELECT ${PICK_COLUMNS}
  WHERE cr.kind = 'work_item' AND cr.updated_at > ?1 AND cr.updated_at >= ?2
  ${PICK_ORDER} LIMIT ?3`,
  /**
   * Aux: older items whose conversation got a message since the mark. Each
   * conversation gives at most one page, by seek on (conversation_id,
   * updated_at, id), so a long one costs no more than a short one.
   */
  changedInConversations: `SELECT ${PICK_COLUMNS}
  WHERE cr.id IN (
    SELECT near.id FROM json_each(?1) j CROSS JOIN collaboration_records near ON near.id IN (
      SELECT x.id FROM collaboration_records x
      WHERE x.conversation_id = j.value AND +x.kind = 'work_item' AND x.updated_at >= ?2 AND x.updated_at <= ?3
      ORDER BY x.updated_at DESC, x.id DESC LIMIT ?4
    )
    ORDER BY near.updated_at DESC, near.id DESC LIMIT ?4
  )
  ${PICK_ORDER} LIMIT ?4`,
  /**
   * Aux: the items whose operator line opened another task, which then is not a
   * word on this one. On idx_collaboration_records_conversation_work_created: only
   * siblings made in that gap are read, not every later one in a long conversation.
   */
  openedNextTask: `SELECT ${arg("k")} AS k FROM json_each(?1) j
  WHERE EXISTS (
    SELECT 1 FROM collaboration_records nx
    WHERE nx.conversation_id = ${arg("c")}
      AND nx.created_at > ${arg("after")} AND nx.created_at <= ${arg("until")}
      AND nx.kind = 'work_item' AND nx.id <> ${arg("id")}
  )
  LIMIT ?2`,
  /** Spine: conversations with a message since the mark, latest first, a page at a time on idx_conversation_activity. */
  movedConversations: `SELECT id, ${SPINE_CONVERSATION_ACTIVITY_SQL} AS at FROM conversation
  WHERE ${SPINE_CONVERSATION_ACTIVITY_SQL} > ?1 AND ${SPINE_CONVERSATION_ACTIVITY_SQL} <= ?2
    AND (${SPINE_CONVERSATION_ACTIVITY_SQL}, id) < (?2, ?3) AND last_message_at > ?1
  ORDER BY ${SPINE_CONVERSATION_ACTIVITY_SQL} DESC, id DESC LIMIT ?4`,
  invocations: `SELECT id,
    ${text("data_json", "$.collaborationRecordId")} AS record_id,
    ${text("data_json", "$.messageId")} AS message_id,
    ${text("data_json", "$.execution.targetSessionId")} AS target_session,
    ${text("data_json", "$.execution.harness")} AS harness,
    ${text("data_json", "$.executionResolution.sessionId")} AS resolved_session,
    ${text("data_json", "$.executionResolution.harness.resolved")} AS resolved_harness
  FROM invocation WHERE id IN (SELECT value FROM json_each(?1))`,
  /** Each invocation's newest flight generation, on idx_flight_invocation_gen. */
  latestFlights: `SELECT j.value AS invocation_id,
    ${text("f.data_json", "$.metadata.sessionTrace[#-1].sessionId")} AS trace_session,
    ${text("f.data_json", "$.metadata.sessionTrace[#-1].endpointId")} AS trace_endpoint,
    ${text("f.data_json", "$.metadata.sessionTrace[#-1].harness")} AS trace_harness,
    ${text("f.data_json", "$.metadata.taskFinalReplyMessageId")} AS final_reply_id
  FROM json_each(?1) j
  JOIN flight f ON f.id = (
    SELECT x.id FROM flight x WHERE x.invocation_id = j.value ORDER BY x.generation DESC, x.id DESC LIMIT 1
  )`,
  messages: `SELECT m.conversation_id, m.actor_id, ${MESSAGE_COLUMNS}
  FROM message m WHERE m.id IN (SELECT value FROM json_each(?1))`,
  /** The owner's newest reply to each ask, on idx_message_reply: it holds that ask's replies, not the conversation's messages. */
  replies: `SELECT ${arg("k")} AS k, ${MESSAGE_COLUMNS}
  FROM json_each(?1) j
  JOIN message m ON m.id = (
    SELECT r.id FROM message r
    WHERE +r.conversation_id = ${arg("c")} AND +r.actor_id = ${arg("a")} AND r.reply_to_message_id = ${arg("r")}
      AND (${arg("final")} = 0 OR COALESCE(json_extract(r.data_json, '$.metadata.completionReply.kind'), 'final') = 'final')
    ORDER BY r.created_at DESC, r.id ASC LIMIT 1
  )`,
  /** The first line by any operator id after each reply, within the operator window. */
  operatorLines: `SELECT ${arg("k")} AS k, ${MESSAGE_COLUMNS}
  FROM json_each(?1) j
  JOIN message m ON m.id = (
    SELECT o.id FROM message o
    WHERE o.conversation_id = ${arg("c")} AND o.created_at > ${arg("after")} AND o.created_at <= ${arg("until")}
      AND +o.actor_id IN (SELECT value FROM json_each(?2))
    ORDER BY o.created_at ASC, o.id ASC LIMIT 1
  )`,
  /** Where each ask was sent from: the requester's own message naming the item, a minute either side of it. */
  askedFrom: `SELECT ${arg("k")} AS k, (
    SELECT ${text("a.data_json", "$.metadata.senderContext.cwd")} FROM message a
    WHERE a.conversation_id = ${arg("c")} AND a.created_at BETWEEN ${arg("since")} AND ${arg("until")}
      AND +a.actor_id = ${arg("a")} AND json_extract(a.data_json, '$.metadata.collaborationRecordId') = ${arg("w")}
    ORDER BY a.created_at DESC, a.id ASC LIMIT 1
  ) AS cwd FROM json_each(?1) j`,
  askMessages: `SELECT id, conversation_id, actor_id,
    ${text("data_json", "$.metadata.collaborationRecordId")} AS record_id,
    ${text("data_json", "$.metadata.senderContext.cwd")} AS cwd
  FROM message WHERE id IN (SELECT value FROM json_each(?1))`,
  actors: "SELECT id, display_name FROM actor WHERE id IN (SELECT value FROM json_each(?1))",
  /** Each owner's endpoint by persisted update time, including writes that omitted it in the payload. */
  latestEndpoints: `SELECT j.value AS actor_id,
    ${text("e.data_json", "$.harness")} AS harness,
    ${text("e.data_json", "$.cwd")} AS cwd,
    ${text("e.data_json", "$.projectRoot")} AS project_root,
    ${text("e.data_json", "$.metadata.branch")} AS branch
  FROM json_each(?1) j
  JOIN endpoint e ON e.id = (
    SELECT x.id FROM endpoint x WHERE x.actor_id = j.value ORDER BY x.updated_at DESC, x.id ASC LIMIT 1
  )`,
} as const;

const NO_UNTIL = Number.MAX_SAFE_INTEGER;

/** The most conversations a changed read follows; past it the mark is no delta and the read answers the window. */
export const FEED_WORK_MOVED_CONVERSATIONS = FEED_WORK_LIMITS.listLimit;

/** A read with no limit (`-1`), or one past the cap, is held to `FEED_WORK_LIMITS.listLimit` items. */
export function feedWorkLimit(limit: number): number {
  return Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, FEED_WORK_LIMITS.listLimit) : FEED_WORK_LIMITS.listLimit;
}

/** The page of work items one read names, newest change first, never more than `limit`. */
function pickFeedWork(auxDb: ControlPlaneSqliteDatabase, spine: FeedWorkSpineReader, read: ScoutFeedWorkRead): PickedWorkRow[] {
  const limit = feedWorkLimit(read.limit);
  const windowPage = (since: number, until: number) =>
    auxDb.query<PickedWorkRow>(FEED_WORK_SQL.window).all(since, until, limit);
  if (read.mode === "window") return windowPage(read.since, read.until ?? NO_UNTIL);
  const since = read.since ?? 0;
  const recent = auxDb.query<PickedWorkRow>(FEED_WORK_SQL.changedSinceMark).all(read.mark, since, limit);
  if (recent.length >= limit) return recent;
  // Every item changed since the mark sorts before every older one, so the
  // older items whose conversation moved fill what is left of the page.
  if (since > read.mark) return recent;
  const room = limit - recent.length;
  const older: PickedWorkRow[] = [];
  // Follow the latest moved conversations until the page is full. Each round
  // takes four times the last, so few rounds reach the cap when most chats
  // hold no work, and a full page never depends on how many moved.
  let at = NO_UNTIL, id = "";
  for (let followed = 0, take = room; older.length < room; take *= 4) {
    if (followed >= FEED_WORK_MOVED_CONVERSATIONS) {
      // So many conversations moved that the mark is no delta: answer the window
      // since `since` instead, a superset a feed merges like any other page.
      return windowPage(since, NO_UNTIL);
    }
    take = Math.min(take, FEED_WORK_MOVED_CONVERSATIONS - followed);
    const moved = spine.readInternal((db) => db.query<{ id: string; at: number }>(FEED_WORK_SQL.movedConversations)
      .all(read.mark, at, id, take + 1));
    const page = moved.slice(0, take);
    if (page.length === 0) break;
    // An item has one conversation, so no round returns one again.
    older.push(...auxDb.query<PickedWorkRow>(FEED_WORK_SQL.changedInConversations)
      .all(JSON.stringify(page.map((row) => row.id)), since, read.mark, room));
    if (moved.length <= take) break;
    followed += take;
    ({ at, id } = page.at(-1)!);
  }
  older.sort((a, b) => Number(b.updated_at) - Number(a.updated_at) || (a.id < b.id ? 1 : -1));
  return recent.concat(older.slice(0, room));
}

/**
 * Spine-backed read of work items (`GET /v1/feed/work`): work items stay in the
 * aux SQLite database (`control-plane.sqlite`), while core entities (actors,
 * endpoints, invocations, flights, and messages) live in Spine (`spine.sqlite`).
 *
 * The page is picked first, by index and bounded by `limit`; then it is
 * hydrated by a fixed set of statements over the page's ids, so the cost of a
 * read follows the items it returns, never the work items kept.
 */
export function queryFeedWorkFromSpine(
  auxDb: ControlPlaneSqliteDatabase,
  spine: FeedWorkSpineReader,
  read: ScoutFeedWorkRead,
  operatorIds: readonly string[],
): ScoutFeedWorkPage {
  const tasks: ScoutFeedWork[] = [];
  const gone: string[] = [];
  const rows: PickedWorkRow[] = [];
  for (const row of pickFeedWork(auxDb, spine, read)) {
    if (feedWorkState(row.state)) rows.push(row);
    else gone.push(row.id);
  }
  if (rows.length === 0) return { tasks, gone };

  const bodyOf = (message: FeedMessageRow | undefined): string | null => {
    if (!message) return null;
    if (message.body_ref_only !== 1) return message.body;
    return message.body_blob_sha256 ? spine.readBlob(message.body_blob_sha256) : null;
  };
  const ids = (values: Iterable<string | null>) => JSON.stringify([...new Set([...values].filter((value): value is string => Boolean(value)))]);

  const lookups = spine.readInternal((db) => {
    const invocations = new Map(db.query<{
      id: string; record_id: string | null; message_id: string | null; target_session: string | null;
      harness: string | null; resolved_session: string | null; resolved_harness: string | null;
    }>(FEED_WORK_SQL.invocations).all(ids(rows.map((row) => asString(row.invocation_id)))).map((inv) => [inv.id, inv]));
    // An invocation counts only while it names this item.
    const invocationOf = (row: PickedWorkRow) => {
      const id = asString(row.invocation_id);
      const inv = id ? invocations.get(id) : undefined;
      return inv && inv.record_id === row.id ? inv : undefined;
    };
    const flights = new Map(db.query<{
      invocation_id: string; trace_session: string | null; trace_endpoint: string | null; trace_harness: string | null; final_reply_id: string | null;
    }>(FEED_WORK_SQL.latestFlights).all(ids(rows.map((row) => invocationOf(row)?.id ?? null))).map((flight) => [flight.invocation_id, flight]));
    const flightOf = (row: PickedWorkRow) => {
      const inv = invocationOf(row);
      return inv ? flights.get(inv.id) : undefined;
    };

    // The turn's reply: the flight's explicit final reply, else the owner's newest reply to the ask.
    type Located = FeedMessageRow & { conversation_id: string; actor_id: string };
    const explicit = new Map(db.query<Located>(FEED_WORK_SQL.messages)
      .all(ids(rows.map((row) => flightOf(row)?.final_reply_id ?? null))).map((message) => [message.id, message]));
    const replies = new Map<number, FeedMessageRow>();
    const replyAsks: Array<{ k: number; c: string; a: string; r: string; final: number }> = [];
    rows.forEach((row, k) => {
      const candidate = explicit.get(flightOf(row)?.final_reply_id ?? "");
      if (candidate && candidate.conversation_id === row.conversation_id && candidate.actor_id === row.owner_id) {
        replies.set(k, candidate);
        return;
      }
      const askId = invocationOf(row)?.message_id;
      if (row.conversation_id && row.owner_id && askId) {
        replyAsks.push({ k, c: row.conversation_id, a: row.owner_id, r: askId, final: row.state === "working" ? 0 : 1 });
      }
    });
    if (replyAsks.length > 0) {
      for (const reply of db.query<FeedMessageRow & { k: number }>(FEED_WORK_SQL.replies).all(JSON.stringify(replyAsks))) {
        replies.set(reply.k, reply);
      }
    }

    // The operator's first line after the reply, within the operator window.
    const operatorLines = new Map<number, FeedMessageRow>();
    const operatorAsks: Array<{ k: number; c: string; after: number; until: number }> = [];
    if (operatorIds.length > 0) {
      rows.forEach((row, k) => {
        if (!row.conversation_id) return;
        const after = num(replies.get(k)?.created_at) ?? num(row.updated_at) ?? 0;
        operatorAsks.push({ k, c: row.conversation_id, after, until: after + FEED_WORK_LIMITS.operatorWindowMs });
      });
    }
    if (operatorAsks.length > 0) {
      for (const line of db.query<FeedMessageRow & { k: number }>(FEED_WORK_SQL.operatorLines)
        .all(JSON.stringify(operatorAsks), JSON.stringify(operatorIds))) {
        operatorLines.set(line.k, line);
      }
    }

    // Where the ask was sent from, even in a long conversation: the requester's
    // own message naming the item, else the invocation's ask message.
    const askedFrom = new Map<number, string>();
    const askProbes: Array<{ k: number; c: string; a: string; w: string; since: number; until: number }> = [];
    rows.forEach((row, k) => {
      const requestedBy = asString(row.requested_by);
      if (!requestedBy || !row.conversation_id) return;
      const createdAt = num(row.created_at) ?? num(row.updated_at) ?? 0;
      askProbes.push({ k, c: row.conversation_id, a: requestedBy, w: row.id, since: createdAt - 60_000, until: createdAt + 60_000 });
    });
    const fallbacks: Array<{ k: number; messageId: string }> = [];
    if (askProbes.length > 0) {
      for (const probe of db.query<{ k: number; cwd: string | null }>(FEED_WORK_SQL.askedFrom).all(JSON.stringify(askProbes))) {
        const cwd = asString(probe.cwd);
        if (cwd) {
          askedFrom.set(probe.k, cwd);
          continue;
        }
        const messageId = invocationOf(rows[probe.k]!)?.message_id;
        if (messageId) fallbacks.push({ k: probe.k, messageId });
      }
    }
    if (fallbacks.length > 0) {
      const askMessages = new Map(db.query<{ id: string; conversation_id: string; actor_id: string; record_id: string | null; cwd: string | null }>(
        FEED_WORK_SQL.askMessages,
      ).all(ids(fallbacks.map((fallback) => fallback.messageId))).map((message) => [message.id, message]));
      for (const { k, messageId } of fallbacks) {
        const row = rows[k]!;
        const message = askMessages.get(messageId);
        const cwd = asString(message?.cwd);
        if (message && cwd && message.conversation_id === row.conversation_id
          && message.actor_id === asString(row.requested_by) && message.record_id === row.id) askedFrom.set(k, cwd);
      }
    }

    const owners = ids(rows.map((row) => row.owner_id));
    const actors = new Map(db.query<{ id: string; display_name: string | null }>(FEED_WORK_SQL.actors).all(owners)
      .map((actor) => [actor.id, actor.display_name]));
    const endpoints = new Map(db.query<{
      actor_id: string; harness: string | null; cwd: string | null; project_root: string | null; branch: string | null;
    }>(FEED_WORK_SQL.latestEndpoints).all(owners).map((endpoint) => [endpoint.actor_id, endpoint]));

    return { invocationOf, flightOf, replies, operatorLines, askedFrom, actors, endpoints };
  });

  // A first line that opened the next task is an ask, not a word on this one,
  // and every later line also falls after that task.
  const openedNext = new Set<number>();
  const firstLines: Array<{ k: number; c: string; id: string; after: number; until: number }> = [];
  for (const [k, line] of lookups.operatorLines) {
    const row = rows[k]!;
    const after = num(lookups.replies.get(k)?.created_at) ?? num(row.updated_at) ?? 0;
    firstLines.push({ k, c: row.conversation_id!, id: row.id, after, until: line.created_at + 60_000 });
  }
  if (firstLines.length > 0) {
    for (const hit of auxDb.query<{ k: number }>(FEED_WORK_SQL.openedNextTask).all(JSON.stringify(firstLines), firstLines.length)) openedNext.add(hit.k);
  }

  rows.forEach((row, k) => {
    const inv = lookups.invocationOf(row);
    const flight = lookups.flightOf(row);
    const reply = lookups.replies.get(k);
    const replyBody = bodyOf(reply);
    const operator = openedNext.has(k) ? undefined : lookups.operatorLines.get(k);
    const endpoint = row.owner_id ? lookups.endpoints.get(row.owner_id) : undefined;
    const projected = projectFeedWorkRow(
      {
        id: row.id,
        title: row.title,
        state: row.state,
        acceptance_state: row.acceptance_state,
        owner_id: row.owner_id,
        owner_name: row.owner_id ? asString(lookups.actors.get(row.owner_id)) : null,
        conversation_id: row.conversation_id,
        parent_id: row.parent_id,
        parent_title: row.parent_title,
        created_at: row.created_at,
        updated_at: row.updated_at,
        requested_by: asString(row.requested_by),
        placement_revision: num(row.placement_revision),
        presentation: row.presentation,
        reply_id: reply?.id ?? null,
        reply_body: replyBody !== null ? replyBody.slice(0, FEED_WORK_LIMITS.replyCharacters) : null,
        reply_at: reply ? num(reply.created_at) : null,
        operator_id: operator?.id ?? null,
        operator_body: bodyOf(operator),
        operator_at: num(operator?.created_at),
        harness: asString(endpoint?.harness) ?? asString(flight?.trace_harness) ?? asString(inv?.resolved_harness) ?? asString(inv?.harness),
        session_id: asString(flight?.trace_session) ?? asString(inv?.resolved_session) ?? asString(inv?.target_session),
        endpoint_id: asString(flight?.trace_endpoint),
        cwd: asString(endpoint?.cwd),
        project_root: asString(endpoint?.project_root),
        branch: asString(endpoint?.branch),
        asked_from: lookups.askedFrom.get(k) ?? null,
      },
      operatorIds,
    );
    if (projected) tasks.push(projected);
    else gone.push(row.id);
  });

  return { tasks, gone };
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clip(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

type PresentationRecord = {
  schema?: unknown;
  kind?: unknown;
  sourceId?: unknown;
  sourceVersion?: unknown;
  body?: { title?: unknown; headline?: unknown; caption?: unknown; summary?: unknown } | null;
};

const MISSING: ScoutFeedWorkPresentation = { status: "missing", title: null, caption: null };

/**
 * A derived record counts only while it names the item's current version,
 * `r<placement revision>.u<updatedAt>`. The body's shape is a feed's:
 * { title | headline, caption | summary }.
 */
export function readFeedPresentation(raw: string | null, id: string, updatedAt: number, revision: number): ScoutFeedWorkPresentation {
  if (!raw) return MISSING;
  let record: PresentationRecord;
  try { record = JSON.parse(raw) as PresentationRecord; } catch { return MISSING; }
  if (record.schema !== "openscout.derived.v1" || record.kind !== "presentation") return MISSING;
  const current = record.sourceId === id && record.sourceVersion === `r${revision}.u${updatedAt}`;
  const title = clip(record.body?.title, 200) ?? clip(record.body?.headline, 200);
  const caption = clip(record.body?.caption, 400) ?? clip(record.body?.summary, 400);
  return { status: current ? "current" : "stale", title, caption };
}

export function projectFeedWorkRow(row: FeedWorkRow, operatorIds: readonly string[]): ScoutFeedWork | null {
  const state = feedWorkState(row.state);
  if (!state) return null;
  const updatedAt = num(row.updated_at) ?? 0;
  const replyAt = num(row.reply_at);
  const operatorAt = num(row.operator_at);
  const operatorText = row.operator_body?.trim();
  return {
    id: row.id,
    title: row.title,
    state,
    accepted: row.acceptance_state === "accepted",
    operatorAsked: row.requested_by != null && (row.requested_by === "operator" || operatorIds.includes(row.requested_by)),
    askedFrom: clip(row.asked_from, 4096),
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    harness: row.harness ?? null,
    sessionId: row.session_id ?? null,
    endpointId: row.endpoint_id ?? null,
    conversationId: row.conversation_id,
    parentId: row.parent_id,
    parentTitle: row.parent_title,
    projectRoot: row.project_root ?? null,
    cwd: row.cwd ?? null,
    branch: clip(row.branch, 512),
    createdAt: num(row.created_at) ?? updatedAt,
    updatedAt,
    finishedAt: replyAt ?? updatedAt,
    replyId: row.reply_id ?? null,
    reply: row.reply_body?.trim() || null,
    operator: operatorText && operatorAt != null ? { id: row.operator_id ?? null, text: operatorText, at: operatorAt } : null,
    presentation: readFeedPresentation(row.presentation, row.id, updatedAt, num(row.placement_revision) ?? 0),
  };
}

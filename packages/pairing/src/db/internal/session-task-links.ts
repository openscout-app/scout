/**
 * What a session or agent works on, read from the ask that started or last
 * steered it: the invocation's work item and the first line of its task.
 * Derived at read time from `invocations` and `collaboration_records`, so it
 * needs no write path and no backfill.
 */
import {
  EMPTY_SESSION_TASK_LINK,
  resolveSessionTaskLink,
  type SessionTaskLink,
} from "@openscout/protocol";
import { db, spineDb } from "./db.ts";
import {
  latestPerConversationArmsSql,
  pickLatestPerRequest,
  sqlTimestampMsExpression,
} from "./sql-helpers.ts";

type TaskLinkRow = {
  target_agent_id: string;
  task: string | null;
  collaboration_record_id: string | null;
  action: string | null;
  created_at_ms: number | null;
  work_item_title: string | null;
};

function linkFromRow(row: TaskLinkRow | null | undefined): SessionTaskLink {
  if (!row) return { ...EMPTY_SESSION_TASK_LINK };
  return resolveSessionTaskLink(
    [{
      task: row.task,
      collaborationRecordId: row.collaboration_record_id,
      action: row.action,
      createdAt: row.created_at_ms,
    }],
    () => row.work_item_title,
  );
}

function isMissingTable(error: unknown): boolean {
  return error instanceof Error && error.message.includes("no such table");
}

const createdAtMs = sqlTimestampMsExpression("i.created_at");
const TASK_LINK_COLUMNS = `
  i.target_agent_id,
  i.task,
  i.collaboration_record_id,
  i.action,
  ${createdAtMs} AS created_at_ms,
  cr.title AS work_item_title`;

/**
 * The latest ask in a conversation. When the conversation belongs to one
 * agent, only asks to that agent count: in a direct between two agents the
 * session is the target's, not the requester's.
 */
export function querySessionTaskLinkForConversation(
  conversationId: string,
  targetAgentId: string | null,
): SessionTaskLink {
  try {
    const row = db().prepare(
      `SELECT ${TASK_LINK_COLUMNS}
       FROM invocations i
       LEFT JOIN collaboration_records cr ON cr.id = i.collaboration_record_id
       WHERE i.conversation_id = ?
         AND i.action != 'wake'
         AND (? IS NULL OR i.target_agent_id = ?)
       ORDER BY ${createdAtMs} DESC, i.id DESC
       LIMIT 1`,
    ).get(conversationId, targetAgentId, targetAgentId) as TaskLinkRow | null;
    return linkFromRow(row);
  } catch (error) {
    if (isMissingTable(error)) return { ...EMPTY_SESSION_TASK_LINK };
    throw error;
  }
}

/**
 * `querySessionTaskLinkForConversation` for many conversations in one
 * statement, in request order.
 */
export const SESSION_TASK_LINKS_FOR_CONVERSATIONS_SQL = latestPerConversationArmsSql({
  table: "invocations",
  alias: "i",
  columns: `i.id AS invocation_id,${TASK_LINK_COLUMNS}`,
  conversationIdExpression: "json_extract(j.value, '$.conversationId')",
  filter: (alias) => `${alias}.action != 'wake'
            AND (json_extract(j.value, '$.targetAgentId') IS NULL
              OR ${alias}.target_agent_id = json_extract(j.value, '$.targetAgentId'))`,
  joins: "LEFT JOIN collaboration_records cr ON cr.id = i.collaboration_record_id",
});

export function querySessionTaskLinksForConversations(
  requests: ReadonlyArray<{ conversationId: string; targetAgentId: string | null }>,
): SessionTaskLink[] {
  if (requests.length === 0) return [];
  let rows: Array<TaskLinkRow & { request_key: number; invocation_id: string }>;
  try {
    rows = db().prepare(SESSION_TASK_LINKS_FOR_CONVERSATIONS_SQL).all(JSON.stringify(requests)) as typeof rows;
  } catch (error) {
    if (isMissingTable(error)) return requests.map(() => ({ ...EMPTY_SESSION_TASK_LINK }));
    throw error;
  }
  const latest = pickLatestPerRequest(rows, (row) => row.invocation_id);
  return requests.map((_, index) => linkFromRow(latest.get(index)));
}

/** The latest ask to each agent, keyed by agent id. Agents with none are absent. */
export function querySessionTaskLinksForAgents(agentIds: string[]): Map<string, SessionTaskLink> {
  const links = new Map<string, SessionTaskLink>();
  if (agentIds.length === 0) return links;
  const spine = spineDb();
  if (spine) {
    let rows: Array<{
      target_agent_id: string;
      task: string | null;
      collaboration_record_id: string | null;
      action: string | null;
      created_at_ms: number | null;
    }>;
    try {
      rows = spine.prepare(
        `SELECT target_agent_id, task, collaboration_record_id, action, created_at_ms
         FROM (
           SELECT
             i.target_actor_id AS target_agent_id,
             json_extract(i.data_json, '$.task') AS task,
             json_extract(i.data_json, '$.collaborationRecordId') AS collaboration_record_id,
             i.action,
             i.created_at AS created_at_ms,
             ROW_NUMBER() OVER (
               PARTITION BY i.target_actor_id
               ORDER BY i.created_at DESC, i.id DESC
             ) AS rank
           FROM invocation i
           WHERE i.target_actor_id IN (SELECT value FROM json_each(?))
             AND i.action != 'wake'
         )
         WHERE rank = 1`,
      ).all(JSON.stringify(agentIds)) as typeof rows;
    } catch (error) {
      if (isMissingTable(error)) return links;
      throw error;
    }
    const collabIds = [...new Set(rows.map((r) => r.collaboration_record_id).filter((id): id is string => Boolean(id)))];
    const titles = new Map<string, string>();
    if (collabIds.length > 0) {
      try {
        for (const r of db().prepare(
          "SELECT id, title FROM collaboration_records WHERE id IN (SELECT value FROM json_each(?))",
        ).all(JSON.stringify(collabIds)) as Array<{ id: string; title: string }>) {
          titles.set(r.id, r.title);
        }
      } catch {
        // optional title lookup
      }
    }
    for (const row of rows) {
      links.set(row.target_agent_id, linkFromRow({
        ...row,
        work_item_title: row.collaboration_record_id ? (titles.get(row.collaboration_record_id) ?? null) : null,
      }));
    }
    return links;
  }
  let rows: TaskLinkRow[];
  try {
    rows = db().prepare(
      `SELECT target_agent_id, task, collaboration_record_id, action, created_at_ms, work_item_title
       FROM (
         SELECT ${TASK_LINK_COLUMNS},
           ROW_NUMBER() OVER (
             PARTITION BY i.target_agent_id
             ORDER BY ${createdAtMs} DESC, i.id DESC
           ) AS rank
         FROM invocations i
         LEFT JOIN collaboration_records cr ON cr.id = i.collaboration_record_id
         WHERE i.target_agent_id IN (SELECT value FROM json_each(?))
           AND i.action != 'wake'
       )
       WHERE rank = 1`,
    ).all(JSON.stringify(agentIds)) as TaskLinkRow[];
  } catch (error) {
    if (isMissingTable(error)) return links;
    throw error;
  }
  for (const row of rows) links.set(row.target_agent_id, linkFromRow(row));
  return links;
}

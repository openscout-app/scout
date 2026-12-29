/**
 * Web-shaped agent listing queries.
 *
 * Lifted from db-queries.ts as part of SCO-031 Phase C. The
 * Agent rows expose an existing chat id when one exists. They do not mint or
 * synthesize chat ids; chat creation goes through the broker.
 */

import { agentRosterTag, directChannelNaturalKey, EMPTY_SESSION_TASK_LINK, type AgentRosterTag } from "@openscout/protocol";

import { db, spineDb } from "./internal/db.ts";
import { querySessionTaskLinksForAgents } from "./internal/session-task-links.ts";
import { metadataString } from "./internal/parse.ts";
import {
  compact,
  resolveHarnessLogPath,
  resolveHarnessSessionIdForAgent,
} from "./internal/paths.ts";
import { resolveTerminalSurface } from "../core/terminal-surfaces.ts";
import {
  LATEST_AGENT_ENDPOINT_JOIN,
  latestAgentEndpointIdSql,
  activeAgentMetadataPredicate,
  queryAgentFlightPhases,
  sqlTimestampMsCoalesceExpression,
  sqlTimestampMsExpression,
  summarizeAgentState,
  type AgentFlightPhase,
} from "./internal/sql-helpers.ts";
import type { WebAgent } from "../shared/api/web.ts";

export const DIRECT_CONVERSATIONS_BY_NATURAL_KEY_SQL = `SELECT id, json_extract(metadata_json, '$.naturalKey') AS natural_key
     FROM conversations
     WHERE kind = 'direct'
       AND json_extract(metadata_json, '$.naturalKey') IN (SELECT value FROM json_each(?))
     ORDER BY created_at ASC`;

export const SPINE_DIRECT_CONVERSATIONS_BY_NATURAL_KEY_SQL = `SELECT id, json_extract(data_json, '$.metadata.naturalKey') AS natural_key
     FROM conversation
     WHERE kind = 'direct'
       AND json_extract(data_json, '$.metadata.naturalKey') IN (SELECT value FROM json_each(?))
     ORDER BY created_at ASC`;

function existingDirectConversationIdsForAgents(agentIds: string[]): Map<string, string> {
  const agentIdByNaturalKey = new Map(
    agentIds.map((agentId) => [directChannelNaturalKey(["operator", agentId]), agentId]),
  );
  const conversationIdByAgentId = new Map<string, string>();
  if (agentIdByNaturalKey.size === 0) return conversationIdByAgentId;

  // One query for the whole page, bounded to the requested agents' natural
  // keys, oldest first so the canonical (oldest) conversation wins. It seeks
  // idx_conversations_direct_natural_key instead of reading every direct
  // conversation.
  const spine = spineDb();
  const rows = (spine
    ? spine.prepare(SPINE_DIRECT_CONVERSATIONS_BY_NATURAL_KEY_SQL)
    : db().prepare(DIRECT_CONVERSATIONS_BY_NATURAL_KEY_SQL)
  ).all(JSON.stringify([...agentIdByNaturalKey.keys()])) as Array<{ id: string; natural_key: string | null }>;
  for (const row of rows) {
    if (!row.natural_key) continue;
    const agentId = agentIdByNaturalKey.get(row.natural_key);
    if (agentId && !conversationIdByAgentId.has(agentId)) {
      conversationIdByAgentId.set(agentId, row.id);
    }
  }
  return conversationIdByAgentId;
}

type AgentQueryRow = {
  id: string;
  definition_id: string;
  node_qualifier: string | null;
  workspace_qualifier: string | null;
  selector: string | null;
  name: string;
  handle: string | null;
  actor_created_at: number | null;
  agent_class: string;
  default_selector: string | null;
  wake_policy: string | null;
  capabilities_json: string | null;
  metadata_json: string | null;
  authority_node_id: string | null;
  authority_node_name: string | null;
  home_node_id: string | null;
  home_node_name: string | null;
  owner_id: string | null;
  owner_name: string | null;
  owner_handle: string | null;
  harness: string | null;
  transport: string | null;
  state: string | null;
  project_root: string | null;
  cwd: string | null;
  session_id: string | null;
  endpoint_metadata_json: string | null;
  updated_at: number | null;
};

const actorCreatedAtExpression = sqlTimestampMsExpression("ac.created_at");
const endpointUpdatedAtExpression = sqlTimestampMsExpression("ep.updated_at");
const AGENT_ROW_SELECT = `SELECT
  a.id,
  a.definition_id,
  a.node_qualifier,
  a.workspace_qualifier,
  a.selector,
  ac.display_name AS name,
  ac.handle,
  ${actorCreatedAtExpression} AS actor_created_at,
  a.agent_class,
  a.default_selector,
  a.wake_policy,
  a.capabilities_json,
  a.metadata_json,
  a.authority_node_id,
  an.name AS authority_node_name,
  a.home_node_id,
  hn.name AS home_node_name,
  a.owner_id,
  oa.display_name AS owner_name,
  oa.handle AS owner_handle,
  ep.harness,
  ep.transport,
  ep.state,
  ep.project_root,
  ep.cwd,
  ep.session_id,
  ep.metadata_json AS endpoint_metadata_json,
  ${endpointUpdatedAtExpression} AS updated_at
FROM agents a
JOIN actors ac ON ac.id = a.id
LEFT JOIN nodes an ON an.id = a.authority_node_id
LEFT JOIN nodes hn ON hn.id = a.home_node_id
LEFT JOIN actors oa ON oa.id = a.owner_id
${LATEST_AGENT_ENDPOINT_JOIN}`;

/**
 * Live agents ordered by their latest endpoint time, newest first. The roster
 * starts from agents, not endpoints: most registrations are retired or stale,
 * and `idx_agents_active_fleet` holds only the live ones, so each live agent
 * costs one covering MAX seek on `idx_agent_endpoints_agent_updated_at`. The
 * former statement walked every endpoint through a CASE-expression index and
 * sorted each agent's endpoints in a correlated subquery, once per endpoint.
 *
 * MAX of the normalized time is the latest endpoint's time, so legacy-second
 * endpoints still order with millisecond ones. Agents whose latest endpoint is
 * not positive, or who have none, come from the fallback query below.
 *
 * Exported so the query-plan regression test explains the production SQL.
 */
export const RECENT_ENDPOINT_AGENT_IDS_SQL = `WITH latest AS MATERIALIZED (
    SELECT a.id, (
      SELECT MAX(${sqlTimestampMsExpression("ep2.updated_at")})
      FROM agent_endpoints ep2
      WHERE ep2.agent_id = a.id
    ) AS ts
    FROM agents a
    WHERE ${activeAgentMetadataPredicate("a")}
  )
  SELECT latest.id
  FROM latest
  JOIN actors ac ON ac.id = latest.id
  WHERE latest.ts > 0
  ORDER BY latest.ts DESC, ac.display_name ASC
  LIMIT ?`;

function queryAgentIdsForBoundedRoster(limit: number): string[] {
  const database = db();
  const recentIds = database.prepare(RECENT_ENDPOINT_AGENT_IDS_SQL).all(limit) as Array<{ id: string }>;
  if (recentIds.length >= limit) {
    return recentIds.map((row) => row.id);
  }

  // Endpoints use positive epoch timestamps (including legacy seconds). Only
  // databases with fewer endpoint-backed agents than the page size reach this
  // path. Keep the full COALESCE ordering here so zero/negative legacy rows
  // still interleave with agents that have no endpoint exactly as before.
  const endpointUpdatedAtExpression = sqlTimestampMsExpression("ep.updated_at");
  const fallbackIds = database
    .prepare(
      `SELECT a.id
       FROM agents a
       JOIN actors ac ON ac.id = a.id
       ${LATEST_AGENT_ENDPOINT_JOIN}
       WHERE ${activeAgentMetadataPredicate("a")}
         AND COALESCE(${endpointUpdatedAtExpression}, 0) <= 0
       ORDER BY COALESCE(${endpointUpdatedAtExpression}, 0) DESC, ac.display_name ASC
       LIMIT ?`,
    )
    .all(limit - recentIds.length) as Array<{ id: string }>;
  return [...recentIds, ...fallbackIds].map((row) => row.id);
}

function queryAgentRowsByIds(agentIds: string[]): AgentQueryRow[] {
  if (agentIds.length === 0) return [];

  return db()
    .prepare(
      `${AGENT_ROW_SELECT}
       WHERE a.id IN (SELECT value FROM json_each(?))
         AND ${activeAgentMetadataPredicate("a")}
       ORDER BY COALESCE(${endpointUpdatedAtExpression}, 0) DESC, ac.display_name ASC`,
    )
    .all(JSON.stringify(agentIds)) as AgentQueryRow[];
}

/**
 * Latest endpoint session id → agent id, for joining pairing-session
 * attention items (which only know their session) to fleet agents. Bounded to
 * the requested session ids: only endpoints that claim one of them are read,
 * then each is kept only if it is its live agent's latest endpoint.
 *
 * Session ids are not unique across agents (a re-registered agent can leave a
 * stale row claiming the same session), so rows are ordered oldest-first and
 * the most recently updated endpoint wins the map slot.
 */
export const AGENT_IDS_BY_ENDPOINT_SESSION_ID_SQL = (() => {
  // Each requested id seeks idx_agent_endpoints_session_updated, then its
  // agent by primary key; CROSS JOIN keeps that order, so the live-agent
  // index never drives the walk. The ids are trimmed before binding; the
  // column is compared raw so the seek can use the index. Where several
  // agents' latest endpoints share a session, the caller keeps the newest:
  // the rows are bounded by the request, so that pick needs no sort.
  return `SELECT a.id, ep.session_id, ${sqlTimestampMsCoalesceExpression("ep.updated_at")} AS updated_at_ms
     FROM json_each(?) requested
     CROSS JOIN agent_endpoints ep ON ep.session_id = requested.value
     CROSS JOIN agents a ON a.id = ep.agent_id
     WHERE ${activeAgentMetadataPredicate("a")}
       AND ep.session_id IS NOT NULL
       AND ep.id = (
         ${latestAgentEndpointIdSql("a.id")}
       )`;
})();

const SPINE_ACTIVE_AGENT_PREDICATE = `a.kind = 'agent'
  AND COALESCE(json_extract(a.data_json, '$.metadata.retiredFromFleet'), 0) != 1
  AND COALESCE(json_extract(a.data_json, '$.metadata.staleLocalRegistration'), 0) != 1`;

const SPINE_AGENT_ROW_SELECT = `SELECT
  a.id,
  COALESCE(json_extract(a.data_json, '$.definitionId'), a.id) AS definition_id,
  json_extract(a.data_json, '$.nodeQualifier') AS node_qualifier,
  json_extract(a.data_json, '$.workspaceQualifier') AS workspace_qualifier,
  json_extract(a.data_json, '$.selector') AS selector,
  a.display_name AS name,
  a.handle,
  a.created_at AS actor_created_at,
  COALESCE(a.agent_class, json_extract(a.data_json, '$.agentClass'), 'general') AS agent_class,
  json_extract(a.data_json, '$.defaultSelector') AS default_selector,
  json_extract(a.data_json, '$.wakePolicy') AS wake_policy,
  json_extract(a.data_json, '$.capabilities') AS capabilities_json,
  json_extract(a.data_json, '$.metadata') AS metadata_json,
  a.authority_node_id,
  an.name AS authority_node_name,
  a.home_node_id,
  hn.name AS home_node_name,
  a.owner_id,
  oa.display_name AS owner_name,
  oa.handle AS owner_handle,
  json_extract(ep.data_json, '$.harness') AS harness,
  ep.transport,
  ep.state,
  json_extract(ep.data_json, '$.projectRoot') AS project_root,
  json_extract(ep.data_json, '$.cwd') AS cwd,
  json_extract(ep.data_json, '$.sessionId') AS session_id,
  json_extract(ep.data_json, '$.metadata') AS endpoint_metadata_json,
  ep.updated_at AS updated_at
FROM actor a
LEFT JOIN node an ON an.id = a.authority_node_id
LEFT JOIN node hn ON hn.id = a.home_node_id
LEFT JOIN actor oa ON oa.id = a.owner_id
LEFT JOIN endpoint ep ON ep.id = (
  SELECT ep2.id FROM endpoint ep2
  WHERE ep2.actor_id = a.id
  ORDER BY ep2.updated_at DESC, ep2.id DESC
  LIMIT 1
)`;

export function queryAgentIdsByEndpointSessionId(sessionIds: Iterable<string>): Map<string, string> {
  const map = new Map<string, string>();
  const requested = [...new Set([...sessionIds].map((sessionId) => sessionId.trim()).filter(Boolean))];
  if (requested.length === 0) return map;
  const spine = spineDb();
  const rows = (spine
    ? spine.prepare(
        `SELECT a.id, json_extract(ep.data_json, '$.sessionId') AS session_id, COALESCE(ep.updated_at, 0) AS updated_at_ms
         FROM endpoint ep
         JOIN actor a ON a.id = ep.actor_id
         WHERE ${SPINE_ACTIVE_AGENT_PREDICATE}
           AND json_extract(ep.data_json, '$.sessionId') IN (SELECT value FROM json_each(?))
           AND ep.id = (
             SELECT ep2.id FROM endpoint ep2
             WHERE ep2.actor_id = a.id
             ORDER BY ep2.updated_at DESC, ep2.id DESC
             LIMIT 1
           )`,
      ).all(JSON.stringify(requested))
    : db().prepare(AGENT_IDS_BY_ENDPOINT_SESSION_ID_SQL).all(JSON.stringify(requested))
  ) as Array<{ id: string; session_id: string; updated_at_ms: number }>;
  const newest = new Map<string, number>();
  for (const row of rows) {
    const sessionId = row.session_id.trim();
    if (!sessionId) continue;
    const seen = newest.get(sessionId);
    // The former ORDER BY ... ASC let the last (newest) row win, ties included.
    if (seen === undefined || row.updated_at_ms >= seen) {
      newest.set(sessionId, row.updated_at_ms);
      map.set(sessionId, row.id);
    }
  }
  return map;
}

export function queryAgents(limit = 500): WebAgent[] {
  const flightPhases = queryAgentFlightPhases();
  const spine = spineDb();
  let rows: AgentQueryRow[];
  if (spine) {
    rows = spine.prepare(
      `${SPINE_AGENT_ROW_SELECT}
       WHERE ${SPINE_ACTIVE_AGENT_PREDICATE}
       ORDER BY COALESCE(ep.updated_at, 0) DESC, a.display_name ASC
       LIMIT ?`,
    ).all(limit) as AgentQueryRow[];
  } else if (limit < 0) {
    rows = db()
      .prepare(
        `${AGENT_ROW_SELECT}
         WHERE ${activeAgentMetadataPredicate("a")}
         ORDER BY COALESCE(${endpointUpdatedAtExpression}, 0) DESC, ac.display_name ASC
         LIMIT ?`,
      )
      .all(limit) as AgentQueryRow[];
  } else {
    rows = queryAgentRowsByIds(queryAgentIdsForBoundedRoster(limit));
  }

  return mapAgentRows(
    rows,
    flightPhases,
    existingDirectConversationIdsForAgents(rows.map((row) => row.id)),
  );
}

export function queryAgentById(agentId: string): WebAgent | null {
  const flightPhases = queryAgentFlightPhases();
  const spine = spineDb();
  const row = (spine
    ? spine.prepare(
        `${SPINE_AGENT_ROW_SELECT}
         WHERE a.id = ?
           AND ${SPINE_ACTIVE_AGENT_PREDICATE}
         LIMIT 1`,
      ).get(agentId)
    : db()
        .prepare(
          `${AGENT_ROW_SELECT}
           WHERE a.id = ?
             AND ${activeAgentMetadataPredicate("a")}
           LIMIT 1`,
        )
        .get(agentId)
  ) as AgentQueryRow | null;

  return row
    ? mapAgentRows(
        [row],
        flightPhases,
        existingDirectConversationIdsForAgents([row.id]),
      )[0] ?? null
    : null;
}

function mapAgentRows(
  rows: AgentQueryRow[],
  flightPhases: Map<string, AgentFlightPhase>,
  conversationIdByAgentId: ReadonlyMap<string, string>,
): WebAgent[] {
  const rosterTags = rosterTagsForAgents(rows.map((row) => row.id));
  const taskLinks = querySessionTaskLinksForAgents(rows.map((row) => row.id));
  return rows.map((r) => {
    let capabilities: string[] = [];
    try { capabilities = r.capabilities_json ? JSON.parse(r.capabilities_json) : []; } catch {}

    let meta: Record<string, unknown> = {};
    try { meta = r.metadata_json ? JSON.parse(r.metadata_json) : {}; } catch {}

    let endpointMeta: Record<string, unknown> = {};
    try { endpointMeta = r.endpoint_metadata_json ? JSON.parse(r.endpoint_metadata_json) : {}; } catch {}

    const state = summarizeAgentState(r.state, flightPhases.get(r.id) ?? null);

    return {
      id: r.id,
      definitionId: r.definition_id,
      name: r.name,
      handle: r.handle,
      agentClass: r.agent_class,
      harness: r.harness,
      state,
      projectRoot: compact(r.project_root),
      cwd: compact(r.cwd),
      updatedAt: r.updated_at,
      createdAt: r.actor_created_at,
      transport: r.transport,
      selector: r.selector ?? metadataString(meta, "selector") ?? null,
      defaultSelector: r.default_selector ?? metadataString(meta, "defaultSelector") ?? null,
      nodeQualifier: r.node_qualifier ?? metadataString(meta, "nodeQualifier") ?? null,
      workspaceQualifier: r.workspace_qualifier ?? metadataString(meta, "workspaceQualifier") ?? null,
      wakePolicy: r.wake_policy,
      capabilities,
      project: (meta.project as string) ?? null,
      branch: (meta.branch as string) ?? null,
      role: (meta.role as string) ?? null,
      model: (meta.model as string) ?? metadataString(endpointMeta, "model"),
      reasoningEffort: metadataString(endpointMeta, "reasoningEffort")
        ?? metadataString(endpointMeta, "effort"),
      harnessSessionId: resolveHarnessSessionIdForAgent(r.transport, r.session_id, endpointMeta, state),
      terminalSurface: resolveTerminalSurface({
        transport: r.transport,
        endpointSessionId: r.session_id,
        metadata: endpointMeta,
      }),
      harnessLogPath: resolveHarnessLogPath(r.id, r.transport, r.session_id, endpointMeta),
      conversationId: conversationIdByAgentId.get(r.id) ?? null,
      authorityNodeId: r.authority_node_id,
      authorityNodeName: r.authority_node_name,
      homeNodeId: r.home_node_id,
      homeNodeName: r.home_node_name,
      ownerId: r.owner_id,
      ownerName: r.owner_name,
      ownerHandle: r.owner_handle,
      staleLocalRegistration: meta.staleLocalRegistration === true,
      retiredFromFleet: meta.retiredFromFleet === true,
      replacedByAgentId: metadataString(meta, "replacedByAgentId") ?? null,
      roster: rosterTags.get(r.id) ?? null,
      ...(taskLinks.get(r.id) ?? EMPTY_SESSION_TASK_LINK),
    };
  });
}

/**
 * The roster tags (OS-003) of the agents that hold a number, read from the
 * runtime's roster tables. An agent that was deleted or retired, and whose
 * number has not been freed yet, has no tag.
 */
function rosterTagsForAgents(agentIds: string[]): Map<string, AgentRosterTag> {
  const tags = new Map<string, AgentRosterTag>();
  if (agentIds.length === 0) return tags;
  let rows: Array<{ agent_id: string; number: number; code: string | null }>;
  try {
    rows = db().prepare(
      `SELECT ra.agent_id, ra.number, rp.code
       FROM roster_agents ra
       LEFT JOIN roster_projects rp ON rp.project_key = ra.project_key
       WHERE ra.gone_at IS NULL
         AND ra.agent_id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(agentIds)) as typeof rows;
  } catch (error) {
    // The web server can read a control-plane database that the runtime has
    // not migrated to the roster yet. Until it does, no agent has a code.
    if (error instanceof Error && error.message.includes("no such table")) return tags;
    throw error;
  }
  for (const row of rows) tags.set(row.agent_id, agentRosterTag({ number: row.number, projectCode: row.code }));
  return tags;
}

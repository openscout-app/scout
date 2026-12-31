/**
 * Fleet view — operator-scoped rollup of asks, attention items, and a
 * synthesized activity feed.
 *
 * Lifted from db-queries.ts as part of SCO-031 Phase C. The fleet
 * projection types (`FleetActivityRow`, `FleetAskRow`, `FleetAttentionRow`)
 * remain private to this module — they shape only the rows consumed
 * directly by the projection helpers below.
 *
 * The freshness predicate `isFreshActiveTimestamp` and its companion
 * `isStaleActiveFlight` were promoted to `internal/sql-helpers.ts` because
 * the runs domain (queryRuns) needs the same logic.
 */

import type { SQLQueryBindings } from "bun:sqlite";

import { resolveOperatorName } from "@openscout/runtime/config";

import { db, spineDb } from "./internal/db.ts";
import { jsonBoolean, normalizeTimestampMs, parseJson } from "./internal/parse.ts";
import { compact, resolveHarnessSessionId } from "./internal/paths.ts";
import {
  agentFlightPhaseFromFlightState,
  isStaleActiveFlight,
  sqlJoinClauses,
  sqlPlaceholders,
  sqlQuoteLiteral,
  sqlStringList,
  sqlTimestampMsExpression,
  sqlWhereClause,
  staleFlightActivityPredicate,
  summarizeAgentState,
} from "./internal/sql-helpers.ts";
import type {
  WebFleetActivity,
  WebFleetAsk,
  WebFleetAskStatus,
  WebFleetState,
} from "../shared/api/web.ts";

/* ── Row projection types (private to this domain) ── */

type FleetActivityRow = {
  id: string;
  /** The author's harness: stamped on the activity at write time, else the
   *  author's most recent endpoint. Session agents aren't in the roster, so
   *  the feed learns it here rather than by joining back to /api/agents. */
  actor_harness?: string | null;
  /** The model the author runs: stamped on the activity at write time, else
   *  the `model` in the author's most recent endpoint metadata. */
  actor_model?: string | null;
  kind: string;
  ts: number;
  actor_name: string | null;
  title: string | null;
  summary: string | null;
  conversation_id: string | null;
  workspace_root: string | null;
  actor_id: string | null;
  agent_id: string | null;
  agent_name: string | null;
  message_id: string | null;
  invocation_id: string | null;
  flight_id: string | null;
  record_id: string | null;
  session_id: string | null;
  conversation_kind: string | null;
};

type FleetAskRow = {
  invocation_id: string;
  requester_id: string;
  target_agent_id: string;
  agent_name: string | null;
  conversation_id: string | null;
  collaboration_record_id: string | null;
  task: string;
  created_at: number;
  flight_id: string | null;
  flight_state: string | null;
  flight_summary: string | null;
  flight_error: string | null;
  started_at: number | null;
  completed_at: number | null;
  flight_dismissed_at: number | string | null;
  failure_stage: string | null;
  failure_severity: string | null;
  recovered_after_failure_at: number | string | null;
  dispatch_outcome_status: string | null;
  dispatch_outcome_reason: string | null;
  requester_timed_out: number | string | null;
  timeout_scope: string | null;
  status_kind: string | null;
  status_title: string | null;
  status_summary: string | null;
  status_ts: number | string | null;
  harness: string | null;
  transport: string | null;
  endpoint_state: string | null;
  work_title: string | null;
  work_summary: string | null;
  record_kind: "work_item" | "question" | null;
  work_state: string | null;
  next_move_owner_id: string | null;
  work_updated_at: number | string | null;
};

type FleetAttentionRow = {
  record_kind: "work_item" | "question";
  record_id: string;
  permission_request_id: string | null;
  title: string;
  summary: string | null;
  conversation_id: string | null;
  state: string;
  acceptance_state: string;
  updated_at: number;
  agent_id: string | null;
  agent_name: string | null;
};

function projectFleetActivity(row: FleetActivityRow): WebFleetActivity {
  return {
    id: row.id,
    kind: normalizeFleetActivityKind(row),
    ts: row.ts,
    actorName: row.actor_name,
    title: row.title,
    summary: row.summary,
    conversationId: row.conversation_id,
    workspaceRoot: compact(row.workspace_root),
    actorId: row.actor_id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    flightId: row.flight_id,
    invocationId: row.invocation_id,
    messageId: row.message_id,
    recordId: row.record_id,
    sessionId: row.session_id,
    actorHarness: row.actor_harness ?? null,
    actorModel: row.actor_model ?? null,
  };
}

function normalizeFleetActivityKind(row: FleetActivityRow): string {
  if (
    row.kind === "ask_opened"
    && row.message_id
    && !row.invocation_id
    && !row.flight_id
    && row.conversation_kind !== "direct"
  ) {
    return "message_posted";
  }
  return row.kind;
}

export function queryFleetActivity(opts?: {
  limit?: number;
  lookbackMs?: number;
  agentId?: string | null;
  sessionId?: string | null;
  conversationId?: string | null;
}): WebFleetActivity[] {
  const spine = spineDb();
  if (spine && !opts?.sessionId) {
    const limit = opts?.limit ?? 80;
    const whereClauses: string[] = [];
    const spineParams: Array<string | number> = [];
    if (typeof opts?.lookbackMs === "number" && opts.lookbackMs > 0) {
      whereClauses.push("m.created_at >= ?");
      spineParams.push(Date.now() - opts.lookbackMs);
    }
    if (opts?.agentId) {
      whereClauses.push("m.actor_id = ?");
      spineParams.push(opts.agentId);
    }
    if (opts?.conversationId) {
      whereClauses.push("m.conversation_id = ?");
      spineParams.push(opts.conversationId);
    }
    const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const msgRows = spine.prepare(
      `SELECT
         'activity:message:' || m.id AS id,
         CASE WHEN m.msg_class = 'status' THEN 'status_message' ELSE 'message_posted' END AS kind,
         m.created_at AS ts,
         ac.display_name AS actor_name,
         substr(COALESCE(NULLIF(m.body, ''), json_extract(m.data_json, '$.body'), ''), 1, 120) AS title,
         substr(COALESCE(NULLIF(m.body, ''), json_extract(m.data_json, '$.body'), ''), 1, 240) AS summary,
         m.conversation_id,
         COALESCE(json_extract(ep.data_json, '$.projectRoot'), json_extract(ep.data_json, '$.cwd')) AS workspace_root,
         m.actor_id,
         CASE WHEN ac.kind = 'agent' THEN m.actor_id ELSE NULL END AS agent_id,
         CASE WHEN ac.kind = 'agent' THEN ac.display_name ELSE NULL END AS agent_name,
         m.id AS message_id,
         NULL AS invocation_id,
         NULL AS flight_id,
         NULL AS record_id,
         NULL AS session_id,
         json_extract(ep.data_json, '$.harness') AS actor_harness,
         json_extract(ep.data_json, '$.metadata.model') AS actor_model,
         c.kind AS conversation_kind
       FROM message m
       LEFT JOIN actor ac ON ac.id = m.actor_id
       LEFT JOIN conversation c ON c.id = m.conversation_id
       LEFT JOIN endpoint ep ON ep.id = (
         SELECT ep2.id FROM endpoint ep2
         WHERE ep2.actor_id = m.actor_id
         ORDER BY ep2.updated_at DESC, ep2.id DESC
         LIMIT 1
       )
       ${whereSql}
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ?`,
    ).all(...spineParams, limit) as Array<FleetActivityRow>;
    const rows: FleetActivityRow[] = [...msgRows];
    try {
      const activityTsExpression = sqlTimestampMsExpression("ai.ts");
      const auxClauses = ["ai.kind = 'collaboration_event'"];
      const auxParams: Array<string | number> = [];
      if (typeof opts?.lookbackMs === "number" && opts.lookbackMs > 0) {
        auxClauses.push(`${activityTsExpression} >= ?`);
        auxParams.push(Date.now() - opts.lookbackMs);
      }
      if (opts?.agentId) {
        auxClauses.push("(ai.agent_id = ? OR ai.actor_id = ?)");
        auxParams.push(opts.agentId, opts.agentId);
      }
      if (opts?.conversationId) {
        auxClauses.push("ai.conversation_id = ?");
        auxParams.push(opts.conversationId);
      }
      const auxRows = db().prepare(
        `SELECT
           ai.id,
           ai.kind,
           ${activityTsExpression} AS ts,
           ai.actor_id,
           ai.title,
           ai.summary,
           ai.conversation_id,
           ai.workspace_root,
           ai.agent_id,
           ai.message_id,
           ai.invocation_id,
           ai.flight_id,
           ai.record_id,
           ai.session_id
         FROM activity_items ai
         WHERE ${auxClauses.join(" AND ")}
         ORDER BY ${activityTsExpression} DESC
         LIMIT ?`,
      ).all(...auxParams, limit) as Array<{
        id: string;
        kind: string;
        ts: number;
        actor_id: string | null;
        title: string | null;
        summary: string | null;
        conversation_id: string | null;
        workspace_root: string | null;
        agent_id: string | null;
        message_id: string | null;
        invocation_id: string | null;
        flight_id: string | null;
        record_id: string | null;
        session_id: string | null;
      }>;
      if (auxRows.length > 0) {
        const actorIds = [...new Set(auxRows.flatMap((r) => [r.actor_id, r.agent_id]).filter((id): id is string => Boolean(id)))];
        const names = new Map<string, string>();
        if (actorIds.length > 0) {
          for (const a of spine.prepare(
            "SELECT id, display_name FROM actor WHERE id IN (SELECT value FROM json_each(?))",
          ).all(JSON.stringify(actorIds)) as Array<{ id: string; display_name: string | null }>) {
            if (a.display_name) names.set(a.id, a.display_name);
          }
        }
        for (const r of auxRows) {
          rows.push({
            id: r.id,
            kind: r.kind,
            ts: r.ts,
            actor_name: r.actor_id ? names.get(r.actor_id) ?? null : null,
            title: r.title,
            summary: r.summary,
            conversation_id: r.conversation_id,
            workspace_root: r.workspace_root,
            actor_id: r.actor_id,
            agent_id: r.agent_id,
            agent_name: r.agent_id ? names.get(r.agent_id) ?? null : null,
            message_id: r.message_id,
            invocation_id: r.invocation_id,
            flight_id: r.flight_id,
            record_id: r.record_id,
            session_id: r.session_id,
            actor_harness: null,
            actor_model: null,
            conversation_kind: null,
          });
        }
      }
    } catch {
      // Aux activity_items optional when Spine is authoritative.
    }
    rows.sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0));
    return rows.slice(0, limit).map(projectFleetActivity);
  }

  const filters: string[] = [];
  const params: Array<string | number> = [];
  const activityTsExpression = sqlTimestampMsExpression("ai.ts");
  const andClauses: string[] = [];
  const andParams: Array<string | number> = [];

  if (typeof opts?.lookbackMs === "number" && opts.lookbackMs > 0) {
    andClauses.push(`${activityTsExpression} >= ?`);
    andParams.push(Date.now() - opts.lookbackMs);
  }
  if (opts?.agentId) {
    filters.push(`(
      ai.agent_id = ?
      OR ai.actor_id = ?
      OR ai.record_id IN (
        SELECT cr.id
        FROM collaboration_records cr
        WHERE cr.owner_id = ?
          OR cr.next_move_owner_id = ?
      )
    )`);
    params.push(opts.agentId, opts.agentId, opts.agentId, opts.agentId);
  }
  if (opts?.sessionId) {
    filters.push("ai.session_id = ?");
    params.push(opts.sessionId);
  }
  if (opts?.conversationId) {
    filters.push("ai.conversation_id = ?");
    params.push(opts.conversationId);
  }

  const scopedFilters = sqlJoinClauses(filters, "OR");
  const sql = `SELECT
    ai.id,
    ai.kind,
    ${activityTsExpression} AS ts,
    ac.display_name AS actor_name,
    ai.title,
    ai.summary,
    ai.conversation_id,
    ai.workspace_root,
    ai.actor_id,
    ai.agent_id,
    agent_actor.display_name AS agent_name,
    ai.message_id,
    ai.invocation_id,
    ai.flight_id,
    ai.record_id,
    ai.session_id,
    -- Stamped on the activity when it was recorded (the agent's harness);
    -- older rows fall back to the author's latest endpoint.
    COALESCE(
      CASE WHEN ai.agent_id = ai.actor_id THEN json_extract(ai.payload_json, '$.agentHarness') END,
      (
        SELECT ep.harness
        FROM agent_endpoints ep
        WHERE ep.agent_id = ai.actor_id AND ep.harness IS NOT NULL
        ORDER BY ep.updated_at DESC
        LIMIT 1
      )
    ) AS actor_harness,
    -- The same for the model: stamped when recorded, else the author's
    -- latest endpoint that names one.
    COALESCE(
      CASE WHEN ai.agent_id = ai.actor_id THEN json_extract(ai.payload_json, '$.agentModel') END,
      (
        SELECT json_extract(ep.metadata_json, '$.model')
        FROM agent_endpoints ep
        WHERE ep.agent_id = ai.actor_id
          AND json_extract(ep.metadata_json, '$.model') IS NOT NULL
        ORDER BY ep.updated_at DESC
        LIMIT 1
      )
    ) AS actor_model,
    c.kind AS conversation_kind
  FROM activity_items ai
  LEFT JOIN actors ac ON ac.id = ai.actor_id
  LEFT JOIN actors agent_actor ON agent_actor.id = ai.agent_id
  LEFT JOIN conversations c ON c.id = ai.conversation_id
  ${sqlWhereClause([
    staleFlightActivityPredicate("ai"),
    "ai.kind NOT IN ('ask_replied', 'ask_failed', 'flight_updated', 'flight.completed', 'flight.updated')",
    ...andClauses,
    scopedFilters ? `(${scopedFilters})` : null,
  ])}
  ORDER BY ${activityTsExpression} DESC
  LIMIT ?`;

  const rows = db().prepare(sql).all(...andParams, ...params, opts?.limit ?? 80) as Array<FleetActivityRow>;
  const missingConvIds = [...new Set(
    rows
      .filter((row) => row.conversation_id && !row.conversation_kind)
      .map((row) => row.conversation_id),
  )];
  if (missingConvIds.length > 0) {
    const spine = spineDb();
    if (spine) {
      const kindById = new Map(
        (spine.prepare(
          `SELECT id, kind FROM conversation WHERE id IN (${sqlPlaceholders(missingConvIds.length)})`,
        ).all(...missingConvIds) as Array<{ id: string; kind: string }>).map((r) => [r.id, r.kind]),
      );
      for (const row of rows) {
        if (row.conversation_id && !row.conversation_kind) {
          row.conversation_kind = kindById.get(row.conversation_id) ?? null;
        }
      }
    }
  }
  return rows.map(projectFleetActivity);
}

const TERMINAL_FLIGHT_STATES = new Set(["completed", "failed", "cancelled"]);
const FLEET_RECENT_COMPLETED_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
export const ATTENTION_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

function fleetRequesterIds(): string[] {
  const operatorName = resolveOperatorName().trim() || "operator";
  return Array.from(new Set([operatorName, "operator"]));
}

function fleetStatusLabel(status: WebFleetAskStatus): string {
  switch (status) {
    case "queued":
      return "Queued";
    case "working":
      return "Working";
    case "needs_attention":
      return "Asking for input";
    case "failed":
      return "Failed";
    default:
      return "Completed";
  }
}

// One arm per requester walks idx_invocations_requester_recency in order and
// stops at the page size, so the page costs at most `limit` rows per
// requester. The former CTE matched every invocation of every requester and
// sorted them all before taking the page.
//
// Keep recovery expressions aligned with idx_invocations_completed_recovery:
// a state-only index scans all completed history once per recent ask.
/** Activity kinds that report an ask's status. */
const FLEET_STATUS_ACTIVITY_KINDS = sqlStringList(["ask_replied", "ask_failed", "ask_working", "status_message"]);

function recentAskPage(requesters: string[]) {
  const limitParam = `?${requesters.length + 1}`;
  const requesterArms = requesters.map((_, index) => `SELECT id, activity_at FROM (
         SELECT id, COALESCE(completed_at, started_at, created_at) AS activity_at
         FROM invocations
         WHERE requester_id = ?${index + 1}
           AND NOT (COALESCE(state, '') = 'failed'
             AND (COALESCE(error, '') LIKE 'Stale running flight reconciled:%'
               OR COALESCE(error, '') LIKE 'Didn''t finish:%'))
         ORDER BY COALESCE(completed_at, started_at, created_at) DESC
         LIMIT ${limitParam}
       )`).join("\n       UNION ALL\n       ");
  return `WITH recent_invocations AS MATERIALIZED (
       SELECT id, activity_at FROM (
       ${requesterArms}
       )
       ORDER BY activity_at DESC
       LIMIT ${limitParam}
     )`;
}

// Queued and flightless entries still occupy slots in the phone's active
// window, but their status cannot depend on a reply. Keep the guard inside
// each correlated seek so SQLite skips even the first activity index step.
function askStatusAndEndpoint(live = false) {
  const guard = live ? "inv.flight_id IS NOT NULL AND inv.flight_id != '' AND inv.state IN ('waking','running','waiting') AND" : "";
  return `
     -- The newest status for the ask: an item filed under the invocation, or a
     -- reply to its message. One arm each, so the first seeks
     -- idx_activity_items_invocation_ts and the second the agent's
     -- idx_activity_items_agent_ts; an OR of the two scans the agent's items.
     LEFT JOIN activity_items latest_ai ON latest_ai.id = (
       SELECT id FROM (
         SELECT id, ts FROM (
           SELECT ai.id, ai.ts
           FROM activity_items ai
           WHERE ${guard} ai.invocation_id = inv.id
             AND ai.ts >= inv.created_at
             AND ai.agent_id = inv.target_agent_id
             AND ai.kind IN ${FLEET_STATUS_ACTIVITY_KINDS}
           ORDER BY ai.ts DESC
           LIMIT 1
         )
         UNION ALL
         SELECT id, ts FROM (
           SELECT ai.id, ai.ts
           FROM activity_items ai
           WHERE ${guard} inv.message_id IS NOT NULL
             AND ai.agent_id = inv.target_agent_id
             AND ai.ts >= inv.created_at
             AND ai.kind IN ${FLEET_STATUS_ACTIVITY_KINDS}
             AND json_extract(ai.payload_json, '$.replyToMessageId') = inv.message_id
           ORDER BY ai.ts DESC
           LIMIT 1
         )
       )
       ORDER BY ts DESC
       LIMIT 1
     )
     LEFT JOIN agent_endpoints ep ON ep.id = (
       SELECT ep2.id
       FROM agent_endpoints ep2
       WHERE ${guard} ep2.agent_id = inv.target_agent_id
       ORDER BY ep2.updated_at DESC
       LIMIT 1
     )`;
}

export function queryFleetAskRows(requesterIds: string[], limit: number): FleetAskRow[] {
  const requesters = [...new Set(requesterIds)];
  if (requesters.length === 0) return [];
  const spine = spineDb();
  if (spine) {
    const rows = spine.prepare(
      `WITH latest_flight AS (
         SELECT f.*
         FROM flight f
         WHERE f.id = (
           SELECT f2.id FROM flight f2
           WHERE f2.invocation_id = f.invocation_id
           ORDER BY f2.generation DESC, f2.id DESC
           LIMIT 1
         )
       )
       SELECT
         inv.id AS invocation_id,
         inv.requester_id,
         inv.target_actor_id AS target_agent_id,
         ac.display_name AS agent_name,
         inv.conversation_id,
         json_extract(inv.data_json, '$.collaborationRecordId') AS collaboration_record_id,
         COALESCE(json_extract(inv.data_json, '$.task'), '') AS task,
         inv.created_at,
         f.id AS flight_id,
         f.state AS flight_state,
         json_extract(f.data_json, '$.summary') AS flight_summary,
         json_extract(f.data_json, '$.error') AS flight_error,
         f.started_at,
         f.completed_at,
         json_extract(f.data_json, '$.metadata.operatorAttentionDismissedAt') AS flight_dismissed_at,
         json_extract(f.data_json, '$.metadata.failureStage') AS failure_stage,
         json_extract(f.data_json, '$.metadata.failureSeverity') AS failure_severity,
         json_extract(f.data_json, '$.metadata.dispatchOutcome.status') AS dispatch_outcome_status,
         json_extract(f.data_json, '$.metadata.dispatchOutcome.reason') AS dispatch_outcome_reason,
         json_extract(f.data_json, '$.metadata.requesterTimedOut') AS requester_timed_out,
         json_extract(f.data_json, '$.metadata.timeoutScope') AS timeout_scope,
         NULL AS recovered_after_failure_at,
         NULL AS status_kind,
         NULL AS status_title,
         NULL AS status_summary,
         NULL AS status_ts,
         json_extract(ep.data_json, '$.harness') AS harness,
         ep.transport,
         ep.state AS endpoint_state,
         NULL AS work_title,
         NULL AS work_summary,
         NULL AS record_kind,
         NULL AS work_state,
         NULL AS next_move_owner_id,
         NULL AS work_updated_at
       FROM invocation inv
       LEFT JOIN latest_flight f ON f.invocation_id = inv.id
       LEFT JOIN actor ac ON ac.id = inv.target_actor_id
       LEFT JOIN endpoint ep ON ep.id = (
         SELECT ep2.id FROM endpoint ep2
         WHERE ep2.actor_id = inv.target_actor_id
         ORDER BY ep2.updated_at DESC, ep2.id DESC
         LIMIT 1
       )
       WHERE inv.requester_id IN (${sqlPlaceholders(requesters.length)})
         AND NOT (COALESCE(f.state, '') = 'failed'
           AND (COALESCE(json_extract(f.data_json, '$.error'), '') LIKE 'Stale running flight reconciled:%'
             OR COALESCE(json_extract(f.data_json, '$.error'), '') LIKE 'Didn''t finish:%'))
       ORDER BY COALESCE(f.completed_at, f.started_at, inv.created_at) DESC
       LIMIT ?`,
    ).all(...requesters, limit) as Array<FleetAskRow>;
    const collabIds = [...new Set(rows.map((r) => r.collaboration_record_id).filter((id): id is string => Boolean(id)))];
    if (collabIds.length > 0) {
      try {
        const crById = new Map(
          (db().prepare(
            `SELECT id, title, summary, kind, state, next_move_owner_id, updated_at
             FROM collaboration_records
             WHERE id IN (${sqlPlaceholders(collabIds.length)})`,
          ).all(...collabIds) as Array<{
            id: string;
            title: string | null;
            summary: string | null;
            kind: "question" | "work_item" | null;
            state: string | null;
            next_move_owner_id: string | null;
            updated_at: number | null;
          }>).map((r) => [r.id, r]),
        );
        for (const row of rows) {
          const cr = row.collaboration_record_id ? crById.get(row.collaboration_record_id) : undefined;
          if (cr) {
            row.work_title = cr.title;
            row.work_summary = cr.summary;
            row.record_kind = cr.kind;
            row.work_state = cr.state;
            row.next_move_owner_id = cr.next_move_owner_id;
            row.work_updated_at = cr.updated_at;
          }
        }
      } catch {
        // optional collaboration enrichment
      }
    }
    return rows;
  }

  return db().prepare(
    `${recentAskPage(requesters)}
     SELECT
       inv.id AS invocation_id,
       inv.requester_id,
       inv.target_agent_id,
       ac.display_name AS agent_name,
       inv.conversation_id,
       inv.collaboration_record_id,
       inv.task,
       inv.created_at,
       inv.flight_id AS flight_id,
       inv.state AS flight_state,
       inv.summary AS flight_summary,
       inv.error AS flight_error,
       inv.started_at,
       inv.completed_at,
       json_extract(inv.flight_metadata_json, '$.operatorAttentionDismissedAt') AS flight_dismissed_at,
       json_extract(inv.flight_metadata_json, '$.failureStage') AS failure_stage,
       json_extract(inv.flight_metadata_json, '$.failureSeverity') AS failure_severity,
       json_extract(inv.flight_metadata_json, '$.dispatchOutcome.status') AS dispatch_outcome_status,
       json_extract(inv.flight_metadata_json, '$.dispatchOutcome.reason') AS dispatch_outcome_reason,
       json_extract(inv.flight_metadata_json, '$.requesterTimedOut') AS requester_timed_out,
       json_extract(inv.flight_metadata_json, '$.timeoutScope') AS timeout_scope,
       (
         SELECT MAX(COALESCE(recovery_inv.completed_at, recovery_inv.started_at, 0))
         FROM invocations recovery_inv
         WHERE recovery_inv.target_agent_id = inv.target_agent_id
           AND COALESCE(recovery_inv.conversation_id, '') = COALESCE(inv.conversation_id, '')
           AND recovery_inv.state = 'completed'
           AND COALESCE(recovery_inv.completed_at, recovery_inv.started_at, 0) > COALESCE(inv.completed_at, inv.started_at, inv.created_at)
       ) AS recovered_after_failure_at,
       latest_ai.kind AS status_kind,
       latest_ai.title AS status_title,
       latest_ai.summary AS status_summary,
       latest_ai.ts AS status_ts,
       ep.harness,
       ep.transport,
       ep.state AS endpoint_state,
       cr.title AS work_title,
       cr.summary AS work_summary,
       cr.kind AS record_kind,
       cr.state AS work_state,
       cr.next_move_owner_id,
       cr.updated_at AS work_updated_at
     FROM recent_invocations recent
     JOIN invocations inv ON inv.id = recent.id
     LEFT JOIN actors ac ON ac.id = inv.target_agent_id
     ${askStatusAndEndpoint()}
     LEFT JOIN collaboration_records cr ON cr.id = inv.collaboration_record_id
     ORDER BY COALESCE(inv.completed_at, inv.started_at, inv.created_at) DESC`,
  ).all(...requesters, limit) as Array<FleetAskRow>;
}

function isRecoverableDeliveryFailure(row: FleetAskRow): boolean {
  const text = [
    row.flight_error,
    row.flight_summary,
    row.status_summary,
    row.status_title,
  ].filter(Boolean).join(" ").toLowerCase();
  return text.includes("no conversation found with session id");
}

function deliveryBlockedSummary(reason: string | null): string {
  if (reason === "no_runnable_endpoint") {
    return "No runnable endpoint was available.";
  }
  return "The agent could not receive this request.";
}

type FlightStatusRow = Pick<FleetAskRow, "flight_id" | "flight_state" | "started_at" | "created_at" |
  "dispatch_outcome_status" | "requester_timed_out" | "timeout_scope" | "status_kind">;

function flightStatus(row: FlightStatusRow) {
  const hasFlight = typeof row.flight_id === "string" && row.flight_id.length > 0;
  const failed = row.flight_state === "failed" || row.status_kind === "ask_failed";
  const queuedFlight = row.flight_state === "queued";
  const queuedUntilOnline = queuedFlight && row.dispatch_outcome_status === "queued_until_online";
  const staleActiveFlight = hasFlight
    && row.flight_state !== null
    && !TERMINAL_FLIGHT_STATES.has(row.flight_state)
    && isStaleActiveFlight(row.started_at, row.created_at);
  // The requester stopped waiting for a synchronous result. The agent may
  // still be running, but the operator's ask is no longer live, so it must not
  // present as an active "working" ask — that is what left a finished turn
  // reading "working" for as long as the flight record survived.
  const requesterStoppedWaiting = hasFlight
    && row.flight_state !== null
    && !TERMINAL_FLIGHT_STATES.has(row.flight_state)
    && (jsonBoolean(row.requester_timed_out) || row.timeout_scope === "requester_wait");
  const isActiveFlight = hasFlight
    && row.flight_state !== null
    && !TERMINAL_FLIGHT_STATES.has(row.flight_state)
    && !failed
    && !staleActiveFlight
    && !requesterStoppedWaiting;
  let status: WebFleetAskStatus;
  if (!hasFlight) {
    status = "queued";
  } else if (queuedFlight && !staleActiveFlight) {
    status = queuedUntilOnline ? "failed" : "queued";
  } else if (isActiveFlight) {
    status = "working";
  } else if (failed || staleActiveFlight) {
    // A failed dispatch produced nothing to review; it must never present as
    // "Asking for input" just because its work record was born pending.
    status = "failed";
  } else {
    status = "completed";
  }

  return { status, failed, requesterStoppedWaiting, queuedUntilOnline };
}

function projectFleetAsk(row: FleetAskRow): WebFleetAsk {
  const { status, failed, requesterStoppedWaiting, queuedUntilOnline } = flightStatus(row);
  const replied = row.status_kind === "ask_replied";
  const noteworthyFailure = failed && row.failure_severity === "noteworthy";
  const stoppedFailure = noteworthyFailure && row.failure_stage === "codex_app_server_proactive_shutdown";
  // Every row here is an ask the OPERATOR sent. The operator is the asker, so
  // the agent's reply (and the broker's automatic `review` handback that
  // follows it) ends the ask — it never turns it into the agent asking the
  // operator. Asks addressed to the operator exist only when declared
  // (operator needs, approvals, session questions); see operator-attention.

  const updatedAt = normalizeTimestampMs(
    row.status_ts ?? row.completed_at ?? row.started_at ?? row.work_updated_at ?? row.created_at,
  ) ?? Date.now();
  const dismissedAt = normalizeTimestampMs(row.flight_dismissed_at);
  const recoveredAfterFailureAt = normalizeTimestampMs(row.recovered_after_failure_at);
  const failedDismissed = Boolean(dismissedAt !== null && dismissedAt >= updatedAt);
  const recoveredDeliveryFailure = Boolean(
    failed
    && recoveredAfterFailureAt !== null
    && recoveredAfterFailureAt > updatedAt
    && isRecoverableDeliveryFailure(row),
  );

  return {
    invocationId: row.invocation_id,
    flightId: row.flight_id,
    agentId: row.target_agent_id,
    agentName: row.agent_name,
    conversationId: row.conversation_id,
    collaborationRecordId: row.collaboration_record_id,
    task: row.task,
    status,
    statusLabel: requesterStoppedWaiting && status === "completed"
      ? "Stopped waiting"
      : status === "working" && replied
      ? "Acknowledged"
      : status === "failed" && queuedUntilOnline
        ? "Not delivered"
      : status === "failed" && noteworthyFailure
        ? stoppedFailure
          ? "Stopped"
          : "Interrupted"
        : fleetStatusLabel(status),
    acknowledgedAt: status === "working" && replied
      ? normalizeTimestampMs(row.status_ts)
      : null,
    attention: status === "failed" && queuedUntilOnline
      ? "badge"
      : status === "failed" && !failedDismissed && !recoveredDeliveryFailure
        ? noteworthyFailure
          ? "badge"
          : "interrupt"
        : "silent",
    agentState: summarizeAgentState(row.endpoint_state, agentFlightPhaseFromFlightState(row.flight_state)),
    harness: row.harness,
    transport: row.transport,
    summary: queuedUntilOnline
      ? deliveryBlockedSummary(row.dispatch_outcome_reason)
      : row.status_summary ?? row.status_title ?? row.flight_summary ?? row.work_summary ?? row.work_title ?? null,
    startedAt: normalizeTimestampMs(row.started_at ?? row.created_at),
    completedAt: normalizeTimestampMs(row.completed_at),
    updatedAt,
  };
}

/**
 * The kinds and states that can ask the operator for something. Each pair is
 * its own arm: an `OR` across kinds makes SQLite scan collaboration_records,
 * while one kind with its states seeks
 * idx_collaboration_records_next_move_owner_kind_state_updated_at
 * (next_move_owner_id, kind, state, updated_at) from the staleness bound.
 */
const LIVE_ATTENTION_ARMS = [
  { kind: "work_item", states: ["open", "working", "waiting", "review"] },
  { kind: "question", states: ["open", "answered"] },
] as const;

export function queryFleetAttentionRows(requesterIds: string[], limit: number): FleetAttentionRow[] {
  const requesterClause = sqlPlaceholders(requesterIds.length);
  const staleBefore = Date.now() - ATTENTION_STALE_AFTER_MS;
  const ownedAgentRecord = `(json_extract(cr.detail_json, '$.metadata.permissionRequest') IS NOT NULL OR json_extract(cr.detail_json, '$.metadata.operatorNeedMessageId') IS NOT NULL)`;
  const arm = (kind: string, states: readonly string[]) => `SELECT
         cr.kind AS record_kind,
         cr.id AS record_id,
         CASE WHEN cr.kind = 'question' AND json_type(cr.detail_json, '$.metadata.permissionRequest') = 'object'
           THEN cr.id END AS permission_request_id,
         cr.title,
         cr.summary,
         cr.conversation_id,
         cr.state,
         cr.acceptance_state,
         cr.updated_at,
         CASE WHEN ${ownedAgentRecord} THEN cr.created_by_id ELSE cr.owner_id END AS agent_id,
         CASE WHEN ${ownedAgentRecord} THEN cr.id ELSE cr.title END AS duplicate_key,
         cr.owner_id
       FROM collaboration_records cr
       WHERE cr.next_move_owner_id IN (${requesterClause})
         AND cr.kind = ${sqlQuoteLiteral(kind)}
         AND cr.state IN ${sqlStringList(states)}
         AND cr.updated_at >= ?
         -- Match the mobile permission inbox while the supervisor is answering.
         AND json_type(cr.detail_json, '$.metadata.permissionRequest.autoApplyAt') IS NULL
         AND NOT (
           json_type(cr.detail_json, '$.metadata.permissionRequest') IS NOT NULL
           AND json_type(cr.detail_json, '$.metadata.permissionRequest.native') IS NULL
           AND json_extract(cr.detail_json, '$.metadata.permissionVerdict.act') IS 'continue'
         )
         -- A record the operator requested (a work item they dispatched, a
         -- question they asked) coming back to them is the operator's own
         -- ask ending, not an agent asking. Only agent-declared records count.
         AND COALESCE(
           json_extract(cr.detail_json, '$.requestedById'),
           json_extract(cr.detail_json, '$.askedById'),
           cr.created_by_id
         ) NOT IN (${requesterClause})
         AND NOT EXISTS (
           SELECT 1
           FROM collaboration_events dismissed
           WHERE dismissed.record_id = cr.id
             AND dismissed.kind = 'dismissed'
             AND dismissed.actor_id IN (${requesterClause})
             AND dismissed.created_at >= cr.updated_at
         )`;
  const params: SQLQueryBindings[] = [];
  for (const _arm of LIVE_ATTENTION_ARMS) params.push(...requesterIds, staleBefore, ...requesterIds, ...requesterIds);
  const rows = db().prepare(
    // Retirement and dismissal are projection filters. Rank duplicates only
    // after both so an ineligible historical row cannot hide a live handback.
    `WITH attention_candidates AS (
       ${LIVE_ATTENTION_ARMS.map(({ kind, states }) => arm(kind, states)).join("\n       UNION ALL\n       ")}
     ),
     live_attention AS (
       SELECT
         record_kind,
         record_id,
         permission_request_id,
         title,
         summary,
         conversation_id,
         state,
         acceptance_state,
         updated_at,
         agent_id,
         ROW_NUMBER() OVER (
           PARTITION BY duplicate_key, owner_id
           ORDER BY updated_at DESC, record_id DESC
         ) AS duplicate_rank
       FROM attention_candidates
     )
     SELECT
       live.record_kind,
       live.record_id,
       live.permission_request_id,
       live.title,
       live.summary,
       live.conversation_id,
       live.state,
       live.acceptance_state,
       live.updated_at,
       live.agent_id,
       owner.display_name AS agent_name
     FROM live_attention live
     LEFT JOIN actors owner ON owner.id = live.agent_id
     WHERE live.duplicate_rank = 1
     ORDER BY live.updated_at DESC
     LIMIT ?`,
  ).all(...params, limit) as Array<FleetAttentionRow>;
  const missingAgentIds = [...new Set(
    rows.filter((r) => r.agent_id && !r.agent_name).map((r) => r.agent_id),
  )];
  if (missingAgentIds.length > 0) {
    const spine = spineDb();
    if (spine) {
      const nameById = new Map(
        (spine.prepare(
          `SELECT id, display_name FROM actor WHERE id IN (${sqlPlaceholders(missingAgentIds.length)})`,
        ).all(...missingAgentIds) as Array<{ id: string; display_name: string }>).map((r) => [r.id, r.display_name]),
      );
      for (const row of rows) {
        if (row.agent_id && !row.agent_name) {
          row.agent_name = nameById.get(row.agent_id) ?? null;
        }
      }
    }
  }
  return rows;
}

/**
 * Collaboration records whose next move belongs to the operator, shaped for
 * the /api/agents needs-attention index.
 */
export function queryOperatorAttentionRows(limit = 48): Array<{
  agentId: string | null;
  permissionRequestId?: string;
  title: string;
  summary: string | null;
  updatedAt: number;
}> {
  return queryFleetAttentionRows(fleetRequesterIds(), limit).map((row) => ({
    agentId: row.agent_id,
    ...(row.permission_request_id ? { permissionRequestId: row.permission_request_id } : {}),
    title: row.title,
    summary: row.summary,
    updatedAt: normalizeTimestampMs(row.updated_at) ?? Date.now(),
  }));
}

// The push watcher can outlive the socket. Cache only an empty candidate
// page: nonempty pages can age out without a commit. data_version is local
// to a connection and changes on other connections' commits (ours is read-only).
const emptyLivePage = new WeakMap<ReturnType<typeof db>, { version: number; requester: string }>();

type LiveFleetRow = FlightStatusRow
  & Pick<FleetAskRow, "invocation_id" | "target_agent_id" | "conversation_id" | "task" | "status_ts" | "harness">
  & {
    workspace_root: string | null;
    endpoint_transport: string | null;
    endpoint_session_id: string | null;
    endpoint_metadata_json: string | null;
  };

export type LiveFleetRun = Pick<
  WebFleetAsk,
  "invocationId" | "flightId" | "agentId" | "conversationId" | "task" | "harness" | "startedAt" | "updatedAt"
> & {
  /** "queued" is a flight that was accepted but hasn't started. */
  status: "queued" | "working";
  workspaceRoot: string | null;
  /** The harness's own id for the session the run is in, when it is known. */
  sessionId: string | null;
};

function projectLiveFleetRuns(rows: LiveFleetRow[]): LiveFleetRun[] {
  const runs: LiveFleetRun[] = [];
  let active = 0;
  for (const row of rows) {
    const { status } = flightStatus(row);
    if (status !== "queued" && status !== "working") continue;
    if (++active > 100) break;
    // An invocation without a flight reads as queued for good: not live work.
    if (!row.flight_id) continue;
    runs.push({
      status, invocationId: row.invocation_id, flightId: row.flight_id, agentId: row.target_agent_id,
      conversationId: row.conversation_id,
      sessionId: resolveHarnessSessionId(
        row.endpoint_transport,
        row.endpoint_session_id,
        parseJson<Record<string, unknown>>(row.endpoint_metadata_json, {}),
      ),
      task: row.task, harness: row.harness, workspaceRoot: row.workspace_root,
      startedAt: normalizeTimestampMs(row.started_at ?? row.created_at),
      updatedAt: normalizeTimestampMs(row.status_ts ?? row.started_at ?? row.created_at) ?? Date.now(),
    });
  }
  return runs;
}

/** Same candidate window, ordering and flight semantics as the phone, without
 * fetching the completed list, attention cards or message activity feed. */
export function liveFleetRuns(): LiveFleetRun[] {
  const ids = fleetRequesterIds();
  const spine = spineDb();
  if (spine) {
    const version = spine.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? NaN;
    const empty = emptyLivePage.get(spine);
    if (empty?.version === version && empty.requester === ids[0]) return [];
    const rows = spine.prepare(
      `SELECT
         inv.id AS invocation_id,
         f.target_actor_id AS target_agent_id,
         inv.conversation_id,
         COALESCE(json_extract(inv.data_json, '$.task'), '') AS task,
         inv.created_at,
         f.id AS flight_id,
         f.state AS flight_state,
         f.started_at,
         json_extract(f.data_json, '$.metadata.dispatchOutcome.status') AS dispatch_outcome_status,
         json_extract(f.data_json, '$.metadata.requesterTimedOut') AS requester_timed_out,
         json_extract(f.data_json, '$.metadata.timeoutScope') AS timeout_scope,
         NULL AS status_kind,
         f.updated_at AS status_ts,
         json_extract(ep.data_json, '$.harness') AS harness,
         COALESCE(json_extract(ep.data_json, '$.projectRoot'), json_extract(ep.data_json, '$.cwd')) AS workspace_root,
         json_extract(ep.data_json, '$.transport') AS endpoint_transport,
         json_extract(ep.data_json, '$.sessionId') AS endpoint_session_id,
         json_extract(ep.data_json, '$.metadata') AS endpoint_metadata_json
       FROM flight f
       JOIN invocation inv ON inv.id = f.invocation_id
       LEFT JOIN endpoint ep ON ep.id = (
         SELECT ep2.id FROM endpoint ep2
         WHERE ep2.actor_id = f.target_actor_id
         ORDER BY ep2.updated_at DESC, ep2.id DESC
         LIMIT 1
       )
       WHERE f.state IN ('queued','waking','running','waiting')
         AND inv.requester_id IN (${sqlPlaceholders(ids.length)})
       ORDER BY COALESCE(f.started_at, inv.created_at) DESC
       LIMIT 300`,
    ).all(...ids) as LiveFleetRow[];
    if (!rows.length) emptyLivePage.set(spine, { version, requester: ids[0] });
    return projectLiveFleetRuns(rows);
  }

  const connection = db();
  const version = connection.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? NaN;
  const empty = emptyLivePage.get(connection);
  if (empty?.version === version && empty.requester === ids[0]) return [];
  const rows = connection.prepare(`${recentAskPage(ids)}
     SELECT inv.id AS invocation_id, inv.target_agent_id, inv.conversation_id, inv.task, inv.created_at,
       inv.flight_id, inv.state AS flight_state, inv.started_at,
       json_extract(inv.flight_metadata_json, '$.dispatchOutcome.status') AS dispatch_outcome_status,
       json_extract(inv.flight_metadata_json, '$.requesterTimedOut') AS requester_timed_out,
       json_extract(inv.flight_metadata_json, '$.timeoutScope') AS timeout_scope,
       latest_ai.kind AS status_kind, latest_ai.ts AS status_ts,
       ep.harness, COALESCE(ep.project_root, ep.cwd) AS workspace_root,
       ep.transport AS endpoint_transport, ep.session_id AS endpoint_session_id,
       ep.metadata_json AS endpoint_metadata_json
     FROM recent_invocations recent
     JOIN invocations inv ON inv.id = recent.id
     ${askStatusAndEndpoint(true)}
     WHERE inv.state IN ('queued','waking','running','waiting') OR inv.state IS NULL
     ORDER BY recent.activity_at DESC LIMIT 300`).all(...ids, 300) as LiveFleetRow[];
  if (!rows.length) emptyLivePage.set(connection, { version, requester: ids[0] });
  return projectLiveFleetRuns(rows);
}

export function queryFleet(opts?: {
  limit?: number;
  activityLimit?: number;
  activityLookbackMs?: number;
}): WebFleetState {
  const limit = opts?.limit ?? 12;
  const activityLimit = opts?.activityLimit ?? 80;
  const requesterIds = fleetRequesterIds();
  const asks = queryFleetAskRows(requesterIds, Math.max(limit * 3, 24)).map(projectFleetAsk);
  const activeAsks = asks
    .filter((ask) =>
      ask.status === "queued" || ask.status === "working" || ask.status === "needs_attention")
    .slice(0, limit);
  const recentCompleted = asks
    .filter((ask) => ask.status === "completed" || (ask.status === "failed" && ask.attention !== "silent"))
    .filter((ask) => Date.now() - ask.updatedAt <= FLEET_RECENT_COMPLETED_MAX_AGE_MS)
    .slice(0, limit);
  const needsAttention = queryFleetAttentionRows(requesterIds, limit).map((row) => ({
    kind: row.record_kind,
    recordId: row.record_id,
    title: row.title,
    summary: row.summary,
    agentId: row.agent_id,
    agentName: row.agent_name,
    conversationId: row.conversation_id,
    state: row.state,
    acceptanceState: row.acceptance_state,
    updatedAt: normalizeTimestampMs(row.updated_at) ?? Date.now(),
  }));
  const activity = activityLimit === 0 ? [] : queryFleetActivity({
    limit: activityLimit,
    lookbackMs: opts?.activityLookbackMs,
  });

  return {
    generatedAt: Date.now(),
    totals: {
      active: activeAsks.length,
      recentCompleted: recentCompleted.length,
      needsAttention: needsAttention.length,
      activity: activity.length,
    },
    activeAsks,
    recentCompleted,
    needsAttention,
    activity,
  };
}

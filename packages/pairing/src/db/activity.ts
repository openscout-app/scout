/**
 * Activity-feed and heartrate (smoothed activity counts) queries.
 *
 * Lifted from db-queries.ts as part of SCO-031 Phase C.
 */

import { db, spineDb } from "./internal/db.ts";
import { compact } from "./internal/paths.ts";
import {
  EPOCH_MS_ARMS,
  isDuplicateActivityFeedItem,
  sqlEpochArmCompare,
  sqlEpochArmMs,
  sqlEpochArmSince,
  sqlTimestampMsExpression,
  staleFlightActivityPredicate,
} from "./internal/sql-helpers.ts";
import type { HeartrateBucket } from "../shared/api/common.ts";
import type { WebActivityItem } from "../shared/api/web.ts";

export function queryActivity(limit = 60): WebActivityItem[] {
  const spine = spineDb();
  if (spine) {
    const actorNames = new Map<string, string>();
    const actorRows = spine.prepare(`SELECT id, display_name FROM actor`).all() as Array<{
      id: string;
      display_name: string | null;
    }>;
    for (const row of actorRows) {
      if (row.display_name) actorNames.set(row.id, row.display_name);
    }

    const msgRows = spine.prepare(
      `SELECT
         m.id,
         m.created_at AS ts,
         m.actor_id,
         m.conversation_id,
         c.kind AS conversation_kind,
         COALESCE(NULLIF(m.body, ''), json_extract(m.data_json, '$.body'), '') AS body,
         json_extract(m.data_json, '$.metadata.invocationId') AS invocation_id,
         json_extract(m.data_json, '$.metadata.flightId') AS flight_id,
         json_extract(m.data_json, '$.metadata.collaborationRecordId') AS record_id
       FROM message m
       LEFT JOIN conversation c ON c.id = m.conversation_id
       WHERE COALESCE(m.msg_class, 'agent') != 'system'
       ORDER BY m.created_at DESC
       LIMIT ?`,
    ).all(limit) as Array<{
      id: string;
      ts: number;
      actor_id: string | null;
      conversation_id: string | null;
      conversation_kind: string | null;
      body: string | null;
      invocation_id: string | null;
      flight_id: string | null;
      record_id: string | null;
    }>;

    const merged: WebActivityItem[] = msgRows.map((r) => {
      const snippet = (r.body ?? "").trim().replace(/\s+/g, " ").slice(0, 140) || null;
      const actorName = r.actor_id ? actorNames.get(r.actor_id) ?? null : null;
      return {
        id: `msg:${r.id}`,
        kind: normalizeActivityKind("message_posted", {
          conversationKind: r.conversation_kind,
          messageId: r.id,
          invocationId: r.invocation_id,
          flightId: r.flight_id,
        }),
        ts: Number(r.ts ?? 0),
        actorName,
        title: snippet,
        summary: snippet,
        conversationId: r.conversation_id,
        workspaceRoot: null,
        agentId: r.actor_id,
        agentName: actorName,
        flightId: r.flight_id,
        invocationId: r.invocation_id,
        sessionId: null,
        messageId: r.id,
        recordId: r.record_id,
      };
    });

    try {
      const activityTsExpression = sqlTimestampMsExpression("ai.ts");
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
           ai.flight_id,
           ai.invocation_id,
           ai.session_id,
           ai.message_id,
           ai.record_id
         FROM activity_items ai
         WHERE ai.kind = 'collaboration_event'
         ORDER BY ${activityTsExpression} DESC
         LIMIT ?`,
      ).all(limit) as Array<{
        id: string;
        kind: string;
        ts: number;
        actor_id: string | null;
        title: string | null;
        summary: string | null;
        conversation_id: string | null;
        workspace_root: string | null;
        agent_id: string | null;
        flight_id: string | null;
        invocation_id: string | null;
        session_id: string | null;
        message_id: string | null;
        record_id: string | null;
      }>;
      for (const r of auxRows) {
        merged.push({
          id: r.id,
          kind: r.kind,
          ts: Number(r.ts ?? 0),
          actorName: r.actor_id ? actorNames.get(r.actor_id) ?? null : null,
          title: r.title,
          summary: r.summary,
          conversationId: r.conversation_id,
          workspaceRoot: compact(r.workspace_root),
          agentId: r.agent_id,
          agentName: r.agent_id ? actorNames.get(r.agent_id) ?? null : null,
          flightId: r.flight_id,
          invocationId: r.invocation_id,
          sessionId: r.session_id,
          messageId: r.message_id,
          recordId: r.record_id,
        });
      }
    } catch {
      // Aux activity_items optional when Spine is authoritative.
    }

    merged.sort((a, b) => b.ts - a.ts);
    const bounded = merged.slice(0, limit);
    return bounded.filter((item, index) => !isDuplicateActivityFeedItem(bounded[index - 1] ?? null, item));
  }

  const activityTsExpression = sqlTimestampMsExpression("ai.ts");
  const rows = db()
    .prepare(
      `SELECT
         ai.id,
         ai.kind,
         ${activityTsExpression} AS ts,
         ac.display_name AS actor_name,
         ai.title,
         ai.summary,
         ai.conversation_id,
         ai.workspace_root,
         ai.agent_id,
         agent_actor.display_name AS agent_name,
         ai.flight_id,
         ai.invocation_id,
         ai.session_id,
         ai.message_id,
         ai.record_id,
         c.kind AS conversation_kind
       FROM activity_items ai
       LEFT JOIN actors ac ON ac.id = ai.actor_id
       LEFT JOIN actors agent_actor ON agent_actor.id = ai.agent_id
       LEFT JOIN conversations c ON c.id = ai.conversation_id
       WHERE ai.kind NOT IN (
         'ask_replied',
         'ask_failed',
         'flight_updated',
         'flight.completed',
         'flight.updated'
       )
         AND ${staleFlightActivityPredicate("ai")}
       ORDER BY ${activityTsExpression} DESC
       LIMIT ?`,
    )
    .all(limit) as Array<{
    id: string;
    kind: string;
    ts: number;
    actor_name: string | null;
    title: string | null;
    summary: string | null;
    conversation_id: string | null;
    workspace_root: string | null;
    agent_id: string | null;
    agent_name: string | null;
    flight_id: string | null;
    invocation_id: string | null;
    session_id: string | null;
    message_id: string | null;
    record_id: string | null;
    conversation_kind: string | null;
  }>;

  const items = rows.map((r) => ({
    id: r.id,
    kind: normalizeActivityKind(r.kind, {
      conversationKind: r.conversation_kind,
      messageId: r.message_id,
      invocationId: r.invocation_id,
      flightId: r.flight_id,
    }),
    ts: r.ts,
    actorName: r.actor_name,
    title: r.title,
    summary: r.summary,
    conversationId: r.conversation_id,
    workspaceRoot: compact(r.workspace_root),
    agentId: r.agent_id,
    agentName: r.agent_name,
    flightId: r.flight_id,
    invocationId: r.invocation_id,
    sessionId: r.session_id,
    messageId: r.message_id,
    recordId: r.record_id,
  }));

  return items.filter((item, index) => !isDuplicateActivityFeedItem(items[index - 1] ?? null, item));
}

function normalizeActivityKind(
  kind: string,
  input: {
    conversationKind: string | null;
    messageId: string | null;
    invocationId: string | null;
    flightId: string | null;
  },
): string {
  if (
    kind === "ask_opened"
    && input.messageId
    && !input.invocationId
    && !input.flightId
    && input.conversationKind !== "direct"
  ) {
    return "message_posted";
  }
  return kind;
}

/* ── Heartrate: smoothed activity over a trailing 7-day window ── */

type HeartrateResult = { windowLabel: string; bucketLabel: string; buckets: HeartrateBucket[] };

const HEARTRATE_WINDOW_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_HEARTRATE_BUCKETS = 56;

function smoothHeartrateCounts(counts: number[]): number[] {
  const energy = counts.map((count) => Math.sqrt(count));
  const weights = [0.56, 0.28, 0.11, 0.05];

  return energy.map((_, index) => {
    let total = 0;
    let weightTotal = 0;
    for (let offset = -3; offset <= 3; offset++) {
      const nextIndex = index + offset;
      if (nextIndex < 0 || nextIndex >= energy.length) continue;
      const weight = weights[Math.abs(offset)] ?? 0;
      total += energy[nextIndex] * weight;
      weightTotal += weight;
    }
    return weightTotal > 0 ? total / weightTotal : 0;
  });
}

function formatHeartrateBucketLabel(bucketMs: number): string {
  const minutes = Math.round(bucketMs / 60_000);
  if (minutes % (24 * 60) === 0) {
    return `${minutes / (24 * 60)}d buckets`;
  }
  if (minutes % 60 === 0) {
    return `${minutes / 60}h buckets`;
  }
  return `${minutes}m buckets`;
}

/**
 * Activity counts per heartrate bucket, counted in SQL. Each epoch arm
 * range-seeks the covering `idx_activity_items_ts (ts DESC)` and returns one
 * row per bucket, instead of every activity timestamp in the window.
 *
 * Params per arm: window start (ms), bucket width (ms), window start, now (ms).
 */
export const HEARTRATE_BUCKETS_SQL = EPOCH_MS_ARMS.map((arm) => `SELECT
       CAST((${sqlEpochArmMs("ts", arm)} - ?) / ? AS INTEGER) AS bucket,
       COUNT(*) AS n
     FROM activity_items
     WHERE ${sqlEpochArmSince("ts", arm)}
       AND ${sqlEpochArmCompare("ts", arm, "<=")}
     GROUP BY bucket`).join("\n     UNION ALL\n     ");

export const SPINE_HEARTRATE_BUCKETS_SQL = `SELECT
       CAST((created_at - ?) / ? AS INTEGER) AS bucket,
       COUNT(*) AS n
     FROM message
     WHERE created_at >= ? AND created_at <= ?
     GROUP BY bucket
     UNION ALL
     SELECT
       CAST((updated_at - ?) / ? AS INTEGER) AS bucket,
       COUNT(*) AS n
     FROM flight
     WHERE updated_at >= ? AND updated_at <= ?
     GROUP BY bucket`;

export function queryHeartrate(
  numBuckets = DEFAULT_HEARTRATE_BUCKETS,
  nowMs = Date.now(),
): HeartrateResult {
  const bucketMs = HEARTRATE_WINDOW_MS / numBuckets;
  const currentBucketStart = Math.floor(nowMs / bucketMs) * bucketMs;
  const alignedStart = currentBucketStart - (numBuckets - 1) * bucketMs;
  const heartrateArmParams = [alignedStart, bucketMs, alignedStart, nowMs];
  const spine = spineDb();
  const rows = spine
    ? (spine
        .prepare(SPINE_HEARTRATE_BUCKETS_SQL)
        .all(...heartrateArmParams, ...heartrateArmParams) as Array<{ bucket: number; n: number }>)
    : (db()
        .prepare(HEARTRATE_BUCKETS_SQL)
        .all(...heartrateArmParams, ...heartrateArmParams) as Array<{ bucket: number; n: number }>);

  const counts = new Array<number>(numBuckets).fill(0);
  for (const row of rows) {
    const idx = Math.min(numBuckets - 1, row.bucket);
    if (idx >= 0) counts[idx] += row.n;
  }

  const smoothed = smoothHeartrateCounts(counts);
  const peak = Math.max(1, ...smoothed);
  return {
    windowLabel: "trailing 7d",
    bucketLabel: formatHeartrateBucketLabel(bucketMs),
    buckets: counts.map((count, i) => ({
      ts: Math.round(alignedStart + i * bucketMs),
      count,
      value: smoothed[i] / peak,
    })),
  };
}

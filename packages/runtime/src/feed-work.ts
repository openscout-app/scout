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

import type { SpineReaderPool } from "./spine/reader.js";
import type { SpineRecordObject } from "./spine/types.js";
import type { ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";

export type FeedWorkSpineReader = Pick<
  SpineReaderPool,
  "get" | "listInternal" | "listMessagesByCreatedAt" | "getConversationMessageStats"
>;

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

type AuxWorkRow = {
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
  detail_json: string | null;
};

type SpineConvMessage = {
  id: string;
  createdAt: number;
  record: SpineRecordObject;
};

const MAX_SPINE_MESSAGES_PER_CONVERSATION = 500;
const WORK_CONVERSATION_CHUNK = 400;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

function endpointSortTime(record: SpineRecordObject): number {
  const meta = asRecord(record.metadata);
  return (
    num(record.updatedAt)
    ?? num(record.lastSeenAt)
    ?? num(meta?.updatedAt)
    ?? num(meta?.startedAt)
    ?? 0
  );
}

/**
 * Spine-backed read of work items (`GET /v1/feed/work`): work items stay in the
 * aux SQLite database (`control-plane.sqlite`), while core entities (actors,
 * endpoints, invocations, flights, and messages) live in Spine (`spine.sqlite`).
 */
export function queryFeedWorkFromSpine(
  auxDb: ControlPlaneSqliteDatabase,
  spine: FeedWorkSpineReader,
  read: ScoutFeedWorkRead,
  operatorIds: readonly string[],
): ScoutFeedWorkPage {
  let picked: AuxWorkRow[];
  if (read.mode === "window") {
    const where = read.until === undefined
      ? "cr.updated_at >= ?"
      : "cr.updated_at >= ? AND cr.updated_at < ?";
    const args = read.until === undefined ? [read.since, read.limit] : [read.since, read.until, read.limit];
    picked = auxDb.query<AuxWorkRow>(`
      SELECT cr.id, cr.title, cr.state, cr.acceptance_state, cr.owner_id, cr.conversation_id,
             cr.parent_id, parent.title AS parent_title, cr.created_at, cr.updated_at, cr.detail_json
      FROM collaboration_records cr
      LEFT JOIN collaboration_records parent ON parent.id = cr.parent_id
      WHERE cr.kind = 'work_item' AND ${where}
      ORDER BY cr.updated_at DESC
      LIMIT ?
    `).all(...args);
  } else {
    const since = read.since ?? 0;
    const candidates = auxDb.query<AuxWorkRow>(`
      SELECT cr.id, cr.title, cr.state, cr.acceptance_state, cr.owner_id, cr.conversation_id,
             cr.parent_id, parent.title AS parent_title, cr.created_at, cr.updated_at, cr.detail_json
      FROM collaboration_records cr
      LEFT JOIN collaboration_records parent ON parent.id = cr.parent_id
      WHERE cr.kind = 'work_item' AND cr.updated_at >= ?
      ORDER BY cr.updated_at DESC
    `).all(since);
    const convsToCheck = new Set<string>();
    for (const row of candidates) {
      if ((num(row.updated_at) ?? 0) <= read.mark && row.conversation_id) {
        convsToCheck.add(row.conversation_id);
      }
    }
    const stats = convsToCheck.size > 0 ? spine.getConversationMessageStats(convsToCheck) : new Map();
    const activeConvs = new Set<string>();
    for (const convId of convsToCheck) {
      const stat = stats.get(convId);
      if (stat) {
        if (stat.lastMessageAt > read.mark) activeConvs.add(convId);
      } else {
        const probe = spine.listMessagesByCreatedAt({ conversationId: convId, since: read.mark + 1, limit: 1 });
        if (probe.items.length > 0) activeConvs.add(convId);
      }
    }
    const matched = candidates.filter(
      (row) => (num(row.updated_at) ?? 0) > read.mark || (row.conversation_id !== null && activeConvs.has(row.conversation_id)),
    );
    picked = read.limit >= 0 ? matched.slice(0, read.limit) : matched;
  }

  const tasks: ScoutFeedWork[] = [];
  const gone: string[] = [];
  const activeRows: AuxWorkRow[] = [];
  for (const row of picked) {
    if (!feedWorkState(row.state)) gone.push(row.id);
    else activeRows.push(row);
  }
  if (activeRows.length === 0) return { tasks, gone };

  const operatorSet = new Set(operatorIds);
  const convEarliestCreatedAt = new Map<string, number>();
  for (const row of activeRows) {
    if (!row.conversation_id) continue;
    const createdAt = num(row.created_at) ?? num(row.updated_at) ?? 0;
    const prior = convEarliestCreatedAt.get(row.conversation_id);
    if (prior === undefined || createdAt < prior) convEarliestCreatedAt.set(row.conversation_id, createdAt);
  }

  let convWorkItemsLoaded = false;
  const convWorkItems = new Map<string, Array<{ id: string; createdAt: number }>>();
  const getSiblingWorkItems = (conversationId: string): Array<{ id: string; createdAt: number }> => {
    if (!convWorkItemsLoaded) {
      convWorkItemsLoaded = true;
      const convIds = [...convEarliestCreatedAt.keys()];
      const minCreatedAt = Math.min(...convEarliestCreatedAt.values());
      for (let i = 0; i < convIds.length; i += WORK_CONVERSATION_CHUNK) {
        const batch = convIds.slice(i, i + WORK_CONVERSATION_CHUNK);
        const rows = auxDb.query<{ id: string; conversation_id: string; created_at: number | string }>(
          `SELECT id, conversation_id, created_at FROM collaboration_records
           WHERE kind = 'work_item' AND updated_at >= ? AND conversation_id IN (${placeholders(batch.length)})`,
        ).all(minCreatedAt, ...batch);
        for (const item of rows) {
          const list = convWorkItems.get(item.conversation_id) ?? [];
          list.push({ id: item.id, createdAt: num(item.created_at) ?? 0 });
          convWorkItems.set(item.conversation_id, list);
        }
      }
    }
    return convWorkItems.get(conversationId) ?? [];
  };

  const actorCache = new Map<string, SpineRecordObject | null>();
  const getActor = (actorId: string): SpineRecordObject | null => {
    if (actorCache.has(actorId)) return actorCache.get(actorId)!;
    const record = spine.get("actor", actorId).record ?? null;
    actorCache.set(actorId, record);
    return record;
  };

  const actorEndpointsCache = new Map<string, SpineRecordObject[]>();
  const getActorEndpoints = (actorId: string): SpineRecordObject[] => {
    const cached = actorEndpointsCache.get(actorId);
    if (cached) return cached;
    const items = spine.listInternal("endpoint", { actorId }, { limit: 50 }).items;
    items.sort((a, b) => endpointSortTime(b) - endpointSortTime(a));
    actorEndpointsCache.set(actorId, items);
    return items;
  };

  const endpointByIdCache = new Map<string, SpineRecordObject | null>();
  const getEndpointById = (endpointId: string): SpineRecordObject | null => {
    if (endpointByIdCache.has(endpointId)) return endpointByIdCache.get(endpointId)!;
    const record = spine.get("endpoint", endpointId).record ?? null;
    endpointByIdCache.set(endpointId, record);
    return record;
  };

  const convMessagesCache = new Map<string, SpineConvMessage[]>();
  const getConvMessages = (conversationId: string): SpineConvMessage[] => {
    const cached = convMessagesCache.get(conversationId);
    if (cached) return cached;
    const floor = Math.max(0, (convEarliestCreatedAt.get(conversationId) ?? 0) - 60_000);
    const out: SpineConvMessage[] = [];
    let beforeCreatedAt: number | undefined;
    let beforeId: string | undefined;
    while (out.length < MAX_SPINE_MESSAGES_PER_CONVERSATION) {
      const remaining = MAX_SPINE_MESSAGES_PER_CONVERSATION - out.length;
      const page = spine.listMessagesByCreatedAt({
        conversationId,
        since: floor,
        beforeCreatedAt,
        beforeId,
        limit: Math.min(200, remaining),
      });
      if (page.items.length === 0) break;
      out.push(...page.items);
      if (!page.hasMore) break;
      const last = page.items[page.items.length - 1]!;
      beforeCreatedAt = last.createdAt;
      beforeId = last.id;
    }
    convMessagesCache.set(conversationId, out);
    return out;
  };

  const hydrateMessageBody = (msg: SpineRecordObject): string | null => {
    if (typeof msg.body === "string" && !msg.bodyRef) return msg.body;
    const id = asString(msg.id);
    if (!id) return typeof msg.body === "string" ? msg.body : null;
    const hydrated = spine.get("message", id, { hydrateBlob: true }).record;
    return typeof hydrated?.body === "string" ? hydrated.body : typeof msg.body === "string" ? msg.body : null;
  };

  for (const row of activeRows) {
    const detail = parseJsonObject(row.detail_json);
    const detailMeta = asRecord(detail?.metadata);
    const invocationId = asString(detailMeta?.lastInvocationId);
    const requestedBy = asString(detail?.requestedById);
    const placementRevision = num(asRecord(detailMeta?.workPlacement)?.revision);
    const derivedPresentation = asRecord(asRecord(detailMeta?.derived)?.presentation);

    const rawInv = invocationId ? (spine.get("invocation", invocationId).record ?? null) : null;
    const inv = rawInv && asString(rawInv.collaborationRecordId) === row.id ? rawInv : null;
    const invMessageId = asString(inv?.messageId);
    const invExec = asRecord(inv?.execution);
    const invExecRes = asRecord(inv?.executionResolution);

    const flight = inv && invocationId
      ? (spine.listInternal("flight", { invocationId }, { limit: 1 }).items[0] ?? null)
      : null;
    const flightMeta = asRecord(flight?.metadata);
    const rawTrace = Array.isArray(flightMeta?.sessionTrace) ? flightMeta.sessionTrace : [];
    const lastTrace = rawTrace.length > 0 ? asRecord(rawTrace[rawTrace.length - 1]) : null;

    const turnSession =
      asString(lastTrace?.sessionId)
      ?? asString(invExecRes?.sessionId)
      ?? asString(invExec?.targetSessionId);
    const turnEndpoint = asString(lastTrace?.endpointId);

    const convMessages = row.conversation_id ? getConvMessages(row.conversation_id) : [];

    // Locate final reply: explicit taskFinalReplyMessageId first, else latest matching reply in conversation.
    let replyMsg: SpineRecordObject | null = null;
    const explicitReplyId = asString(flightMeta?.taskFinalReplyMessageId);
    if (explicitReplyId) {
      const candidate = spine.get("message", explicitReplyId, { hydrateBlob: true }).record ?? null;
      if (
        candidate
        && asString(candidate.conversationId) === row.conversation_id
        && asString(candidate.actorId) === row.owner_id
      ) {
        replyMsg = candidate;
      }
    }
    if (!replyMsg && row.owner_id && invMessageId) {
      let best: SpineConvMessage | null = null;
      for (const entry of convMessages) {
        const m = entry.record;
        if (asString(m.actorId) !== row.owner_id) continue;
        if (asString(m.replyToMessageId) !== invMessageId) continue;
        const replyKind = asString(asRecord(asRecord(m.metadata)?.completionReply)?.kind) ?? "final";
        if (row.state !== "working" && replyKind !== "final") continue;
        if (
          !best
          || entry.createdAt > best.createdAt
          || (entry.createdAt === best.createdAt && entry.id < best.id)
        ) {
          best = entry;
        }
      }
      replyMsg = best?.record ?? null;
    }

    const replyId = asString(replyMsg?.id);
    const replyBodyRaw = replyMsg ? hydrateMessageBody(replyMsg) : null;
    const replyBody = replyBodyRaw !== null ? replyBodyRaw.slice(0, FEED_WORK_LIMITS.replyCharacters) : null;
    const replyAt = replyMsg ? num(replyMsg.createdAt) : null;

    // Locate the operator's first follow-up message after the reply (excluding messages that opened a new task).
    const updatedAt = num(row.updated_at) ?? 0;
    const createdAt = num(row.created_at) ?? updatedAt;
    const afterAt = replyAt ?? updatedAt;
    const operatorMaxAt = afterAt + FEED_WORK_LIMITS.operatorWindowMs;
    let operatorMsg: SpineConvMessage | null = null;
    if (operatorSet.size > 0 && row.conversation_id) {
      let siblingWork: Array<{ id: string; createdAt: number }> | null = null;
      for (const entry of convMessages) {
        if (entry.createdAt <= afterAt || entry.createdAt > operatorMaxAt) continue;
        const actorId = asString(entry.record.actorId);
        if (!actorId || !operatorSet.has(actorId)) continue;
        siblingWork ??= getSiblingWorkItems(row.conversation_id);
        const openedNextTask = siblingWork.some(
          (nx) => nx.id !== row.id && nx.createdAt > afterAt && nx.createdAt <= entry.createdAt + 60_000,
        );
        if (openedNextTask) continue;
        if (!operatorMsg || entry.createdAt < operatorMsg.createdAt) {
          operatorMsg = entry;
        }
      }
    }

    // Locate where the ask was sent from (`senderContext.cwd` on the ask message).
    let askedFrom: string | null = null;
    if (requestedBy && row.conversation_id) {
      let bestAskAt = -Infinity;
      for (const entry of convMessages) {
        if (entry.createdAt < createdAt - 60_000 || entry.createdAt > createdAt + 60_000) continue;
        if (asString(entry.record.actorId) !== requestedBy) continue;
        const meta = asRecord(entry.record.metadata);
        if (asString(meta?.collaborationRecordId) !== row.id) continue;
        if (entry.createdAt > bestAskAt) {
          bestAskAt = entry.createdAt;
          askedFrom = asString(asRecord(meta?.senderContext)?.cwd);
        }
      }
      if (!askedFrom && invMessageId) {
        const askMsg = spine.get("message", invMessageId).record ?? null;
        const meta = asRecord(askMsg?.metadata);
        if (asString(askMsg?.actorId) === requestedBy && asString(meta?.collaborationRecordId) === row.id) {
          askedFrom = asString(asRecord(meta?.senderContext)?.cwd);
        }
      }
    }

    const ownerActor = row.owner_id ? getActor(row.owner_id) : null;
    const ownerEndpoints = row.owner_id ? getActorEndpoints(row.owner_id) : [];
    const matchedTurnEndpoint = turnEndpoint
      ? ownerEndpoints.find((ep) => asString(ep.id) === turnEndpoint) ?? getEndpointById(turnEndpoint)
      : null;
    const endpoint = ownerEndpoints[0] ?? matchedTurnEndpoint;
    const endpointMeta = asRecord(endpoint?.metadata);
    const invResolvedHarness = asString(asRecord(invExecRes?.harness)?.resolved);

    const projected = projectFeedWorkRow(
      {
        id: row.id,
        title: row.title,
        state: row.state,
        acceptance_state: row.acceptance_state,
        owner_id: row.owner_id,
        owner_name: asString(ownerActor?.displayName),
        conversation_id: row.conversation_id,
        parent_id: row.parent_id,
        parent_title: row.parent_title,
        created_at: row.created_at,
        updated_at: row.updated_at,
        requested_by: requestedBy,
        placement_revision: placementRevision,
        presentation: derivedPresentation ? JSON.stringify(derivedPresentation) : null,
        reply_id: replyId,
        reply_body: replyBody,
        reply_at: replyAt,
        operator_id: operatorMsg?.id ?? null,
        operator_body: operatorMsg ? hydrateMessageBody(operatorMsg.record) : null,
        operator_at: operatorMsg?.createdAt ?? null,
        harness: asString(endpoint?.harness) ?? asString(lastTrace?.harness) ?? invResolvedHarness ?? asString(invExec?.harness),
        session_id: turnSession,
        endpoint_id: turnEndpoint,
        cwd: asString(endpoint?.cwd),
        project_root: asString(endpoint?.projectRoot),
        branch: asString(endpointMeta?.branch),
        asked_from: askedFrom,
      },
      operatorIds,
    );
    if (projected) tasks.push(projected);
    else gone.push(row.id);
  }

  return { tasks, gone };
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

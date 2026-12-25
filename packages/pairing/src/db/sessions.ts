/**
 * Session-cluster reads (all `ConversationDefinition` kinds reshaped for the
 * mobile/iOS surface, plus the canonical `ConversationDefinition` row
 * projection).
 *
 * Extracted from `db-queries.ts` as SCO-031 Phase C's last extraction. The
 * queries here intentionally stay on direct SQL through `db()` — they do
 * **not** route through `Conversations` yet. SCO-030 will fold the
 * `queryConversationDefinitionById` path into `repo.findById` once opaque ids
 * land; the picker helpers below are display-ordering logic that may stay
 * here regardless.
 */
import { db } from "./internal/db.ts";
import {
  channelNaturalKeyFromMetadata,
  isOpaqueChannelId,
  type ScoutExecutionResolution,
} from "@openscout/protocol";
import {
  configuredOperatorActorIds,
  isLikelyLocalSessionAgentId,
} from "./internal/conversation-ids.ts";
import { compact, resolveHarnessLogPath, resolveHarnessSessionId } from "./internal/paths.ts";
import {
  EPOCH_MILLISECONDS_FLOOR,
  EPOCH_MS_ARMS,
  LATEST_AGENT_ENDPOINT_JOIN,
  latestPerConversationArmsSql,
  pickLatestPerRequest,
  sqlEpochArmMs,
  sqlEpochArmRange,
  sqlEpochArmSince,
  sqlTimestampMsExpression,
  transientBrokerWorkingStatusPredicate,
} from "./internal/sql-helpers.ts";
import { querySessionTaskLinksForConversations } from "./internal/session-task-links.ts";
import type { MobileSessionSummary } from "./types/mobile.ts";

export { isLikelyLocalSessionAgentId };

export function pickDirectConversationAgentId(
  participants: string[],
  candidateAgentIds: string[],
): string | null {
  const uniqueAgentIds = Array.from(new Set(candidateAgentIds.filter(Boolean)));
  if (uniqueAgentIds.length === 0) {
    return null;
  }
  if (uniqueAgentIds.length === 1) {
    return uniqueAgentIds[0] ?? null;
  }

  const operatorActorIds = new Set(configuredOperatorActorIds());
  const nonOperatorAgentIds = uniqueAgentIds.filter((agentId) => !operatorActorIds.has(agentId));

  if (nonOperatorAgentIds.length === 1) {
    return nonOperatorAgentIds[0] ?? null;
  }

  const localSessionCandidate = nonOperatorAgentIds.find(isLikelyLocalSessionAgentId)
    ?? uniqueAgentIds.find(isLikelyLocalSessionAgentId);
  if (localSessionCandidate) {
    return localSessionCandidate;
  }

  if (participants.length === 2) {
    const orderedAgentIds = participants.filter((participantId) => uniqueAgentIds.includes(participantId));
    if (orderedAgentIds.length > 0) {
      return orderedAgentIds[0] ?? null;
    }
  }

  return nonOperatorAgentIds[0] ?? uniqueAgentIds[0] ?? null;
}

export function shouldPreferSessionSummary(
  candidate: MobileSessionSummary,
  existing: MobileSessionSummary,
  _agentId: string,
): boolean {
  const candidateLastAt = candidate.lastMessageAt ?? 0;
  const existingLastAt = existing.lastMessageAt ?? 0;
  if (candidateLastAt !== existingLastAt) {
    return candidateLastAt > existingLastAt;
  }

  if (candidate.messageCount !== existing.messageCount) {
    return candidate.messageCount > existing.messageCount;
  }

  return candidate.id < existing.id;
}

export function queryConversationDefinitionById(
  conversationId: string,
): {
  id: string;
  kind: string;
  title: string;
  visibility: string;
  shareMode: string;
  authorityNodeId: string;
  topic: string | null;
  parentConversationId: string | null;
  messageId: string | null;
  metadata: Record<string, unknown>;
  participantIds: string[];
} | null {
  if (!isOpaqueChannelId(conversationId)) return null;
  const row = db().prepare(
    `SELECT id, kind, title, visibility, share_mode, authority_node_id,
            topic, parent_conversation_id, message_id, metadata_json
     FROM conversations WHERE id = ?`,
  ).get(conversationId) as {
    id: string;
    kind: string;
    title: string;
    visibility: string;
    share_mode: string;
    authority_node_id: string;
    topic: string | null;
    parent_conversation_id: string | null;
    message_id: string | null;
    metadata_json: string | null;
  } | null;
  if (!row) return null;
  const participants = (db().prepare(
    `SELECT actor_id FROM conversation_members WHERE conversation_id = ?`,
  ).all(conversationId) as Array<{ actor_id: string }>).map((m) => m.actor_id);
  let metadata: Record<string, unknown> = {};
  if (row.metadata_json) {
    try { metadata = JSON.parse(row.metadata_json) as Record<string, unknown>; } catch {}
  }
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    visibility: row.visibility,
    shareMode: row.share_mode,
    authorityNodeId: row.authority_node_id,
    topic: row.topic,
    parentConversationId: row.parent_conversation_id,
    messageId: row.message_id,
    metadata,
    participantIds: participants,
  };
}

type SessionConversationRow = {
  id: string;
  kind: string;
  title: string;
  metadata_json: string | null;
  message_count: number;
  last_message_at: number | null;
};

function parseMetadataJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function metadataString(
  metadata: Record<string, unknown>,
  key: string,
): string | null {
  const value = metadata[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function executionResolutionDimension(
  resolution: ScoutExecutionResolution | null,
  dimension: "harness" | "model" | "reasoningEffort",
): string | null {
  const value = resolution?.[dimension];
  return value?.observed?.trim()
    || value?.resolved?.trim()
    || value?.requested?.trim()
    || null;
}

type DurableConversationRuntime = {
  targetAgentId: string | null;
  harness: string | null;
  model: string | null;
  reasoningEffort: string | null;
  transport: string | null;
  sessionId: string | null;
};

function durableConversationRuntime(row: {
  target_agent_id: string | null;
  execution_json: string | null;
  execution_resolution_json: string | null;
  flight_metadata_json: string | null;
} | null): DurableConversationRuntime | null {
  if (!row) return null;
  const execution = parseMetadataJson(row.execution_json);
  const rawResolution = parseMetadataJson(row.execution_resolution_json);
  const resolution = rawResolution.schemaVersion === "openscout.execution-resolution.v1"
    ? rawResolution as unknown as ScoutExecutionResolution
    : null;
  const flightMetadata = parseMetadataJson(row.flight_metadata_json);
  const trace = Array.isArray(flightMetadata.sessionTrace)
    ? [...flightMetadata.sessionTrace].reverse().find((entry) =>
      entry && typeof entry === "object" && !Array.isArray(entry)
    ) as Record<string, unknown> | undefined
    : undefined;
  const traceResolutionRaw = trace?.executionResolution;
  const traceResolution = traceResolutionRaw
    && typeof traceResolutionRaw === "object"
    && !Array.isArray(traceResolutionRaw)
    && (traceResolutionRaw as Record<string, unknown>).schemaVersion === "openscout.execution-resolution.v1"
    ? traceResolutionRaw as unknown as ScoutExecutionResolution
    : null;
  const effectiveResolution = traceResolution ?? resolution;

  return {
    targetAgentId: row.target_agent_id,
    harness: executionResolutionDimension(effectiveResolution, "harness")
      ?? metadataString(trace ?? {}, "harness")
      ?? metadataString(execution, "harness"),
    model: executionResolutionDimension(effectiveResolution, "model")
      ?? metadataString(execution, "model"),
    reasoningEffort: executionResolutionDimension(effectiveResolution, "reasoningEffort")
      ?? metadataString(execution, "reasoningEffort"),
    transport: metadataString(trace ?? {}, "transport"),
    sessionId: metadataString(trace ?? {}, "sessionId")
      ?? resolution?.sessionId?.trim()
      ?? metadataString(execution, "targetSessionId"),
  };
}

function formatChannelAlias(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
}

function conversationAliasForRow(
  row: Pick<SessionConversationRow, "id" | "kind" | "title">,
  metadata: Record<string, unknown>,
): string | null {
  const explicitAlias = metadataString(metadata, "alias");
  if (explicitAlias) return explicitAlias;

  const channel = metadataString(metadata, "channel");
  if (channel && channel !== "system") {
    return formatChannelAlias(channel);
  }

  if (row.kind === "channel") {
    return formatChannelAlias(row.title);
  }

  return null;
}

function conversationIdentityFields(
  row: Pick<SessionConversationRow, "id" | "kind" | "title">,
  metadata: Record<string, unknown>,
): Partial<MobileSessionSummary> {
  const alias = conversationAliasForRow(row, metadata);
  const naturalKey = channelNaturalKeyFromMetadata(metadata);
  return {
    ...(alias ? { alias } : {}),
    ...(naturalKey ? { naturalKey } : {}),
  };
}

/**
 * A conversation's own title, unless it has none. A room made without a name
 * can carry its id (or nothing) as its title; an id is not a name, so such a
 * room reads as its work item, then its task. With neither, the stored title
 * stays, so a client that recognises id titles still can.
 */
function conversationDisplayTitle(
  row: Pick<SessionConversationRow, "id" | "title">,
  taskLink: { workItemTitle: string | null; currentTask: string | null },
): string {
  const bare = (row.title ?? "").trim().replace(/^#/, "");
  const untitled = !bare || bare === row.id || isOpaqueChannelId(bare);
  if (!untitled) return row.title;
  return taskLink.workItemTitle ?? taskLink.currentTask ?? row.title;
}

type SessionAgentParticipantRow = {
  conversation_id: string;
  agent_id: string;
  display_name: string;
  harness: string | null;
  transport: string | null;
  project_root: string | null;
  session_id: string | null;
  endpoint_metadata_json: string | null;
  metadata_json: string | null;
};

type SessionRuntimeRow = {
  request_key: number;
  invocation_id: string;
  created_at_ms: number | null;
  target_agent_id: string | null;
  execution_json: string | null;
  execution_resolution_json: string | null;
  flight_metadata_json: string | null;
};

type SessionPreviewRow = {
  request_key: number;
  message_id: string;
  created_at_ms: number | null;
  body: string | null;
};

const SESSION_MEMBERS_SQL = `SELECT cm.conversation_id, cm.actor_id
     FROM conversation_members cm
     WHERE cm.conversation_id IN (SELECT value FROM json_each(?))`;

// CROSS JOIN keeps the members outermost: the read seeks the requested
// conversations' members instead of scanning agents on a small store.
const SESSION_AGENT_MEMBERS_SQL = `SELECT
       cm.conversation_id,
       a.id AS agent_id,
       ac.display_name,
       ep.harness,
       ep.transport,
       ep.project_root,
       ep.session_id,
       ep.metadata_json AS endpoint_metadata_json,
       a.metadata_json
     FROM conversation_members cm
     CROSS JOIN agents a ON a.id = cm.actor_id
     CROSS JOIN actors ac ON ac.id = a.id
     ${LATEST_AGENT_ENDPOINT_JOIN}
     WHERE cm.conversation_id IN (SELECT value FROM json_each(?))`;

/** The latest invocation per conversation: newest time, then the larger id. */
export const SESSION_RUNTIME_SQL = latestPerConversationArmsSql({
  table: "invocations",
  alias: "i",
  columns: `i.id AS invocation_id,
       ${sqlTimestampMsExpression("i.created_at")} AS created_at_ms,
       i.target_agent_id,
       i.execution_json,
       i.execution_resolution_json,
       i.flight_metadata_json`,
  conversationIdExpression: "j.value",
});

/** The latest message per conversation that is not a transient broker status. */
export const SESSION_PREVIEW_SQL = latestPerConversationArmsSql({
  table: "messages",
  alias: "m",
  columns: `m.id AS message_id,
       ${sqlTimestampMsExpression("m.created_at")} AS created_at_ms,
       m.body`,
  conversationIdExpression: "j.value",
  filter: (alias) => transientBrokerWorkingStatusPredicate(alias),
});

function byConversation<T extends { conversation_id: string }>(
  rows: readonly T[],
  sortKey: (row: T) => string,
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const list = grouped.get(row.conversation_id);
    if (list) list.push(row);
    else grouped.set(row.conversation_id, [row]);
  }
  // Each list keeps the order one conversation's primary-key seek returned
  // before this read was batched: by actor id.
  for (const list of grouped.values()) {
    list.sort((left, right) => compareText(sortKey(left), sortKey(right)));
  }
  return grouped;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Projects conversation rows into session summaries with a fixed number of
 * statements, whatever the row count: members, agent members and the latest
 * invocation for every row, then the preview and task link for every row.
 * The former projection ran five statements per row.
 */
function projectSessionConversationRows(
  rows: SessionConversationRow[],
  opts?: {
    dedupeLocalSessionDirects?: boolean;
    limit?: number;
  },
): MobileSessionSummary[] {
  const dedupeLocalSessionDirects = opts?.dedupeLocalSessionDirects ?? false;
  if (rows.length === 0) return [];
  const database = db();
  const conversationIdsJson = JSON.stringify(rows.map((row) => row.id));
  const membersByConversation = byConversation(
    database.prepare(SESSION_MEMBERS_SQL).all(conversationIdsJson) as Array<{ conversation_id: string; actor_id: string }>,
    (row) => row.actor_id,
  );
  const agentMembersByConversation = byConversation(
    database.prepare(SESSION_AGENT_MEMBERS_SQL).all(conversationIdsJson) as SessionAgentParticipantRow[],
    (row) => row.agent_id,
  );
  const runtimeByIndex = pickLatestPerRequest(
    database.prepare(SESSION_RUNTIME_SQL).all(conversationIdsJson) as SessionRuntimeRow[],
    (row) => row.invocation_id,
  );

  const projected = rows.map((r, index) => {
    const participants = (membersByConversation.get(r.id) ?? []).map((m) => m.actor_id);
    const agentParticipants = agentMembersByConversation.get(r.id) ?? [];
    const runtime = durableConversationRuntime(runtimeByIndex.get(index) ?? null);
    const runtimeTargetAgentId = runtime?.targetAgentId
      && agentParticipants.some((entry) => entry.agent_id === runtime.targetAgentId)
      ? runtime.targetAgentId
      : null;
    const primaryAgentId = r.kind === "direct"
      ? runtimeTargetAgentId
        ?? pickDirectConversationAgentId(participants, agentParticipants.map((entry) => entry.agent_id))
      : (agentParticipants.length === 1 ? agentParticipants[0]?.agent_id ?? null : null);
    const primaryAgent = primaryAgentId
      ? agentParticipants.find((entry) => entry.agent_id === primaryAgentId) ?? null
      : null;
    return { r, participants, runtime, primaryAgent };
  });

  // The preview and the task link need each row's agent, so they are read
  // once the agents are known, still one statement each for every row.
  const previewByIndex = pickLatestPerRequest(
    database.prepare(SESSION_PREVIEW_SQL).all(conversationIdsJson) as SessionPreviewRow[],
    (row) => row.message_id,
  );
  const taskLinks = querySessionTaskLinksForConversations(projected.map(({ r, primaryAgent }) => ({
    conversationId: r.id,
    targetAgentId: primaryAgent?.agent_id ?? null,
  })));

  const summaries = projected.flatMap(({ r, participants, runtime, primaryAgent }, index) => {
    const conversationMetadata = parseMetadataJson(r.metadata_json);
    const agentId = primaryAgent?.agent_id ?? null;

    let agentName: string | null = null;
    let harness: string | null = runtime?.harness ?? null;
    let model: string | null = runtime?.model ?? null;
    let reasoningEffort: string | null = runtime?.reasoningEffort ?? null;
    let transport: string | null = runtime?.transport ?? null;
    let sessionId: string | null = runtime?.sessionId ?? null;
    let harnessSessionId: string | null = null;
    let harnessLogPath: string | null = null;
    let branch: string | null = null;
    let workspaceRoot: string | null = null;

    if (primaryAgent) {
      agentName = primaryAgent.display_name;
      harness = harness ?? primaryAgent.harness;
      transport = transport ?? primaryAgent.transport;
      workspaceRoot = compact(primaryAgent.project_root);
      try {
        const meta = primaryAgent.metadata_json ? JSON.parse(primaryAgent.metadata_json) : {};
        if ((meta.retiredFromFleet as boolean | undefined) === true) {
          return [];
        }
        branch = (meta.branch as string) ?? (meta.workspaceQualifier as string) ?? null;
        model = model ?? metadataString(meta, "model");
        reasoningEffort = reasoningEffort ?? metadataString(meta, "reasoningEffort");
      } catch {}
      try {
        const endpointMeta = primaryAgent.endpoint_metadata_json
          ? JSON.parse(primaryAgent.endpoint_metadata_json)
          : {};
        harnessSessionId = resolveHarnessSessionId(
          primaryAgent.transport,
          primaryAgent.session_id,
          endpointMeta,
        );
        sessionId = sessionId ?? harnessSessionId;
        model = model
          ?? metadataString(endpointMeta, "observedModel")
          ?? metadataString(endpointMeta, "model");
        reasoningEffort = reasoningEffort
          ?? metadataString(endpointMeta, "observedReasoningEffort")
          ?? metadataString(endpointMeta, "reasoningEffort");
        harnessLogPath = resolveHarnessLogPath(
          primaryAgent.agent_id,
          primaryAgent.transport,
          primaryAgent.session_id,
          endpointMeta,
        );
      } catch {
        harnessSessionId = resolveHarnessSessionId(
          primaryAgent.transport,
          primaryAgent.session_id,
          undefined,
        );
        sessionId = sessionId ?? harnessSessionId;
        harnessLogPath = resolveHarnessLogPath(
          primaryAgent.agent_id,
          primaryAgent.transport,
          primaryAgent.session_id,
          undefined,
        );
      }
    }

    const preview = previewByIndex.get(index)?.body ?? null;
    const identityFields = conversationIdentityFields(r, conversationMetadata);
    const taskLink = taskLinks[index]!;

    return [{
      id: r.id,
      kind: r.kind,
      title: agentName ?? conversationDisplayTitle(r, taskLink),
      ...identityFields,
      participantIds: participants,
      agentId,
      agentName,
      harness,
      model,
      reasoningEffort,
      transport,
      sessionId,
      harnessSessionId,
      harnessLogPath,
      currentBranch: branch,
      preview: preview ? preview.slice(0, 200) : null,
      messageCount: r.message_count,
      lastMessageAt: r.last_message_at,
      workspaceRoot,
      ...taskLink,
    }];
  });

  if (!dedupeLocalSessionDirects) {
    return summaries.sort((left, right) => {
      const leftTs = left.lastMessageAt ?? 0;
      const rightTs = right.lastMessageAt ?? 0;
      if (rightTs !== leftTs) {
        return rightTs - leftTs;
      }
      return right.messageCount - left.messageCount;
    }).slice(0, opts?.limit ?? summaries.length);
  }

  const deduped = new Map<string, MobileSessionSummary>();

  for (const summary of summaries) {
    if (
      summary.kind !== "direct"
      || !summary.agentId
      || !isLikelyLocalSessionAgentId(summary.agentId)
    ) {
      deduped.set(`id:${summary.id}`, summary);
      continue;
    }

    const key = `local-session-direct:${summary.agentId}`;
    const current = deduped.get(key);
    if (!current || shouldPreferSessionSummary(summary, current, summary.agentId)) {
      deduped.set(key, summary);
    }
  }

  return [...deduped.values()].sort((left, right) => {
    const leftTs = left.lastMessageAt ?? 0;
    const rightTs = right.lastMessageAt ?? 0;
    if (rightTs !== leftTs) {
      return rightTs - leftTs;
    }
    return right.messageCount - left.messageCount;
  }).slice(0, opts?.limit ?? deduped.size);
}

/**
 * Conversation ids that the session list shows. In the message walk it reads
 * `m.conversation_id`, not the joined `c.id`: a filter on the joined table
 * makes SQLite build a Bloom filter over every conversation first.
 */
function sessionConversationIdPredicate(id: string): string {
  return `((${id} LIKE 'chn-%' AND length(${id}) > 4)
        OR (substr(${id}, 1, 5) = 'chat_' AND length(${id}) > 5)
        OR (${id} LIKE 'c.%' AND length(${id}) > 2))`;
}

/** Messages walked per session asked for before the list falls back to ranking every session. */
const SESSION_RECENCY_WALK_FACTOR = 8;

/** The newest `?1` session messages in each epoch arm, newest first within each arm. */
export const SESSION_RECENT_MESSAGES_SQL = EPOCH_MS_ARMS.map((arm) => `SELECT conversation_id, ts FROM (
       SELECT m.conversation_id, ${sqlEpochArmMs("m.created_at", arm)} AS ts
       FROM messages m
       CROSS JOIN conversations c
       WHERE c.id = m.conversation_id
         AND ${sqlEpochArmRange("m.created_at", arm)}
         AND ${sessionConversationIdPredicate("m.conversation_id")}
       ORDER BY m.created_at DESC
       LIMIT ?1
     )`).join("\n     UNION ALL\n     ");

/**
 * Sessions whose recency can reach the walk's oldest time `?1`, beyond those
 * the walk saw: conversations created at or after it (which covers those
 * without messages), and conversations with a message at exactly that time
 * (ties). Every range seeks its raw column.
 */
export const SESSION_RECENCY_BOUNDARY_SQL = [
  ...EPOCH_MS_ARMS.map((arm) => `SELECT c.id
       FROM conversations c
       WHERE ${sqlEpochArmSince("c.created_at", arm, "?1")}
         AND ${sessionConversationIdPredicate("c.id")}`),
  ...EPOCH_MS_ARMS.map((arm) => `SELECT m.conversation_id AS id
       FROM messages m
       WHERE ${sqlEpochArmRange("m.created_at", arm)}
         AND ${arm === "ms" ? "m.created_at = ?1" : `${sqlEpochArmMs("m.created_at", arm)} = ?1`}`),
].join("\n     UNION ALL\n     ");

function sessionRecencyColumns(alias: string): string {
  return `${sqlTimestampMsExpression(`${alias}.created_at`)} AS created_at_ms,
       CAST((
         SELECT MAX(m.created_at) FROM messages m
         WHERE m.conversation_id = ${alias}.id AND ${sqlEpochArmRange("m.created_at", "ms")}
       ) AS INTEGER) AS last_ms,
       (
         SELECT ${sqlEpochArmMs("MAX(m.created_at)", "seconds")} FROM messages m
         WHERE m.conversation_id = ${alias}.id AND ${sqlEpochArmRange("m.created_at", "seconds")}
       ) AS last_seconds_ms`;
}

/** Exact count and recency for a page of session conversations. */
export const SESSION_PAGE_STATS_SQL = `SELECT
       c.id,
       c.kind,
       c.title,
       c.metadata_json,
       ${sessionRecencyColumns("c")},
       (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
     FROM json_each(?1) j
     CROSS JOIN conversations c
     WHERE c.id = j.value
       AND ${sessionConversationIdPredicate("c.id")}
     LIMIT ?2`;

/**
 * Fallback for a store whose newest messages span fewer sessions than the
 * page: every session conversation with its recency, two index seeks each.
 * It reads the conversations, not the whole message history.
 */
const SESSION_ALL_RECENCY_SQL = `SELECT c.id, ${sessionRecencyColumns("c")}
     FROM conversations c
     WHERE ${sessionConversationIdPredicate("c.id")}`;

type SessionRecencyRow = {
  id: string;
  created_at_ms: number | null;
  last_ms: number | null;
  last_seconds_ms: number | null;
};

function sessionLastMessageAt(row: SessionRecencyRow): number | null {
  if (row.last_ms === null) return row.last_seconds_ms;
  if (row.last_seconds_ms === null) return row.last_ms;
  return Math.max(row.last_ms, row.last_seconds_ms);
}

/** Newest activity first, then newest conversation, then id: the session list order. */
function compareSessionRecency(left: SessionRecencyRow, right: SessionRecencyRow): number {
  const leftKey = sessionLastMessageAt(left) ?? left.created_at_ms ?? 0;
  const rightKey = sessionLastMessageAt(right) ?? right.created_at_ms ?? 0;
  if (leftKey !== rightKey) return rightKey - leftKey;
  const leftCreated = left.created_at_ms ?? 0;
  const rightCreated = right.created_at_ms ?? 0;
  if (leftCreated !== rightCreated) return rightCreated - leftCreated;
  return compareText(left.id, right.id);
}

/**
 * The `limit` most recently active session conversations.
 *
 * The former read grouped every message in the store by conversation and
 * sorted every session. This one walks the newest messages instead: once the
 * newest `limit * 8` session messages cover `limit` sessions, any session
 * outside them is no more recent than the oldest of those messages, `τ`.
 * Adding the sessions created at or after `τ` and those with a message at
 * exactly `τ` gives every session that can rank in the page, so the page is
 * exact. Counts and recency are then read for those candidates only.
 */
export function querySessionConversationPage(limit: number): SessionConversationRow[] {
  const database = db();
  let candidateIds: string[] | null = null;
  if (limit > 0) {
    const walkSize = limit * SESSION_RECENCY_WALK_FACTOR;
    const recent = (database.prepare(SESSION_RECENT_MESSAGES_SQL).all(walkSize) as Array<{
      conversation_id: string;
      ts: number;
    }>).sort((left, right) => right.ts - left.ts);
    // Each arm is newest-first and holds at most `walkSize` rows, so the
    // first `walkSize` merged rows are the newest `walkSize` overall.
    const walked = recent.slice(0, walkSize);
    const seen = new Set(walked.map((row) => row.conversation_id));
    if (walked.length === walkSize && seen.size >= limit) {
      const boundary = walked[walkSize - 1]!.ts;
      const extra = database.prepare(SESSION_RECENCY_BOUNDARY_SQL).all(boundary) as Array<{ id: string }>;
      candidateIds = [...new Set([...seen, ...extra.map((row) => row.id)])];
    }
  }
  if (candidateIds === null) {
    const ranked = (database.prepare(SESSION_ALL_RECENCY_SQL).all() as SessionRecencyRow[])
      .sort(compareSessionRecency);
    candidateIds = (limit >= 0 ? ranked.slice(0, limit) : ranked).map((row) => row.id);
  }
  if (candidateIds.length === 0) return [];
  // One row per candidate id, at most.
  const page = (database.prepare(SESSION_PAGE_STATS_SQL).all(JSON.stringify(candidateIds), candidateIds.length) as Array<
    SessionRecencyRow & { kind: string; title: string; metadata_json: string | null; message_count: number }
  >).sort(compareSessionRecency);
  return (limit >= 0 ? page.slice(0, limit) : page).map((row) => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    metadata_json: row.metadata_json,
    message_count: row.message_count,
    last_message_at: sessionLastMessageAt(row),
  }));
}

export function querySessions(limit = 80): MobileSessionSummary[] {
  if (limit === 0) return [];
  return projectSessionConversationRows(querySessionConversationPage(limit), {
    dedupeLocalSessionDirects: true,
    limit: limit > 0 ? limit : undefined,
  });
}

function querySessionFallbackFromMessages(conversationId: string): MobileSessionSummary | null {
  // Qualified: the agent read joins agents and actors, which also have created_at.
  const messageCreatedAtExpression = sqlTimestampMsExpression("m.created_at");
  const stats = db().prepare(
    `SELECT
       COUNT(*) AS message_count,
       MAX(${messageCreatedAtExpression}) AS last_message_at
     FROM messages m
     WHERE m.conversation_id = ?`,
  ).get(conversationId) as { message_count: number; last_message_at: number | null } | null;
  if (!stats || stats.message_count <= 0) {
    return null;
  }

  const previewRow = db().prepare(
    `SELECT body
     FROM messages m
     WHERE m.conversation_id = ?
       AND ${transientBrokerWorkingStatusPredicate("m")}
     ORDER BY ${messageCreatedAtExpression} DESC
     LIMIT 1`,
  ).get(conversationId) as { body: string | null } | null;

  const agentRow = db().prepare(
    `SELECT
       m.actor_id AS agent_id,
       ac.display_name,
       ep.harness,
       ep.transport,
       ep.project_root,
       ep.session_id,
       ep.metadata_json AS endpoint_metadata_json
     FROM messages m
     JOIN agents a ON a.id = m.actor_id
     JOIN actors ac ON ac.id = a.id
     ${LATEST_AGENT_ENDPOINT_JOIN}
     WHERE m.conversation_id = ?
       AND m.actor_id != 'operator'
     ORDER BY ${messageCreatedAtExpression} DESC
     LIMIT 1`,
  ).get(conversationId) as {
    agent_id: string;
    display_name: string;
    harness: string | null;
    transport: string | null;
    project_root: string | null;
    session_id: string | null;
    endpoint_metadata_json: string | null;
  } | null;

  const endpointMetadata = parseMetadataJson(agentRow?.endpoint_metadata_json);
  const title = agentRow?.display_name?.trim() || conversationId;

  return {
    id: conversationId,
    kind: "direct",
    title,
    participantIds: ["operator", ...(agentRow?.agent_id ? [agentRow.agent_id] : [])],
    agentId: agentRow?.agent_id ?? null,
    agentName: agentRow?.display_name ?? null,
    harness: agentRow?.harness ?? null,
    model: metadataString(endpointMetadata, "observedModel")
      ?? metadataString(endpointMetadata, "model"),
    reasoningEffort: metadataString(endpointMetadata, "observedReasoningEffort")
      ?? metadataString(endpointMetadata, "reasoningEffort"),
    transport: agentRow?.transport ?? null,
    sessionId: resolveHarnessSessionId(
      agentRow?.transport ?? null,
      agentRow?.session_id ?? null,
      endpointMetadata,
    ),
    harnessSessionId: resolveHarnessSessionId(
      agentRow?.transport ?? null,
      agentRow?.session_id ?? null,
      endpointMetadata,
    ),
    harnessLogPath: agentRow?.agent_id
      ? resolveHarnessLogPath(agentRow.agent_id, agentRow.transport, agentRow.session_id, endpointMetadata)
      : null,
    currentBranch: metadataString(endpointMetadata, "branch"),
    preview: previewRow?.body?.trim() || null,
    messageCount: stats.message_count,
    lastMessageAt: stats.last_message_at,
    workspaceRoot: agentRow?.project_root ?? null,
    // No conversation record means no ask can reference it.
    workItemId: null,
    workItemTitle: null,
    currentTask: null,
  };
}

export function querySessionById(conversationId: string): MobileSessionSummary | null {
  if (!isOpaqueChannelId(conversationId)) {
    return null;
  }
  const messageCreatedAtExpression = sqlTimestampMsExpression("created_at");
  const readRow = (id: string) => db().prepare(
    `SELECT
       c.id,
       c.kind,
       c.title,
       c.metadata_json,
       COALESCE(ms.message_count, 0) AS message_count,
       ms.last_message_at
     FROM conversations c
     LEFT JOIN (
       SELECT conversation_id, COUNT(*) AS message_count, MAX(${messageCreatedAtExpression}) AS last_message_at
       FROM messages
       WHERE conversation_id = ?
       GROUP BY conversation_id
     ) ms ON ms.conversation_id = c.id
     WHERE c.id = ?
     LIMIT 1`,
  ).get(id, id) as SessionConversationRow | null;
  const row = readRow(conversationId);
  const existing = row
    ? projectSessionConversationRows([row], { dedupeLocalSessionDirects: false, limit: 1 })[0] ?? null
    : null;
  if (existing) {
    return existing;
  }

  return querySessionFallbackFromMessages(conversationId);
}

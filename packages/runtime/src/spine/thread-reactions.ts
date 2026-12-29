import type {
  CollaborationEvent,
  CollaborationRecord,
  ConversationDefinition,
  FlightRecord,
  MessageReactionRecord,
  MessageRecord,
  ThreadCollaborationEventSummary,
  ThreadCollaborationSummary,
  ThreadEventEnvelope,
  ThreadEventKind,
  ThreadEventNotification,
  ThreadMessageSummary,
  ThreadSnapshot,
} from "@openscout/protocol";
import { threadFlightSummary } from "../aux-payload-compaction.js";
import type {
  ControlPlaneSqliteDatabase,
  ControlPlaneSqliteTransactionalDatabase,
} from "../sqlite-adapter.js";
import { writeTimestampMs } from "../write-timestamp.js";
import type { SpineRecordObject } from "./types.js";

export type SpineThreadEventRow = {
  id: string;
  conversation_id: string;
  authority_node_id: string;
  seq: number;
  kind: ThreadEventKind;
  actor_id: string | null;
  ts: number;
  payload_json: string;
  notification_json: string | null;
};

type SpineThreadEventInsert = {
  id: string;
  conversation: ConversationDefinition;
  kind: ThreadEventKind;
  actorId?: string;
  ts: number;
  payload: ThreadEventEnvelope["payload"];
  storagePayload?: Record<string, unknown>;
  notification?: ThreadEventNotification;
};

export type SpineThreadEventHydrators = {
  readMessages: (ids: readonly string[]) => Map<string, MessageRecord>;
  readFlights: (ids: readonly string[]) => Map<string, FlightRecord>;
  readCollaborationRecords?: (ids: readonly string[]) => Map<string, CollaborationRecord>;
  readCollaborationEvents?: (ids: readonly string[]) => Map<string, CollaborationEvent>;
};

export type SpineReactionLookup = {
  getMessage: (messageId: string) => MessageRecord | undefined;
  getConversation: (conversationId: string) => ConversationDefinition | undefined;
  hasActor: (actorId: string) => boolean;
};

function summarizeText(value: string, maxLength = 120): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function threadModeForConversation(conversation: ConversationDefinition): "summary" | "shared" {
  return conversation.shareMode === "summary" ? "summary" : "shared";
}

export function buildSpineThreadMessageSummary(message: MessageRecord): ThreadMessageSummary {
  return {
    id: message.id,
    actorId: message.actorId,
    class: message.class,
    replyToMessageId: message.replyToMessageId,
    threadConversationId: message.threadConversationId,
    mentionActorIds: (message.mentions ?? []).map((mention) => mention.actorId),
    createdAt: message.createdAt,
    summary: summarizeText(message.body),
  };
}

function buildMessageThreadNotification(
  message: MessageRecord,
  replyToActorId: string | undefined,
): ThreadEventNotification | undefined {
  const mentionActorIds = [...new Set(
    (message.mentions ?? [])
      .map((mention) => mention.actorId)
      .filter((actorId) => actorId && actorId !== message.actorId),
  )];
  if (mentionActorIds.length > 0) {
    return {
      tier: "badge",
      targetActorIds: mentionActorIds,
      reason: "mention",
      summary: summarizeText(message.body, 80),
    };
  }
  if (!replyToActorId || replyToActorId === message.actorId) return undefined;
  return {
    tier: "badge",
    targetActorIds: [replyToActorId],
    reason: "thread_reply",
    summary: summarizeText(message.body, 80),
  };
}

function buildFlightThreadNotification(flight: FlightRecord): ThreadEventNotification | undefined {
  if (flight.state === "completed") {
    return {
      tier: "badge",
      targetActorIds: [flight.requesterId],
      reason: "flight_completed",
      summary: summarizeText(flight.summary ?? `${flight.targetAgentId} completed`, 80),
    };
  }
  if (flight.state === "failed") {
    return {
      tier: "interrupt",
      targetActorIds: [flight.requesterId],
      reason: "flight_failed",
      summary: summarizeText(flight.error ?? flight.summary ?? `${flight.targetAgentId} failed`, 80),
    };
  }
  return undefined;
}

export function hydrateSpineThreadEventRows(
  rows: readonly SpineThreadEventRow[],
  hydrators: SpineThreadEventHydrators,
): ThreadEventEnvelope[] {
  if (rows.length === 0) return [];
  const parsedPayloads = rows.map((row) => parseJson<Record<string, unknown>>(row.payload_json, {}));

  const messageIds = new Set<string>();
  const flightIds = new Set<string>();
  const collaborationRecordIds = new Set<string>();
  const collaborationEventIds = new Set<string>();

  for (const raw of parsedPayloads) {
    const ref = raw.$ref;
    if (ref === "message" && typeof (raw.message as { id?: unknown } | undefined)?.id === "string") {
      messageIds.add((raw.message as { id: string }).id);
    } else if (ref === "flight" && typeof (raw.flight as { id?: unknown } | undefined)?.id === "string") {
      flightIds.add((raw.flight as { id: string }).id);
    } else if (ref === "collaboration_record" && typeof (raw.record as { id?: unknown } | undefined)?.id === "string") {
      collaborationRecordIds.add((raw.record as { id: string }).id);
    } else if (ref === "collaboration_event" && typeof (raw.event as { id?: unknown } | undefined)?.id === "string") {
      collaborationEventIds.add((raw.event as { id: string }).id);
    }
  }

  const messages = messageIds.size > 0 ? hydrators.readMessages([...messageIds]) : new Map<string, MessageRecord>();
  const flights = flightIds.size > 0 ? hydrators.readFlights([...flightIds]) : new Map<string, FlightRecord>();
  const collabRecords = collaborationRecordIds.size > 0 && hydrators.readCollaborationRecords
    ? hydrators.readCollaborationRecords([...collaborationRecordIds])
    : new Map<string, CollaborationRecord>();
  const collabEvents = collaborationEventIds.size > 0 && hydrators.readCollaborationEvents
    ? hydrators.readCollaborationEvents([...collaborationEventIds])
    : new Map<string, CollaborationEvent>();

  return rows.map((row, index) => {
    const raw = parsedPayloads[index]!;
    let payload: ThreadEventEnvelope["payload"];
    const ref = raw.$ref;
    if (ref === "message") {
      const id = (raw.message as { id?: string } | undefined)?.id;
      const hydrated = id ? messages.get(id) : undefined;
      payload = { message: hydrated ?? (raw.message as MessageRecord) } as ThreadEventEnvelope["payload"];
    } else if (ref === "flight") {
      const id = (raw.flight as { id?: string } | undefined)?.id;
      const hydrated = id ? flights.get(id) : undefined;
      payload = { flight: hydrated ?? (raw.flight as FlightRecord) } as ThreadEventEnvelope["payload"];
    } else if (ref === "collaboration_record") {
      const id = (raw.record as { id?: string } | undefined)?.id;
      const hydrated = id ? collabRecords.get(id) : undefined;
      payload = { record: hydrated ?? (raw.record as CollaborationRecord) } as ThreadEventEnvelope["payload"];
    } else if (ref === "collaboration_event") {
      const id = (raw.event as { id?: string } | undefined)?.id;
      const hydrated = id ? collabEvents.get(id) : undefined;
      payload = { event: hydrated ?? (raw.event as CollaborationEvent) } as ThreadEventEnvelope["payload"];
    } else {
      payload = raw as ThreadEventEnvelope["payload"];
    }
    return {
      id: row.id,
      conversationId: row.conversation_id,
      authorityNodeId: row.authority_node_id,
      seq: row.seq,
      kind: row.kind,
      actorId: row.actor_id ?? undefined,
      ts: row.ts,
      payload,
      notification: parseJson<ThreadEventNotification | undefined>(row.notification_json, undefined),
    };
  });
}

function appendSpineThreadEvent(
  db: ControlPlaneSqliteDatabase,
  input: SpineThreadEventInsert,
  seedSeqFloor: number,
  hydrators: SpineThreadEventHydrators,
): ThreadEventEnvelope {
  const existing = db.query<SpineThreadEventRow>(
    "SELECT id, conversation_id, authority_node_id, seq, kind, actor_id, ts, payload_json, notification_json FROM thread_event WHERE id = ?1 LIMIT 1",
  ).get(input.id);
  if (existing) {
    return hydrateSpineThreadEventRows([existing], hydrators)[0]!;
  }

  const maxRow = db.query<{ max_seq: number | null }>(
    "SELECT MAX(seq) AS max_seq FROM thread_event WHERE conversation_id = ?1",
  ).get(input.conversation.id);
  const baseSeq = maxRow?.max_seq != null ? maxRow.max_seq : Math.max(0, Math.floor(seedSeqFloor));
  const seq = baseSeq + 1;
  const ts = writeTimestampMs(input.ts);

  db.query(
    `INSERT INTO thread_event (
      id, conversation_id, authority_node_id, seq, kind, actor_id, ts, payload_json, notification_json
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  ).run(
    input.id,
    input.conversation.id,
    input.conversation.authorityNodeId,
    seq,
    input.kind,
    input.actorId ?? null,
    ts,
    JSON.stringify(input.storagePayload ?? input.payload),
    input.notification === undefined ? null : JSON.stringify(input.notification),
  );

  return {
    id: input.id,
    conversationId: input.conversation.id,
    authorityNodeId: input.conversation.authorityNodeId,
    seq,
    kind: input.kind,
    actorId: input.actorId,
    ts,
    payload: input.payload,
    notification: input.notification,
  };
}

export function recordSpineMessageThreadEvent(
  db: ControlPlaneSqliteDatabase,
  message: MessageRecord,
  conversation: ConversationDefinition,
  replyToActorId: string | undefined,
  seedSeqFloor: number,
  hydrators: SpineThreadEventHydrators,
): ThreadEventEnvelope {
  const isSummary = threadModeForConversation(conversation) === "summary";
  const payload: ThreadEventEnvelope["payload"] = isSummary
    ? { message: buildSpineThreadMessageSummary(message) }
    : { message };
  return appendSpineThreadEvent(
    db,
    {
      id: `thread-event:message:${message.id}:${message.createdAt}`,
      conversation,
      kind: "message.posted",
      actorId: message.actorId,
      ts: message.createdAt,
      payload,
      storagePayload: isSummary ? undefined : { $ref: "message", message: { id: message.id } },
      notification: buildMessageThreadNotification(message, replyToActorId),
    },
    seedSeqFloor,
    hydrators,
  );
}

export function recordSpineFlightThreadEvent(
  db: ControlPlaneSqliteDatabase,
  flight: FlightRecord,
  conversation: ConversationDefinition,
  seedSeqFloor: number,
  hydrators: SpineThreadEventHydrators,
): ThreadEventEnvelope {
  const isSummary = threadModeForConversation(conversation) === "summary";
  const payload: ThreadEventEnvelope["payload"] = isSummary
    ? { flight: threadFlightSummary(flight) }
    : { flight };
  const ts = flight.completedAt ?? flight.startedAt ?? Date.now();
  return appendSpineThreadEvent(
    db,
    {
      id: `thread-event:flight:${flight.id}:${flight.state}:${ts}`,
      conversation,
      kind: "flight.updated",
      actorId: flight.requesterId,
      ts,
      payload,
      storagePayload: isSummary ? undefined : { $ref: "flight", flight: threadFlightSummary(flight) },
      notification: buildFlightThreadNotification(flight),
    },
    seedSeqFloor,
    hydrators,
  );
}

function buildCollaborationThreadSummary(record: CollaborationRecord): ThreadCollaborationSummary {
  return {
    id: record.id,
    kind: record.kind,
    state: record.state,
    acceptanceState: record.acceptanceState,
    title: record.title,
    summary: record.summary,
    ownerId: record.ownerId,
    nextMoveOwnerId: record.nextMoveOwnerId,
    updatedAt: record.updatedAt,
  };
}

function buildCollaborationEventThreadSummary(event: CollaborationEvent): ThreadCollaborationEventSummary {
  return {
    id: event.id,
    recordId: event.recordId,
    recordKind: event.recordKind,
    kind: event.kind,
    actorId: event.actorId,
    at: event.at,
    summary: event.summary,
  };
}

function buildCollaborationThreadNotification(record: CollaborationRecord): ThreadEventNotification | undefined {
  if (!record.nextMoveOwnerId || record.nextMoveOwnerId === record.createdById) {
    return undefined;
  }
  return {
    tier: "badge",
    targetActorIds: [record.nextMoveOwnerId],
    reason: "next_move",
    summary: summarizeText(record.summary ?? record.title, 80),
  };
}

export function recordSpineCollaborationRecordThreadEvent(
  db: ControlPlaneSqliteDatabase,
  record: CollaborationRecord,
  conversation: ConversationDefinition,
  seedSeqFloor: number,
  hydrators: SpineThreadEventHydrators,
): ThreadEventEnvelope {
  const isSummary = threadModeForConversation(conversation) === "summary";
  const summary = buildCollaborationThreadSummary(record);
  const payload: ThreadEventEnvelope["payload"] = isSummary
    ? { record: summary }
    : { record };
  return appendSpineThreadEvent(
    db,
    {
      id: `thread-event:collaboration:${record.id}:${record.updatedAt}`,
      conversation,
      kind: "collaboration.upserted",
      actorId: record.createdById,
      ts: record.updatedAt,
      payload,
      storagePayload: isSummary
        ? undefined
        : { $ref: "collaboration_record", record: summary },
      notification: buildCollaborationThreadNotification(record),
    },
    seedSeqFloor,
    hydrators,
  );
}

export function recordSpineCollaborationEventThreadEvent(
  db: ControlPlaneSqliteDatabase,
  event: CollaborationEvent,
  conversation: ConversationDefinition,
  seedSeqFloor: number,
  hydrators: SpineThreadEventHydrators,
): ThreadEventEnvelope {
  const isSummary = threadModeForConversation(conversation) === "summary";
  const summary = buildCollaborationEventThreadSummary(event);
  const payload: ThreadEventEnvelope["payload"] = isSummary
    ? { event: summary }
    : { event };
  return appendSpineThreadEvent(
    db,
    {
      id: `thread-event:collaboration-event:${event.id}:${event.at}`,
      conversation,
      kind: "collaboration.event.appended",
      actorId: event.actorId,
      ts: event.at,
      payload,
      storagePayload: isSummary
        ? undefined
        : { $ref: "collaboration_event", event: summary },
      notification: undefined,
    },
    seedSeqFloor,
    hydrators,
  );
}

export function mirrorAuxThreadEventToSpine(
  db: ControlPlaneSqliteDatabase,
  event: ThreadEventEnvelope,
  seedSeqFloor: number,
  hydrators: SpineThreadEventHydrators,
): ThreadEventEnvelope {
  const existing = db.query<SpineThreadEventRow>(
    "SELECT id, conversation_id, authority_node_id, seq, kind, actor_id, ts, payload_json, notification_json FROM thread_event WHERE id = ?1 LIMIT 1",
  ).get(event.id);
  if (existing) {
    return hydrateSpineThreadEventRows([existing], hydrators)[0]!;
  }

  const maxRow = db.query<{ max_seq: number | null }>(
    "SELECT MAX(seq) AS max_seq FROM thread_event WHERE conversation_id = ?1",
  ).get(event.conversationId);
  const baseSeq = maxRow?.max_seq != null ? maxRow.max_seq : Math.max(0, Math.floor(seedSeqFloor));
  const seq = Math.max(baseSeq + 1, event.seq);
  const ts = writeTimestampMs(event.ts);

  db.query(
    `INSERT INTO thread_event (
      id, conversation_id, authority_node_id, seq, kind, actor_id, ts, payload_json, notification_json
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  ).run(
    event.id,
    event.conversationId,
    event.authorityNodeId,
    seq,
    event.kind,
    event.actorId ?? null,
    ts,
    JSON.stringify(event.payload),
    event.notification === undefined ? null : JSON.stringify(event.notification),
  );

  return {
    ...event,
    seq,
    ts,
  };
}

export function oldestSpineThreadSeq(db: ControlPlaneSqliteDatabase, conversationId: string): number {
  const row = db.query<{ seq: number }>(
    "SELECT seq FROM thread_event WHERE conversation_id = ?1 ORDER BY seq ASC LIMIT 1",
  ).get(conversationId);
  return row?.seq ?? 0;
}

export function latestSpineThreadSeq(db: ControlPlaneSqliteDatabase, conversationId: string): number {
  const row = db.query<{ max_seq: number | null }>(
    "SELECT MAX(seq) AS max_seq FROM thread_event WHERE conversation_id = ?1",
  ).get(conversationId);
  return row?.max_seq ?? 0;
}

export function readSpineThreadEventRows(
  db: ControlPlaneSqliteDatabase,
  options: { conversationId: string; afterSeq?: number; limit?: number },
): SpineThreadEventRow[] {
  return db.query<SpineThreadEventRow>(
    `SELECT id, conversation_id, authority_node_id, seq, kind, actor_id, ts, payload_json, notification_json
     FROM thread_event
     WHERE conversation_id = ?1 AND seq > ?2
     ORDER BY seq ASC
     LIMIT ?3`,
  ).all(options.conversationId, options.afterSeq ?? 0, options.limit ?? 500);
}

export function listSpineThreadEvents(
  db: ControlPlaneSqliteDatabase,
  options: { conversationId: string; afterSeq?: number; limit?: number },
  hydrators: SpineThreadEventHydrators,
): ThreadEventEnvelope[] {
  return hydrateSpineThreadEventRows(readSpineThreadEventRows(db, options), hydrators);
}

const PRUNE_SPINE_THREAD_EVENTS_SQL = `SELECT t.id,
         t.seq < (SELECT MAX(t2.seq) FROM thread_event t2 WHERE t2.conversation_id = t.conversation_id) AS deletable
       FROM thread_event t INDEXED BY idx_thread_event_retention
       WHERE t.ts < ?1
       ORDER BY t.ts ASC, t.conversation_id ASC, t.seq ASC
       LIMIT ?2`;

/**
 * Prunes aged `thread_event` rows while always retaining the highest `seq` row
 * per conversation so `latestThreadSeq` and read-cursor frontiers never regress.
 */
export function pruneSpineThreadEvents(
  db: ControlPlaneSqliteDatabase,
  options: { cutoff: number; maxRows?: number },
): number {
  if (!Number.isFinite(options.cutoff) || options.cutoff <= 0) return 0;
  const maxRows = Math.max(1, Math.min(25_000, Math.floor(options.maxRows ?? 5_000)));
  const scan = db.query<{ id: string; deletable: number }>(PRUNE_SPINE_THREAD_EVENTS_SQL);
  const remove = db.query("DELETE FROM thread_event WHERE id = ?1");
  return (db as ControlPlaneSqliteTransactionalDatabase).transaction((): number => {
    const rows = scan.all(options.cutoff, maxRows * 4);
    let deleted = 0;
    for (const row of rows) {
      if (!row.deletable) continue;
      deleted += Number((remove.run(row.id) as { changes?: number } | undefined)?.changes ?? 0);
      if (deleted >= maxRows) break;
    }
    return deleted;
  })();
}

export function readSpineThreadSnapshotMessageRows(
  db: ControlPlaneSqliteDatabase,
  conversationId: string,
): SpineRecordObject[] {
  const rows = db.query<{ data_json: string }>(
    `SELECT data_json
     FROM message
     WHERE conversation_id = ?1
     ORDER BY created_at ASC, seq ASC`,
  ).all(conversationId);
  return rows.map((row) => JSON.parse(row.data_json) as SpineRecordObject);
}

export function formatSpineThreadSnapshotMessages(
  rows: readonly SpineRecordObject[],
  conversation: ConversationDefinition,
  hydrateMessageRow: (row: SpineRecordObject) => MessageRecord,
): ThreadSnapshot["messages"] {
  const isSummary = threadModeForConversation(conversation) === "summary";
  return rows.map((row) => {
    const message = hydrateMessageRow(row);
    return isSummary ? buildSpineThreadMessageSummary(message) : message;
  });
}

export function listSpineThreadSnapshotFlights(
  db: ControlPlaneSqliteDatabase,
  conversation: ConversationDefinition,
  parseFlight: (row: SpineRecordObject) => FlightRecord,
): ThreadSnapshot["activeFlights"] {
  const rows = db.query<{ data_json: string }>(
    `SELECT f.data_json
     FROM flight f
     JOIN invocation i ON i.id = f.invocation_id
     WHERE i.conversation_id = ?1
       AND f.state IN ('queued', 'waking', 'running', 'waiting')
     ORDER BY COALESCE(f.completed_at, f.started_at, 0) ASC`,
  ).all(conversation.id);
  const isSummary = threadModeForConversation(conversation) === "summary";
  return rows.map((row) => {
    const flight = parseFlight(JSON.parse(row.data_json) as SpineRecordObject);
    return isSummary ? threadFlightSummary(flight) : flight;
  });
}

function assertReactionMessageInChannel(
  lookup: SpineReactionLookup,
  channelId: string,
  messageId: string,
): void {
  const message = lookup.getMessage(messageId);
  if (!message) {
    throw Object.assign(new Error("message not found"), { status: 404, reason: "message_not_found" });
  }
  if (message.conversationId !== channelId) {
    const conversation = lookup.getConversation(message.conversationId);
    if (
      conversation?.kind !== "thread"
      || conversation.parentConversationId !== channelId
    ) {
      throw Object.assign(new Error("message is not in this channel"), {
        status: 404,
        reason: "wrong_channel",
      });
    }
  }
}

export function upsertSpineMessageReaction(
  db: ControlPlaneSqliteDatabase,
  lookup: SpineReactionLookup,
  input: {
    channelId: string;
    messageId: string;
    actorId: string;
    emoji: string;
    createdAt: number;
  },
): { replayed: boolean } {
  assertReactionMessageInChannel(lookup, input.channelId, input.messageId);
  if (!lookup.hasActor(input.actorId)) {
    throw Object.assign(new Error("actor not found"), { status: 404, reason: "actor_not_found" });
  }
  const result = db.query(
    `INSERT OR IGNORE INTO message_reaction (message_id, actor_id, emoji, created_at)
     VALUES (?1, ?2, ?3, ?4)`,
  ).run(input.messageId, input.actorId, input.emoji, writeTimestampMs(input.createdAt)) as { changes: number | bigint };
  return { replayed: Number(result.changes) === 0 };
}

export function removeSpineMessageReaction(
  db: ControlPlaneSqliteDatabase,
  lookup: SpineReactionLookup,
  input: {
    channelId: string;
    messageId: string;
    actorId: string;
    emoji: string;
  },
): { replayed: boolean; deleted: number } {
  assertReactionMessageInChannel(lookup, input.channelId, input.messageId);
  const result = db.query(
    `DELETE FROM message_reaction
     WHERE message_id = ?1 AND actor_id = ?2 AND emoji = ?3`,
  ).run(input.messageId, input.actorId, input.emoji) as { changes: number | bigint };
  const deleted = Number(result.changes);
  return { replayed: deleted === 0, deleted };
}

export function listSpineMessageReactions(
  db: ControlPlaneSqliteDatabase,
  channelId: string,
): MessageReactionRecord[] {
  const rows = db.query<{
    message_id: string;
    actor_id: string;
    emoji: string;
    created_at: number;
  }>(
    `SELECT r.message_id, r.actor_id, r.emoji, r.created_at
     FROM message_reaction r
     JOIN message m ON m.id = r.message_id
     WHERE m.conversation_id = ?1
        OR m.conversation_id IN (
          SELECT id FROM conversation
          WHERE json_extract(data_json, '$.parentConversationId') = ?1
        )
     ORDER BY r.created_at ASC, r.emoji ASC`,
  ).all(channelId);
  return rows.map((row) => ({
    messageId: row.message_id,
    actorId: row.actor_id,
    emoji: row.emoji,
    createdAt: row.created_at,
  }));
}

import {
  CHAT_SUMMARY_KINDS, epochMs, messageCoordinationKind, VERCEL_BOARD_ADAPTER_ID,
  type ChatSummary, type ChatSummaryKind, type ChatSummaryPage,
} from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import type { SpineReaderPool } from "../spine/reader.js";
import { readSpineHead } from "../spine/schema.js";

const WINDOW_MS = 24 * 60 * 60 * 1_000;
/** The window moves in whole minutes, so reads close together share one. */
const BUCKET_MS = 60_000;
const BATCH = 2_000;
/** Past this many changes since the last read, loading the window again is cheaper than following them. */
const MAX_CHANGES = 2_000;
/** The log also holds rows no chat reads. A read after a quiet spell must not walk them all to find a few. */
const MAX_LOG = 20_000;
/** Registrations of one page's counterparts. A page past it is refused rather than given a wrong title. */
const MAX_ENDPOINTS = 4_000;
const TOP = 2 ** 53;
/** `epochMs()` reads a smaller value as seconds. */
const SECONDS_BELOW = 1_000_000_000_000;
/** Endpoint metadata that says whether a registration counts and how fresh it is. */
export const ENDPOINT_FACTS = ["retiredFromFleet", "staleLocalRegistration", "lastSeenAt", "lastEnsuredAt", "lastStartedAt",
  "lastCompletedAt", "lastFailedAt", "startedAt"];

const MESSAGE_COLUMNS = "id, conversation_id, seq, actor_id, created_at, json_extract(data_json,'$.metadata') AS metadata";
const IDS = "(SELECT value FROM json_each(?1))";

/** Kept apart from their callers so the query-plan test reads the very same text. */
export const CHAT_SUMMARY_SQL = {
  window: `SELECT ${MESSAGE_COLUMNS} FROM message WHERE created_at >= ?1 AND created_at <= ?2 AND (created_at, id) < (?2, ?3)
    ORDER BY created_at DESC, id DESC LIMIT ?4`,
  changes: `SELECT coll, id FROM log WHERE seq > ?1 AND +coll IN ('conversation','message') ORDER BY seq LIMIT ?2`,
  messages: `SELECT ${MESSAGE_COLUMNS} FROM message WHERE id IN ${IDS}`,
  rooms: `SELECT id, kind, last_seq, json_extract(data_json,'$.metadata.source') AS source FROM conversation WHERE id IN ${IDS}`,
  quiet: `SELECT id, last_seq FROM conversation WHERE kind = ?1 AND last_seq <= ${TOP - 1} ORDER BY last_seq DESC, id DESC LIMIT ?2`,
  conversations: `SELECT id, kind, title, json_extract(data_json,'$.topic') AS topic,
    json_extract(data_json,'$.participantIds') AS participants FROM conversation WHERE id IN ${IDS}`,
  cursors: `SELECT conversation_id, last_read_at FROM member
    WHERE conversation_id IN ${IDS} AND actor_id IN (SELECT value FROM json_each(?2))`,
  bodies: `SELECT id, body_blob_sha256 AS sha, json_extract(data_json,'$.body') AS body FROM message WHERE id IN ${IDS}`,
  actors: `SELECT id, kind, json_extract(data_json,'$.displayName') AS name,
    json_type(data_json,'$.metadata.retiredFromFleet') = 'true' AS retired,
    json_type(data_json,'$.metadata.staleLocalRegistration') = 'true' AS stale FROM actor WHERE id IN ${IDS}`,
  endpoints: `SELECT id, actor_id, state, json_type(data_json,'$.preferred') = 'true' AS preferred,
    json_extract(data_json,'$.projectRoot') AS root, json_extract(data_json,'$.cwd') AS cwd,
    json_extract(data_json,'$.metadata') AS metadata FROM endpoint WHERE actor_id IN ${IDS} LIMIT ?2`,
};

type MessageRow = { id: string; conversation_id: string; seq: number; actor_id: string; created_at: number; metadata: string | null };
type Entry = { id: string; seq: number; at: number; actorId: string;
  /** Coordination traffic: always, or only in a board's own room. */
  hidden: boolean | "in_board_room" };
type Room = { id: string; kind?: string; lastSeq: number; board: boolean; entries: Map<string, Entry>;
  /** Visible entries, oldest first. Dropped when the room changes. */
  visible?: Entry[] };

export class ChatSummaryTooLarge extends Error {}

const newerFirst = (a: { lastSeq: number; id: string }, b: { lastSeq: number; id: string }) =>
  b.lastSeq - a.lastSeq || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

// Copy at most 140 UTF-16 units. A substring of a normalized multi-MiB
// message can otherwise keep the full backing string alive in the cache.
function preview(body: string): string {
  const units: number[] = [];
  let space = false;
  for (let i = 0; i < body.length && units.length < 140; i++) {
    if (/\s/.test(body[i]!)) {
      space = units.length > 0;
      continue;
    }
    if (space) units.push(32);
    if (units.length < 140) units.push(body.charCodeAt(i));
    space = false;
  }
  return String.fromCharCode(...units);
}

function visible(room: Room): Entry[] {
  return room.visible ??= [...room.entries.values()]
    .filter(entry => !(entry.hidden === "in_board_room" ? room.board : entry.hidden))
    .sort((a, b) => a.at - b.at || a.seq - b.seq);
}

/**
 * This host's chats, newest visible message first.
 *
 * Order, counts and which direct chats hold only coordination traffic need
 * every message of the last day. A read must not load those, so their headers
 * (no text) are loaded once per process, and each later read applies only the
 * chats and messages the Spine log names since the last one. It is a cache: a
 * gap in the log or a new store loads it again. The page itself is read by key.
 */
export class ChatSummaries {
  private store = "";
  private seq = 0;
  private since = 0;
  private readonly rooms = new Map<string, Room>();
  // Replacing a message or reloading the window creates a new Entry, even
  // for the same id. Never reuse previews across revisions or store epochs.
  private previews = new Map<Entry, string>();
  private readonly roomOf = new Map<string, string>();

  constructor(private readonly reader: SpineReaderPool) {}

  /** `readers` are the actor ids that are the person reading. */
  page(options: { now: number; limit: number; kind?: ChatSummaryKind; readers: readonly string[] }): ChatSummaryPage {
    return this.reader.readInternal(db => {
      this.refresh(db, Math.floor((options.now - WINDOW_MS) / BUCKET_MS) * BUCKET_MS);
      const kinds = options.kind ? [options.kind] : CHAT_SUMMARY_KINDS;
      return this.build(db, this.select(db, kinds, options.limit), options.readers);
    });
  }

  private refresh(db: ControlPlaneSqliteDatabase, since: number) {
    const head = readSpineHead(db);
    const store = `${head.storeId}:${head.storeEpoch}`;
    const known = store === this.store && since >= this.since && head.seq >= this.seq && this.seq >= head.minSeq;
    const changes = !known || head.seq - this.seq > MAX_LOG ? undefined
      : head.seq === this.seq ? []
      : db.query<{ coll: string; id: string }>(CHAT_SUMMARY_SQL.changes).all(this.seq, MAX_CHANGES + 1);
    // Until the window is whole again, a failed read must not leave part of it in use.
    this.store = "";
    if (!changes || changes.length > MAX_CHANGES) this.load(db, since);
    else {
      if (since > this.since) this.expire(since);
      if (changes.length) this.follow(db, since, changes);
    }
    this.store = store;
    this.seq = head.seq;
    this.since = since;
  }

  private load(db: ControlPlaneSqliteDatabase, since: number) {
    this.previews.clear();
    this.rooms.clear();
    this.roomOf.clear();
    for (const [from, to] of [[since, TOP], [since / 1_000, SECONDS_BELOW]] as const) {
      let at: number = to, id = "";
      for (;;) {
        const rows = db.query<MessageRow>(CHAT_SUMMARY_SQL.window).all(from, at, id, BATCH);
        for (const row of rows) this.add(row);
        if (rows.length < BATCH) break;
        ({ created_at: at, id } = rows.at(-1)!);
      }
    }
    this.describe(db, [...this.rooms.keys()]);
  }

  private follow(db: ControlPlaneSqliteDatabase, since: number, changes: { coll: string; id: string }[]) {
    const messages = [...new Set(changes.flatMap(c => c.coll === "message" ? c.id : []))];
    const stale = new Set(changes.flatMap(c => c.coll === "conversation" && this.rooms.has(c.id) ? c.id : []));
    for (const id of messages) this.remove(id);
    if (messages.length) {
      for (const row of db.query<MessageRow>(CHAT_SUMMARY_SQL.messages).all(JSON.stringify(messages))) {
        if ((epochMs(row.created_at) ?? 0) >= since) stale.add(this.add(row).id);
      }
    }
    if (stale.size) this.describe(db, [...stale]);
  }

  private add(row: MessageRow): Room {
    let room = this.rooms.get(row.conversation_id);
    if (!room) this.rooms.set(row.conversation_id, room = { id: row.conversation_id, lastSeq: 0, board: false, entries: new Map() });
    const metadata = row.metadata ? JSON.parse(row.metadata) as Record<string, unknown> : undefined;
    room.entries.set(row.id, { id: row.id, seq: row.seq, at: epochMs(row.created_at) ?? 0, actorId: row.actor_id,
      hidden: messageCoordinationKind(metadata, undefined) ? true
        : messageCoordinationKind(metadata, { source: VERCEL_BOARD_ADAPTER_ID }) ? "in_board_room" : false });
    room.visible = undefined;
    this.roomOf.set(row.id, room.id);
    return room;
  }

  private remove(id: string) {
    const room = this.rooms.get(this.roomOf.get(id) ?? "");
    if (!room) return;
    this.roomOf.delete(id);
    room.entries.delete(id);
    room.visible = undefined;
    if (!room.entries.size) this.rooms.delete(room.id);
  }

  private expire(since: number) {
    for (const room of this.rooms.values()) {
      for (const entry of room.entries.values()) if (entry.at < since) this.remove(entry.id);
    }
  }

  private describe(db: ControlPlaneSqliteDatabase, ids: string[]) {
    for (const id of ids) this.rooms.get(id)!.kind = undefined;
    for (const row of db.query<{ id: string; kind: string; last_seq: number; source: unknown }>(CHAT_SUMMARY_SQL.rooms).all(JSON.stringify(ids))) {
      Object.assign(this.rooms.get(row.id)!, { kind: row.kind, lastSeq: row.last_seq, board: row.source === VERCEL_BOARD_ADAPTER_ID, visible: undefined });
    }
  }

  /** The page's ids: chats with a visible message in the window, then the others by their last activity. */
  private select(db: ControlPlaneSqliteDatabase, kinds: readonly ChatSummaryKind[], limit: number): string[] {
    const active: Room[] = [];
    /** Not among the others: listed already, or a direct chat with coordination traffic only. */
    const listed = new Map<string, Set<string>>(kinds.map(kind => [kind, new Set()]));
    for (const room of this.rooms.values()) {
      const skip = listed.get(room.kind ?? "");
      if (!skip) continue;
      if (visible(room).length) active.push(room);
      else if (room.kind !== "direct") continue;
      skip.add(room.id);
    }
    active.sort((a, b) => visible(b).at(-1)!.at - visible(a).at(-1)!.at || newerFirst(a, b));
    const ids = active.slice(0, limit).map(room => room.id);
    const need = limit - ids.length;
    if (!need) return ids;
    const quiet = kinds.flatMap(kind => {
      const skip = listed.get(kind)!;
      return db.query<{ id: string; last_seq: number }>(CHAT_SUMMARY_SQL.quiet).all(kind, need + skip.size)
        .flatMap(row => skip.has(row.id) ? [] : { id: row.id, lastSeq: row.last_seq });
    });
    return [...ids, ...quiet.sort(newerFirst).slice(0, need).map(row => row.id)];
  }

  private build(db: ControlPlaneSqliteDatabase, ids: string[], readers: readonly string[]): ChatSummaryPage {
    const page: ChatSummaryPage = { schema: "scout.chat-summary/v1", since: this.since, items: [], actors: [], endpoints: [] };
    if (!ids.length) return page;
    const self = new Set(readers), list = JSON.stringify(ids);
    const chats = new Map(db.query<{ id: string; kind: ChatSummaryKind; title: string; topic: string | null; participants: string | null }>(
      CHAT_SUMMARY_SQL.conversations).all(list).map(row => [row.id, row]));

    const readAt = new Map<string, number>();
    for (const row of db.query<{ conversation_id: string; last_read_at: number }>(CHAT_SUMMARY_SQL.cursors).all(list, JSON.stringify(readers))) {
      readAt.set(row.conversation_id, Math.max(readAt.get(row.conversation_id) ?? 0, epochMs(row.last_read_at) ?? 0));
    }

    const last = new Map(ids.flatMap(id => {
      const room = this.rooms.get(id), entry = room && visible(room).at(-1);
      return entry ? [[id, entry] as const] : [];
    }));
    const missing = new Map<string, Entry>();
    const previews = new Map<Entry, string>();
    for (const entry of last.values()) {
      const cached = this.previews.get(entry);
      if (cached === undefined) missing.set(entry.id, entry);
      else previews.set(entry, cached);
    }
    if (missing.size) {
      const rows = db.query<{ id: string; sha: string | null; body: unknown }>(CHAT_SUMMARY_SQL.bodies)
        .all(JSON.stringify([...missing.keys()]));
      for (const row of rows) {
        const body = row.sha ? this.reader.blobs.readUtf8(row.sha) : row.body;
        if (typeof body === "string") previews.set(missing.get(row.id)!, preview(body));
      }
    }
    // Keep one ordinary page, not the union of pages visited over a day.
    this.previews = previews.size <= 100 ? previews : new Map();

    const actors = new Set<string>(), counterparts = new Set<string>();
    for (const id of ids) {
      const chat = chats.get(id);
      if (!chat) continue;
      const participantIds = chat.participants ? JSON.parse(chat.participants) as string[] : [];
      const entry = last.get(id), read = readAt.get(id), entries = entry ? visible(this.rooms.get(id)!) : [];
      let unreadCount = 0;
      for (let i = entries.length - 1; read !== undefined && i >= 0 && entries[i]!.at > read; i--) {
        if (!self.has(entries[i]!.actorId)) unreadCount++;
      }
      page.items.push({ id, kind: chat.kind, title: chat.title, topic: chat.topic, participantIds,
        last: entry ? { actorId: entry.actorId, at: entry.at, preview: previews.get(entry) ?? null } : null,
        messageCount: entries.length, unreadCount } satisfies ChatSummary);
      for (const actor of participantIds) actors.add(actor);
      if (entry) actors.add(entry.actorId);
      const counterpart = chat.kind === "direct" ? participantIds.find(actor => !self.has(actor)) : undefined;
      if (counterpart) counterparts.add(counterpart);
    }

    page.actors = db.query<{ id: string; kind: string; name: string | null; retired: number | null; stale: number | null }>(
      CHAT_SUMMARY_SQL.actors).all(JSON.stringify([...actors])).map(row => ({ id: row.id, kind: row.kind,
        ...(row.name === null ? {} : { displayName: row.name }),
        metadata: { ...(row.retired ? { retiredFromFleet: true as const } : {}), ...(row.stale ? { staleLocalRegistration: true as const } : {}) } }));
    const endpoints = db.query<{ id: string; actor_id: string; state: string; preferred: number | null; root: string | null; cwd: string | null; metadata: string | null }>(
      CHAT_SUMMARY_SQL.endpoints).all(JSON.stringify([...counterparts]), MAX_ENDPOINTS + 1);
    if (endpoints.length > MAX_ENDPOINTS) throw new ChatSummaryTooLarge();
    page.endpoints = endpoints.map(row => {
      const metadata = row.metadata ? JSON.parse(row.metadata) as Record<string, unknown> : {};
      return { id: row.id, agentId: row.actor_id, state: row.state,
        ...(row.preferred ? { preferred: true as const } : {}),
        ...(row.root === null ? {} : { projectRoot: row.root }), ...(row.cwd === null ? {} : { cwd: row.cwd }),
        metadata: Object.fromEntries(ENDPOINT_FACTS.flatMap(key => metadata[key] === undefined ? [] : [[key, metadata[key]]])) };
    });
    return page;
  }
}

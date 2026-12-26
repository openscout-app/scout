import {
  CHANNEL_NATURAL_KEY_METADATA, directChannelNaturalKey, epochMs, type AgentRosterItem, type AgentRosterPage,
} from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import { listEnvelopeBytes, type SpineReaderPool } from "../spine/reader.js";
import { SPINE_MAX_LIMIT, SPINE_MAX_PAGE_BYTES, type SpineHead } from "../spine/types.js";
import { readSpineHead } from "../spine/schema.js";
import { ENDPOINT_FACTS } from "./chat-summary.js";

const WINDOW_MS = 24 * 60 * 60 * 1_000;
/** The window moves in whole minutes, as the clients' own day of records does. */
const BUCKET_MS = 60_000;
/** End the page before a partial registration. */
const MAX_RELATED = 10_000;
const CHAT_COLUMNS = `id, kind, json_extract(data_json,'$.metadata.${CHANNEL_NATURAL_KEY_METADATA}') AS natural_key,
    json_extract(data_json,'$.participantIds') AS participants`;
/** `epochMs()` reads a smaller value as seconds. */
const SECONDS_BELOW = 1_000_000_000_000;
const METADATA = new Set([...ENDPOINT_FACTS, "externalSessionId"]);

const IDS = "(SELECT value FROM json_each(?1))";
/** The newest message since ?2, once among millisecond times and once among times stored as seconds. */
const newestMessage = (column: string) => `
    (SELECT created_at FROM message WHERE ${column} = page.value AND created_at >= ?2 AND created_at >= ${SECONDS_BELOW}
      ORDER BY created_at DESC LIMIT 1) AS ms,
    (SELECT created_at FROM message WHERE ${column} = page.value AND created_at >= ?2 / 1000.0 AND created_at < ${SECONDS_BELOW}
      ORDER BY created_at DESC LIMIT 1) AS s
  FROM json_each(?1) AS page`;
const inMs = (column: string) => `MAX(CASE WHEN ${column} < ${SECONDS_BELOW} THEN ${column} * 1000 ELSE ${column} END)`;

/** Kept apart from their callers so the query-plan test reads the very same text. */
export const AGENT_ROSTER_SQL = {
  flightSizes: `SELECT id, updated_at, length(CAST(data_json AS BLOB)) AS bytes FROM flight
    WHERE (updated_at, id) < (?1, ?2) ORDER BY updated_at DESC, id DESC LIMIT ?3`,
  chats: `SELECT ${CHAT_COLUMNS} FROM conversation WHERE id > ?1 ORDER BY id LIMIT ?2`,
  changes: `SELECT coll, id FROM log WHERE seq > ?1 AND +coll IN ('conversation','flight') ORDER BY seq LIMIT ?2`,
  changedChats: `SELECT ${CHAT_COLUMNS} FROM conversation WHERE id IN ${IDS}`,
  recency: `SELECT id, last_seq FROM conversation WHERE id IN ${IDS}`,
  agents: `SELECT id, json_extract(data_json,'$.displayName') AS name, json_extract(data_json,'$.selector') AS selector,
    json_extract(data_json,'$.defaultSelector') AS default_selector, json_extract(data_json,'$.wakePolicy') AS wake_policy,
    json_type(data_json,'$.metadata.retiredFromFleet') = 'true' AS retired,
    json_type(data_json,'$.metadata.staleLocalRegistration') = 'true' AS stale
    FROM actor WHERE kind = 'agent' AND id > ?1 ORDER BY id LIMIT ?2`,
  endpoints: `SELECT id, actor_id, state, transport, json_type(data_json,'$.preferred') = 'true' AS preferred,
    json_extract(data_json,'$.harness') AS harness, json_extract(data_json,'$.sessionId') AS session_id,
    json_extract(data_json,'$.projectRoot') AS root, json_extract(data_json,'$.cwd') AS cwd,
    json_extract(data_json,'$.metadata') AS metadata FROM endpoint WHERE actor_id IN ${IDS} ORDER BY actor_id, id LIMIT ?2`,
  flights: `SELECT target_actor_id, MAX(state IN ('queued','waking','running','waiting')) AS working,
    ${inMs("started_at")} AS started, ${inMs("completed_at")} AS completed
    FROM flight WHERE target_actor_id IN ${IDS} AND (updated_at, id) >= (?2, ?3) GROUP BY target_actor_id`,
  authored: `SELECT page.value AS id, ${newestMessage("actor_id")}`,
  /** Chats whose id is the agent's own. */
  named: `SELECT id FROM conversation WHERE id IN ${IDS}`,
  moved: `SELECT page.value AS id, ${newestMessage("conversation_id")}`,
};

type AgentRow = { id: string; name: string; selector: string | null; default_selector: string | null; wake_policy: string | null;
  retired: number | null; stale: number | null };
type EndpointRow = { id: string; actor_id: string; state: string; transport: string; preferred: number | null; harness: string | null;
  session_id: string | null; root: string | null; cwd: string | null; metadata: string | null };
type FlightRow = { target_actor_id: string; working: number; started: number | null; completed: number | null };
type NewestRow = { id: string; ms: number | null; s: number | null };
/** Where a page starts. The windows travel with it, so every page of one roster uses the same ones. */
type Position = { after: string; since: number; flight: [number, string] };

/** One agent alone has more registrations than a page reads. */
export class AgentRosterTooLarge extends Error {}
export class AgentRosterCursorError extends Error {}

function decode(cursor: string): Position {
  let value: unknown;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString()); } catch { /* refused below */ }
  if (!Array.isArray(value) || value.length !== 4 || typeof value[0] !== "string" || !value[0]
      || !Number.isSafeInteger(value[1]) || !Number.isSafeInteger(value[2]) || typeof value[3] !== "string") {
    throw new AgentRosterCursorError();
  }
  return { after: value[0], since: value[1], flight: [value[2], value[3]] };
}

const newest = (...times: (number | null | undefined)[]) =>
  times.reduce<number | null>((latest, time) => Math.max(latest ?? 0, epochMs(time) ?? 0) || null, null);

/**
 * One page of agents and what a roster row says about each.
 *
 * After indexing chat addresses and locating the flight boundary, the hot
 * path looks up only the agents on the page. Message bodies and flight
 * outputs stay in the store.
 */
export function readAgentRoster(reader: SpineReaderPool, options: {
  now: number; limit: number; cursor?: string; maxRelated?: number;
}): AgentRosterPage {
  const maxRelated = options.maxRelated ?? MAX_RELATED;
  const position = options.cursor === undefined ? undefined : decode(options.cursor);
  return reader.readInternal(db => {
    const head = readSpineHead(db);
    const index = indexes.get(reader) ?? new RosterIndex();
    indexes.set(reader, index);
    index.refresh(db, head);
    const at = position ?? index.firstPosition(db, options.now);
    let agents = db.query<AgentRow>(AGENT_ROSTER_SQL.agents).all(at.after, options.limit + 1);
    let more = agents.length > options.limit;
    if (more) agents.pop();

    const rows = agents.length ? db.query<EndpointRow>(AGENT_ROSTER_SQL.endpoints)
      .all(JSON.stringify(agents.map(agent => agent.id)), maxRelated + 1) : [];
    if (rows.length > maxRelated) {
      const complete = agents.findIndex(agent => agent.id === rows.at(-1)!.actor_id);
      if (complete < 1) throw new AgentRosterTooLarge();
      agents = agents.slice(0, complete);
      more = true;
    }
    const endpoints = group(rows);

    const ids = JSON.stringify(agents.map(agent => agent.id));
    const flights = new Map(db.query<FlightRow>(AGENT_ROSTER_SQL.flights).all(ids, ...at.flight).map(row => [row.target_actor_id, row]));
    const authored = new Map(db.query<NewestRow>(AGENT_ROSTER_SQL.authored).all(ids, at.since).map(row => [row.id, newest(row.ms, row.s)]));
    const chats = index.chooseChats(db, agents.map(agent => agent.id), at.since, maxRelated);

    const items = agents.map((row): AgentRosterItem => {
      const flight = flights.get(row.id);
      return {
        agent: { id: row.id, displayName: row.name, selector: row.selector, defaultSelector: row.default_selector, wakePolicy: row.wake_policy,
          metadata: { ...(row.retired ? { retiredFromFleet: true as const } : {}), ...(row.stale ? { staleLocalRegistration: true as const } : {}) } },
        endpoints: (endpoints.get(row.id) ?? []).map(endpointFacts),
        working: Boolean(flight?.working),
        lastFlightAt: newest(flight?.started, flight?.completed),
        lastMessageAt: authored.get(row.id) ?? null,
        conversationId: chats.get(row.id) ?? null,
      };
    });
    return { schema: "scout.agent-roster/v1", nodeId: head.nodeId, items,
      next: more ? Buffer.from(JSON.stringify([agents.at(-1)!.id, at.since, ...at.flight])).toString("base64url") : null };
  });
}

function group<T extends { actor_id: string }>(rows: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const rowsOfAgent = groups.get(row.actor_id);
    if (rowsOfAgent) rowsOfAgent.push(row);
    else groups.set(row.actor_id, [row]);
  }
  return groups;
}

function endpointFacts(row: EndpointRow): AgentRosterItem["endpoints"][number] {
  const metadata = row.metadata ? JSON.parse(row.metadata) as Record<string, unknown> : {};
  return { id: row.id, agentId: row.actor_id, state: row.state, ...(row.preferred ? { preferred: true as const } : {}),
    harness: row.harness, transport: row.transport, sessionId: row.session_id, projectRoot: row.root, cwd: row.cwd,
    metadata: Object.fromEntries(Object.entries(metadata).filter(([key]) => METADATA.has(key))) };
}

/** The last flight the registry includes. A day ends at the end of the first
 * page that crossed it. Use the stored JSON byte counts, never the output. */
function flightBoundary(db: ControlPlaneSqliteDatabase, head: SpineHead, since: number): [number, string] {
  type Row = { id: string; updated_at: number; bytes: number };
  let before: [number, string] = [2 ** 53, ""];
  for (let page = 0; page < 1_000; page++) {
    const rows = db.query<Row>(AGENT_ROSTER_SQL.flightSizes).all(...before, SPINE_MAX_LIMIT + 1);
    const size = listEnvelopeBytes("flight", head);
    let total = 0;
    for (let i = 0; i < rows.length && i < SPINE_MAX_LIMIT; i++) {
      const row = rows[i]!;
      const next: [number, string] = [row.updated_at, row.id];
      const bytes = total + (i ? 1 : 0) + row.bytes;
      if (size(bytes, i + 1 < rows.length ? next : null) > SPINE_MAX_PAGE_BYTES) {
        if (!i) throw new AgentRosterTooLarge();
        break;
      }
      total = bytes;
      before = next;
      if (i + 1 === rows.length) return before;
    }
    if (!rows.length) return [0, ""];
    if ((epochMs(before[0]) ?? 0) < since) return before;
  }
  throw new Error("No end to the registry flight window");
}

type Chat = { id: string; kind: string; natural_key: unknown; participants: string | null };

/** The registry resolves chats by natural key and participants, even in older
 * stores where neither implies a member row. Index just those two fields, then
 * follow conversation edits. Read activity and tie order live for this page. */
class RosterIndex {
  private head?: SpineHead;
  private boundary?: { since: number; flight: [number, string] };
  private readonly byKey = new Map<string, Set<string>>();
  private readonly byParticipant = new Map<string, Set<string>>();
  private readonly links = new Map<string, Array<() => void>>();

  private add({ id, kind, natural_key, participants }: Chat) {
    const links: Array<() => void> = [];
    function link(index: Map<string, Set<string>>, key: string) {
      const chats = index.get(key) ?? new Set<string>();
      index.set(key, chats);
      chats.add(id);
      links.push(() => {
        chats.delete(id);
        if (!chats.size) index.delete(key);
      });
    }
    if (typeof natural_key === "string" && natural_key.trim()) link(this.byKey, natural_key.trim());
    if (kind !== "channel" && participants) {
      for (const actor of JSON.parse(participants) as string[]) link(this.byParticipant, actor);
    }
    this.links.set(id, links);
  }

  refresh(db: ControlPlaneSqliteDatabase, head: SpineHead) {
    const old = this.head;
    const known = old && old.storeId === head.storeId && old.storeEpoch === head.storeEpoch
      && old.seq >= head.minSeq && old.seq <= head.seq && head.seq - old.seq <= 4096;
    if (known && old.seq === head.seq) return;
    // Do not reuse a partially updated index on a failed read.
    this.head = undefined;
    if (!known) {
      this.boundary = undefined;
      this.byKey.clear();
      this.byParticipant.clear();
      this.links.clear();
      let after = "";
      for (;;) {
        const batch: Chat[] = db.query<Chat>(AGENT_ROSTER_SQL.chats).all(after, 500);
        for (const row of batch) this.add(row);
        if (batch.length < 500) break;
        after = batch.at(-1)!.id;
      }
    } else {
      const changed = new Set<string>();
      for (const row of db.query<{ coll: string; id: string }>(AGENT_ROSTER_SQL.changes).all(old.seq, 4096)) {
        if (row.coll === "flight") this.boundary = undefined;
        else changed.add(row.id);
      }
      if (changed.size) {
        for (const id of changed) {
          for (const unlink of this.links.get(id) ?? []) unlink();
          this.links.delete(id);
        }
        for (const row of db.query<Chat>(AGENT_ROSTER_SQL.changedChats).all(JSON.stringify([...changed]))) this.add(row);
      }
    }
    this.head = head;
  }

  firstPosition(db: ControlPlaneSqliteDatabase, now: number): Position {
    const since = Math.max(0, Math.floor((now - WINDOW_MS) / BUCKET_MS) * BUCKET_MS);
    if (this.boundary?.since !== since) this.boundary = { since, flight: flightBoundary(db, this.head!, since) };
    return { after: "", since, flight: this.boundary.flight };
  }

  chooseChats(db: ControlPlaneSqliteDatabase, ids: string[], since: number, maxRelated: number) {
    const chosen = new Map(db.query<{ id: string }>(AGENT_ROSTER_SQL.named).all(JSON.stringify(ids)).map(row => [row.id, row.id]));
    const undecided = new Map<string, { chats: Set<string>; direct: boolean }>();
    const candidates = new Set<string>();
    for (const id of ids) {
      if (chosen.has(id)) continue;
      const direct = this.byKey.get(directChannelNaturalKey(["operator", id]));
      const chats = direct?.size ? direct : this.byParticipant.get(id);
      if (!chats?.size) continue;
      if (chats.size === 1) chosen.set(id, chats.values().next().value!);
      else {
        for (const chat of chats) {
          candidates.add(chat);
          if (candidates.size > maxRelated) throw new AgentRosterTooLarge();
        }
        undecided.set(id, { chats, direct: Boolean(direct?.size) });
      }
    }
    if (!candidates.size) return chosen;
    const keys = JSON.stringify([...candidates]);
    const sequence = new Map(db.query<{ id: string; last_seq: number }>(AGENT_ROSTER_SQL.recency).all(keys).map(r => [r.id, r.last_seq]));
    const moved = new Map(db.query<NewestRow>(AGENT_ROSTER_SQL.moved).all(keys, since).map(r => [r.id, newest(r.ms, r.s) ?? 0]));
    for (const [id, { chats, direct }] of undecided) {
      // A direct key wins in conversation order. Participant matches use
      // newest activity first, then that same order for ties.
      const rank = (a: string, b: string) => (direct ? 0 : moved.get(b)! - moved.get(a)!)
        || sequence.get(b)! - sequence.get(a)! || (a < b ? 1 : a > b ? -1 : 0);
      chosen.set(id, [...chats].sort(rank)[0]!);
    }
    return chosen;
  }
}

const indexes = new WeakMap<SpineReaderPool, RosterIndex>();

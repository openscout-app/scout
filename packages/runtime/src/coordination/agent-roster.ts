import {
  CHANNEL_NATURAL_KEY_METADATA, directChannelNaturalKey, epochMs, type AgentRosterItem, type AgentRosterPage,
} from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import type { SpineReaderPool } from "../spine/reader.js";
import { readSpineHead } from "../spine/schema.js";
import { ENDPOINT_FACTS } from "./chat-summary.js";

const WINDOW_MS = 24 * 60 * 60 * 1_000;
/** The window moves in whole minutes, as the clients' own day of records does. */
const BUCKET_MS = 60_000;
/** The newest flights count whatever their age, so a quiet host still knows when its agents last worked. */
const MIN_FLIGHTS = 500;
/** Registrations, and memberships, one page reads. A page that needs more ends at an earlier agent. */
const MAX_RELATED = 10_000;
const TOP = 2 ** 53;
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
  flightsFrom: `SELECT MIN(updated_at) AS at FROM (SELECT updated_at FROM flight WHERE updated_at <= ${TOP}
    ORDER BY updated_at DESC, id DESC LIMIT ${MIN_FLIGHTS})`,
  agents: `SELECT id, json_extract(data_json,'$.displayName') AS name, json_extract(data_json,'$.selector') AS selector,
    json_extract(data_json,'$.defaultSelector') AS default_selector, json_extract(data_json,'$.wakePolicy') AS wake_policy,
    json_type(data_json,'$.metadata.retiredFromFleet') = 'true' AS retired,
    json_type(data_json,'$.metadata.staleLocalRegistration') = 'true' AS stale
    FROM actor WHERE kind = 'agent' AND id > ?1 ORDER BY id LIMIT ?2`,
  endpoints: `SELECT id, actor_id, state, transport, json_type(data_json,'$.preferred') = 'true' AS preferred,
    json_extract(data_json,'$.harness') AS harness, json_extract(data_json,'$.sessionId') AS session_id,
    json_extract(data_json,'$.projectRoot') AS root, json_extract(data_json,'$.cwd') AS cwd,
    json_extract(data_json,'$.metadata') AS metadata FROM endpoint WHERE actor_id IN ${IDS} ORDER BY actor_id, id LIMIT ?2`,
  memberships: `SELECT m.actor_id, c.id, c.last_seq, json_extract(c.data_json,'$.metadata.${CHANNEL_NATURAL_KEY_METADATA}') AS natural_key,
    c.kind <> 'channel' AND EXISTS (SELECT 1 FROM json_each(c.data_json,'$.participantIds') AS p WHERE p.value = m.actor_id) AS joined
    FROM member AS m CROSS JOIN conversation AS c ON c.id = m.conversation_id
    WHERE m.actor_id IN ${IDS} ORDER BY m.actor_id LIMIT ?2`,
  flights: `SELECT target_actor_id, MAX(state IN ('queued','waking','running','waiting')) AS working,
    ${inMs("started_at")} AS started, ${inMs("completed_at")} AS completed
    FROM flight WHERE target_actor_id IN ${IDS} AND updated_at >= ?2 GROUP BY target_actor_id`,
  authored: `SELECT page.value AS id, ${newestMessage("actor_id")}`,
  /** Chats whose id is the agent's own. */
  named: `SELECT id FROM conversation WHERE id IN ${IDS}`,
  moved: `SELECT page.value AS id, ${newestMessage("conversation_id")}`,
};

type AgentRow = { id: string; name: string; selector: string | null; default_selector: string | null; wake_policy: string | null;
  retired: number | null; stale: number | null };
type EndpointRow = { id: string; actor_id: string; state: string; transport: string; preferred: number | null; harness: string | null;
  session_id: string | null; root: string | null; cwd: string | null; metadata: string | null };
type MembershipRow = { actor_id: string; id: string; last_seq: number; natural_key: unknown; joined: number };
type FlightRow = { target_actor_id: string; working: number; started: number | null; completed: number | null };
type NewestRow = { id: string; ms: number | null; s: number | null };
/** Where a page starts. The windows travel with it, so every page of one roster uses the same ones. */
type Position = { after: string; since: number; flightsFrom: number };

/** One agent alone has more registrations or memberships than a page reads. */
export class AgentRosterTooLarge extends Error {}
export class AgentRosterCursorError extends Error {}

function decode(cursor: string): Position {
  let value: unknown;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString()); } catch { /* refused below */ }
  if (!Array.isArray(value) || value.length !== 3 || typeof value[0] !== "string" || !Number.isSafeInteger(value[1]) || !Number.isSafeInteger(value[2])) {
    throw new AgentRosterCursorError();
  }
  return { after: value[0], since: value[1], flightsFrom: value[2] };
}

const newest = (...times: (number | null | undefined)[]) =>
  times.reduce<number | null>((latest, time) => Math.max(latest ?? 0, epochMs(time) ?? 0) || null, null);

/** Newest chat first, as the conversation list orders them. */
const byRecency = (a: MembershipRow, b: MembershipRow) => b.last_seq - a.last_seq || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * One page of agents and what a roster row says about each.
 *
 * The page is picked by id and everything else is read by key, so a page costs
 * the same however many agents, messages and closed chats the store holds. No
 * message, flight output or other text is read.
 */
export function readAgentRoster(reader: SpineReaderPool, options: {
  now: number; limit: number; cursor?: string; maxRelated?: number;
}): AgentRosterPage {
  const maxRelated = options.maxRelated ?? MAX_RELATED;
  return reader.readInternal(db => {
    const at = options.cursor === undefined ? firstPosition(db, options.now) : decode(options.cursor);
    let agents = db.query<AgentRow>(AGENT_ROSTER_SQL.agents).all(at.after, options.limit + 1);
    let more = agents.length > options.limit;
    if (more) agents.pop();

    const related = <T extends { actor_id: string }>(sql: string): Map<string, T[]> => {
      const rows = agents.length ? db.query<T>(sql).all(JSON.stringify(agents.map(agent => agent.id)), maxRelated + 1) : [];
      if (rows.length > maxRelated) {
        // Rows are by agent, so only the last agent can be incomplete. It starts the next page.
        const complete = agents.findIndex(agent => agent.id === rows.at(-1)!.actor_id);
        if (complete < 1) throw new AgentRosterTooLarge();
        agents = agents.slice(0, complete);
        more = true;
      }
      return group(rows);
    };
    const endpoints = related<EndpointRow>(AGENT_ROSTER_SQL.endpoints);
    const memberships = related<MembershipRow>(AGENT_ROSTER_SQL.memberships);

    const ids = JSON.stringify(agents.map(agent => agent.id));
    const flights = new Map(db.query<FlightRow>(AGENT_ROSTER_SQL.flights).all(ids, at.flightsFrom).map(row => [row.target_actor_id, row]));
    const authored = new Map(db.query<NewestRow>(AGENT_ROSTER_SQL.authored).all(ids, at.since).map(row => [row.id, newest(row.ms, row.s)]));
    const chats = chooseChats(db, agents.map(agent => agent.id), memberships, at.since);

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
    return { schema: "scout.agent-roster/v1", nodeId: readSpineHead(db).nodeId, items,
      next: more ? Buffer.from(JSON.stringify([agents.at(-1)!.id, at.since, at.flightsFrom])).toString("base64url") : null };
  });
}

function firstPosition(db: ControlPlaneSqliteDatabase, now: number): Position {
  const since = Math.max(0, Math.floor((now - WINDOW_MS) / BUCKET_MS) * BUCKET_MS);
  const oldest = db.query<{ at: number | null }>(AGENT_ROSTER_SQL.flightsFrom).get()?.at;
  return { after: "", since, flightsFrom: Math.min(since, oldest ?? since) };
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

/**
 * The chat an operator opens for each agent: the one with the agent's own id,
 * then the operator's direct chat with it, then the chat it takes part in with
 * the newest message of the last day. Ties go to the chat listed first.
 */
function chooseChats(db: ControlPlaneSqliteDatabase, ids: string[], memberships: Map<string, MembershipRow[]>, since: number): Map<string, string> {
  const chosen = new Map(db.query<{ id: string }>(AGENT_ROSTER_SQL.named).all(JSON.stringify(ids)).map(row => [row.id, row.id]));
  const undecided = new Map<string, string[]>();
  for (const id of ids) {
    if (chosen.has(id)) continue;
    const rows = (memberships.get(id) ?? []).sort(byRecency);
    const key = directChannelNaturalKey(["operator", id]);
    const direct = rows.find(row => typeof row.natural_key === "string" && row.natural_key.trim() === key);
    const joined = direct ? [direct] : rows.filter(row => row.joined);
    if (joined.length === 1) chosen.set(id, joined[0]!.id);
    else if (joined.length) undecided.set(id, joined.map(row => row.id));
  }
  if (!undecided.size) return chosen;
  const candidates = JSON.stringify([...new Set([...undecided.values()].flat())]);
  const moved = new Map(db.query<NewestRow>(AGENT_ROSTER_SQL.moved).all(candidates, since).map(row => [row.id, newest(row.ms, row.s) ?? 0]));
  for (const [id, chats] of undecided) {
    chosen.set(id, chats.reduce((best, chat) => moved.get(chat)! > moved.get(best)! ? chat : best));
  }
  return chosen;
}

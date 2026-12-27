/**
 * SQL builders, predicate clauses, and shared activity helpers used by the
 * web server's direct reads. Lifted from db-queries.ts in SCO-031 Phase A.
 *
 * Domain-specific projections (e.g. `projectWorkItemRow`) live in their
 * domain files (e.g. `../work.ts`). Only cross-domain SQL plumbing and
 * row helpers belong here.
 */

import type { Database, Statement } from "bun:sqlite";
import type { AgentSummaryState } from "../../shared/api/common.ts";
import type { WebActivityItem } from "../../shared/api/web.ts";

import { db, spineDb } from "./db.ts";
import {
  EPOCH_MILLISECONDS_FLOOR,
  normalizeTimestampMs,
} from "./parse.ts";

export { EPOCH_MILLISECONDS_FLOOR } from "./parse.ts";

/* ── Internal-only SQL helper types ── */

export type SqlClause = string | null | undefined | false;

/* ── SQL clause builders ── */

export function sqlJoinClauses(clauses: SqlClause[], operator: "AND" | "OR" = "AND"): string {
  return clauses.filter((clause): clause is string => Boolean(clause)).join(` ${operator} `);
}

export function sqlWhereClause(clauses: SqlClause[], operator: "AND" | "OR" = "AND"): string {
  const joined = sqlJoinClauses(clauses, operator);
  return joined ? `WHERE ${joined}` : "";
}

/**
 * Prepare `sql`, whose `INDEXED BY ${indexName}` pins a read to its index, or
 * the same SQL without the hint while a lazily warmed broker has not installed
 * that index yet (mixed-version startup).
 */
export function prepareWithIndexHint(database: Database, sql: string, indexName: string): Statement {
  try {
    return database.prepare(sql);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes(indexName)) throw error;
    return database.prepare(sql.replaceAll(` INDEXED BY ${indexName}`, ""));
  }
}

export function sqlPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

export function sqlQuoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function sqlStringList(values: readonly string[]): string {
  return `(${values.map(sqlQuoteLiteral).join(",")})`;
}

export function sqlTimestampMsExpression(valueExpression: string): string {
  return `CASE
    WHEN ${valueExpression} IS NULL THEN NULL
    WHEN CAST(${valueExpression} AS REAL) < ${EPOCH_MILLISECONDS_FLOOR}
      THEN CAST(CAST(${valueExpression} AS REAL) * 1000 AS INTEGER)
    ELSE CAST(${valueExpression} AS INTEGER)
  END`;
}

export function sqlTimestampMsCoalesceExpression(valueExpression: string, fallback = "0"): string {
  return `COALESCE(${sqlTimestampMsExpression(valueExpression)}, ${fallback})`;
}

/* ── Epoch seek indexes ── */

/**
 * The NOT NULL timestamp columns the runtime indexes by epoch ms for range
 * seeks, and the index of each: `(<epoch ms> DESC, id)`.
 */
const EPOCH_SEEK_INDEXES = {
  messages: { column: "created_at", index: "idx_messages_epoch_seek_id" },
  delivery_attempts: { column: "created_at", index: "idx_delivery_attempts_epoch_seek_id" },
  scout_dispatches: { column: "dispatched_at", index: "idx_dispatches_epoch_seek_id" },
} as const;

/** A table's time in epoch ms, and the index that seeks and orders by it. */
export type EpochSeek = { ms: string; index: string };

/**
 * `table`'s timestamp normalized to epoch ms, written as its
 * `idx_*_epoch_seek_id` index stores it, so a range on it seeks and
 * `ORDER BY <ms> DESC, id` walks. The value is the one
 * `sqlTimestampMsExpression` gives, legacy seconds included; only the
 * `IS NULL` arm, which never fires on a NOT NULL column, is left out.
 */
export function sqlEpochSeek(table: keyof typeof EPOCH_SEEK_INDEXES, alias: string): EpochSeek {
  const { column, index } = EPOCH_SEEK_INDEXES[table];
  const value = `${alias}.${column}`;
  return {
    index,
    ms: `CASE
    WHEN CAST(${value} AS REAL) < ${EPOCH_MILLISECONDS_FLOOR}
      THEN CAST(CAST(${value} AS REAL) * 1000 AS INTEGER)
    ELSE CAST(${value} AS INTEGER)
  END`,
  };
}

/* ── Seekable epoch arms ──
 *
 * For columns without an epoch seek index. A filter or ORDER BY on
 * `sqlTimestampMsExpression` cannot range-seek: SQLite folds the `IS NULL` arm
 * out of the query on NOT NULL columns, and the folded form matches no index
 * that stores the arm. Splitting the column into two raw
 * ranges keeps the normalization exact and lets each range seek a plain
 * column index: values at or above the floor are already milliseconds, values
 * below it are legacy seconds. Every caller's column is NOT NULL, so the two
 * ranges cover every row.
 */

export const EPOCH_MS_ARMS = ["ms", "seconds"] as const;
export type EpochMsArm = typeof EPOCH_MS_ARMS[number];

/** The raw range of `column` that holds this arm's values. */
export function sqlEpochArmRange(column: string, arm: EpochMsArm): string {
  return arm === "ms"
    ? `${column} >= ${EPOCH_MILLISECONDS_FLOOR}`
    : `${column} < ${EPOCH_MILLISECONDS_FLOOR}`;
}

/** `column` in epoch milliseconds, within this arm's range. Matches `sqlTimestampMsExpression`. */
export function sqlEpochArmMs(column: string, arm: EpochMsArm): string {
  return arm === "ms"
    ? `CAST(${column} AS INTEGER)`
    : `CAST(CAST(${column} AS REAL) * 1000 AS INTEGER)`;
}

/**
 * This arm's range of `column`, at or after a millisecond bound. The
 * millisecond arm folds the floor into its one lower bound: given
 * `col >= floor AND col >= ?`, SQLite seeks only one of the two bounds and
 * may pick the constant, so a newest-first walk with an empty window would
 * read down through all history.
 */
export function sqlEpochArmSince(column: string, arm: EpochMsArm, placeholder = "?"): string {
  return arm === "ms"
    ? `${column} >= max(${placeholder}, ${EPOCH_MILLISECONDS_FLOOR})`
    : `${column} < ${EPOCH_MILLISECONDS_FLOOR} AND ${sqlEpochArmMs(column, arm)} >= ${placeholder}`;
}

/**
 * A comparison of `column` in milliseconds against one bound parameter.
 * Combine it with `sqlEpochArmRange` only for upper bounds and equality; for
 * a lower bound use `sqlEpochArmSince`. The
 * millisecond arm compares the raw column, so the bound narrows its range
 * seek; the seconds arm is already bounded by `column < floor`.
 */
export function sqlEpochArmCompare(column: string, arm: EpochMsArm, operator: ">=" | ">" | "<" | "<=" | "="): string {
  return arm === "ms"
    ? `${column} ${operator} ?`
    : `${sqlEpochArmMs(column, arm)} ${operator} ?`;
}

/**
 * For each element of `json_each(?1)`, the rows of `table` in one
 * conversation that hold its newest `created_at` passing `filter`, once per
 * epoch arm. Ties come back whole, so the caller picks the winner (newest
 * normalized time, then its own tie-break) from at most a few rows per
 * element. Each arm finds its newest time with one reverse walk of a
 * `(conversation_id, created_at)` index that stops at the first match, then
 * seeks the rows at that time: no sort and no per-element statement.
 *
 * Rows carry `request_key`, the element's index in the bound array.
 */
export function latestPerConversationArmsSql(options: {
  table: string;
  alias: string;
  /** Select list over `alias` (and `joins`), without `request_key`. */
  columns: string;
  /** The conversation id of the current element, such as `j.value`. */
  conversationIdExpression: string;
  /** Extra predicate over the given alias; it may read the element `j`. */
  filter?: (alias: string) => string;
  joins?: string;
}): string {
  const { alias } = options;
  const pick = `${alias}_pick`;
  const filter = (target: string): string => (options.filter ? ` AND ${options.filter(target)}` : "");
  return EPOCH_MS_ARMS.map((arm) => `SELECT j.key AS request_key, ${options.columns}
       FROM json_each(?1) j
       JOIN ${options.table} ${alias}
         ON ${alias}.conversation_id = ${options.conversationIdExpression}
        AND ${alias}.created_at = (
          SELECT ${pick}.created_at
          FROM ${options.table} ${pick}
          WHERE ${pick}.conversation_id = ${options.conversationIdExpression}
            AND ${sqlEpochArmRange(`${pick}.created_at`, arm)}${filter(pick)}
          ORDER BY ${pick}.created_at DESC
          LIMIT 1
        )${filter(alias)}
       ${options.joins ?? ""}`).join("\n       UNION ALL\n       ");
}

/** The newest row per request from `latestPerConversationArmsSql` rows: newest time, then the larger id. */
export function pickLatestPerRequest<T extends { request_key: number; created_at_ms: number | null }>(
  rows: readonly T[],
  id: (row: T) => string,
): Map<number, T> {
  const picked = new Map<number, T>();
  for (const row of rows) {
    const current = picked.get(row.request_key);
    if (
      !current
      || (row.created_at_ms ?? 0) > (current.created_at_ms ?? 0)
      || ((row.created_at_ms ?? 0) === (current.created_at_ms ?? 0) && id(row) > id(current))
    ) {
      picked.set(row.request_key, row);
    }
  }
  return picked;
}

/* ── Agent endpoint join + flight predicates ── */

/**
 * Each agent's latest endpoint by normalized `updated_at`. One covering MAX
 * seek per epoch arm on `idx_agent_endpoints_agent_updated_at` finds the raw
 * time of the newest endpoint in each arm; the larger of the two, compared in
 * milliseconds, is the latest time, and one equality seek reads its id. The
 * former subquery sorted every endpoint of the agent by the normalizing CASE
 * expression, which no index can serve. On a tie across arms the millisecond
 * row wins; within one time the index order decides, as the sort did.
 */
export function latestAgentEndpointIdSql(agentIdExpression: string): string {
  const arm = (alias: string, range: "ms" | "seconds") => `SELECT MAX(${alias}.updated_at) FROM agent_endpoints ${alias}
        WHERE ${alias}.agent_id = ${agentIdExpression} AND ${sqlEpochArmRange(`${alias}.updated_at`, range)}`;
  return `SELECT ep2.id
  FROM agent_endpoints ep2
  WHERE ep2.agent_id = ${agentIdExpression}
    AND ep2.updated_at = (
      SELECT CASE
        WHEN arms.ms IS NULL THEN arms.seconds
        WHEN arms.seconds IS NULL THEN arms.ms
        WHEN arms.ms >= ${sqlEpochArmMs("arms.seconds", "seconds")} THEN arms.ms
        ELSE arms.seconds
      END
      FROM (SELECT (${arm("ep3", "ms")}) AS ms, (${arm("ep4", "seconds")}) AS seconds) arms
    )
  LIMIT 1`;
}

export const LATEST_AGENT_ENDPOINT_JOIN = `LEFT JOIN agent_endpoints ep ON ep.id = (
  ${latestAgentEndpointIdSql("a.id")}
)`;

export type AgentFlightPhase = "in_turn" | "in_flight";

export const ACTIVE_FLIGHT_STATES = ["running", "waking", "waiting", "queued"] as const;

export const ACTIVE_FLIGHT_STATES_SQL = sqlStringList([...ACTIVE_FLIGHT_STATES]);

export function isExecutingFlightState(state: string | null): boolean {
  return state === "running";
}

export function isActiveFlightState(state: string | null): boolean {
  return state === "running"
    || state === "queued"
    || state === "waking"
    || state === "waiting";
}

export function agentFlightPhaseFromFlightState(state: string | null): AgentFlightPhase | null {
  if (state === "running") {
    return "in_turn";
  }
  if (state === "queued" || state === "waking" || state === "waiting") {
    return "in_flight";
  }
  return null;
}

/**
 * Agents holding a live turn.
 *
 * An active flight state is not on its own evidence of live work. A flight
 * whose requester stopped waiting (`requesterTimedOut` / `timeoutScope:
 * requester_wait`) is not being waited on by anyone — the agent may still be
 * running, but nothing is live for the operator. Excluded here, because a
 * single such record otherwise pins an agent to "In turn" for as long as it
 * survives in the table.
 */
export function queryAgentFlightPhases(database?: Database): Map<string, AgentFlightPhase> {
  const phases = new Map<string, AgentFlightPhase>();
  const spine = database ? null : spineDb();
  const rows = spine
    ? (spine.prepare(
        `SELECT target_actor_id AS target_agent_id, state FROM flight
         WHERE state IN (${sqlPlaceholders(ACTIVE_FLIGHT_STATES.length)})
           AND COALESCE(json_extract(data_json, '$.metadata.requesterTimedOut'), 0) != 1
           AND COALESCE(json_extract(data_json, '$.metadata.timeoutScope'), '') != 'requester_wait'`,
      ).all(...ACTIVE_FLIGHT_STATES) as Array<{ target_agent_id: string; state: string }>)
    : ((database ?? db()).prepare(
        `SELECT target_agent_id, state FROM invocations
         WHERE state IN (${sqlPlaceholders(ACTIVE_FLIGHT_STATES.length)})
           AND COALESCE(json_extract(flight_metadata_json, '$.requesterTimedOut'), 0) != 1
           AND COALESCE(json_extract(flight_metadata_json, '$.timeoutScope'), '') != 'requester_wait'`,
      ).all(...ACTIVE_FLIGHT_STATES) as Array<{ target_agent_id: string; state: string }>);

  for (const row of rows) {
    const phase = agentFlightPhaseFromFlightState(row.state);
    if (!phase) {
      continue;
    }
    const existing = phases.get(row.target_agent_id);
    if (existing !== "in_turn") {
      phases.set(row.target_agent_id, phase);
    }
  }
  return phases;
}

export function queryExecutingAgentIds(): Set<string> {
  return new Set(
    [...queryAgentFlightPhases().entries()]
      .filter(([, phase]) => phase === "in_turn")
      .map(([agentId]) => agentId),
  );
}

export function activeAgentMetadataPredicate(alias: string): string {
  return `COALESCE(json_extract(${alias}.metadata_json, '$.retiredFromFleet'), 0) != 1
    AND COALESCE(json_extract(${alias}.metadata_json, '$.staleLocalRegistration'), 0) != 1`;
}

export function summarizeAgentState(
  rawState: string | null,
  flightPhase: AgentFlightPhase | null,
  options: { blocked?: boolean } = {},
): AgentSummaryState {
  if (flightPhase === "in_turn") {
    return "working";
  }
  if (flightPhase === "in_flight") {
    return "in_flight";
  }
  if (options.blocked) {
    return "offline";
  }
  // Callable default: cold endpoint / offline process does not mean unavailable.
  void rawState;
  return "available";
}

export function summarizeAgentStatusLabel(
  rawState: string | null,
  flightPhase: AgentFlightPhase | null,
  options: { blocked?: boolean } = {},
): string {
  switch (summarizeAgentState(rawState, flightPhase, options)) {
    case "working":
      return "In turn";
    case "in_flight":
      return "In flight";
    case "available":
      return "Callable";
    default:
      return "Blocked";
  }
}

/* ── Activity / work state constants and predicates ── */

export const ACTIVE_FLIGHT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const ACTIVE_WORK_STATES_SQL = sqlStringList(["open", "working", "waiting", "review"]);

/** Active-flight freshness — shared between runs and fleet projections. */
export function isFreshActiveTimestamp(timestamp: number | string | null | undefined): boolean {
  const timestampMs = normalizeTimestampMs(timestamp);
  return timestampMs !== null && Date.now() - timestampMs <= ACTIVE_FLIGHT_MAX_AGE_MS;
}

export function isStaleActiveFlight(startedAt: number | null, createdAt: number): boolean {
  return !isFreshActiveTimestamp(startedAt ?? createdAt);
}

export function isDuplicateActivityFeedItem(
  previous: WebActivityItem | null,
  next: WebActivityItem,
): boolean {
  if (!previous) {
    return false;
  }
  return previous.kind === next.kind
    && previous.title === next.title
    && previous.summary === next.summary
    && previous.conversationId === next.conversationId
    && Math.abs(previous.ts - next.ts) <= 5_000;
}

export function transientBrokerWorkingStatusPredicate(alias: string): string {
  return `NOT (
    ${alias}.class = 'status'
    AND COALESCE(json_extract(${alias}.metadata_json, '$.source'), '') = 'broker'
    AND (
      ${alias}.body LIKE '% is working.'
      OR ${alias}.body LIKE '%Scout stopped waiting for a synchronous result%'
      OR ${alias}.body LIKE '%the requester stopped waiting after%'
    )
  )`;
}

export function staleFlightActivityPredicate(alias: string): string {
  return `NOT (
    ${alias}.kind = 'flight_updated'
    AND (COALESCE(${alias}.summary, '') LIKE 'Stale running flight reconciled:%'
      OR COALESCE(${alias}.summary, '') LIKE 'Didn''t finish:%')
  )`;
}

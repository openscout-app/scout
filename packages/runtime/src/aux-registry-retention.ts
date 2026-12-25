import type { ControlPlaneSqliteDatabase, ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";

/**
 * With Spine primary, nothing writes this file's `agent_endpoints`, `agents`
 * and `actors` again, not even a delete. They are a copy of the registry from
 * the day Spine took over, and every endpoint or agent retired since, or
 * before Spine existed, stayed. Direct readers still join them for names, so a
 * row goes only when all three hold: Spine no longer has the record, the row is
 * past the cutoff, and no row here names it.
 */
export type AuxRegistryTable = "agent_endpoints" | "agents" | "actors";
/** Walk order: an agent goes after its endpoints, an actor after its agent. */
export const AUX_REGISTRY_TABLES: readonly AuxRegistryTable[] = ["agent_endpoints", "agents", "actors"];
/** The Spine collection that holds each table's records; agents and actors share one. */
export const AUX_REGISTRY_COLLECTION = { agent_endpoints: "endpoint", agents: "actor", actors: "actor" } as const;
/** An endpoint row sits in five indexes, and 250 deletes held the write lock past 30 ms. */
export const AUX_REGISTRY_MAX_BATCH = 100;
/** After a walk reaches the end of its table, the next one waits this long. */
export const AUX_REGISTRY_CYCLE_MS = 60 * 60_000;

/** The next ?2 rows after rowid ?1, each with its age evidence. An agent row has no time of its own, so its actor's counts. */
export const AUX_REGISTRY_PAGE_SQL: Record<AuxRegistryTable, string> = {
  agent_endpoints: "SELECT rowid AS rid, id, updated_at AS at FROM agent_endpoints WHERE rowid > ?1 ORDER BY rowid ASC LIMIT ?2",
  agents: `SELECT g.rowid AS rid, g.id, a.created_at AS at FROM agents AS g LEFT JOIN actors AS a ON a.id = g.id
    WHERE g.rowid > ?1 ORDER BY g.rowid ASC LIMIT ?2`,
  actors: "SELECT rowid AS rid, id, created_at AS at FROM actors WHERE rowid > ?1 ORDER BY rowid ASC LIMIT ?2",
};

/** Every indexed column that names an actor. History keeps the names behind it. */
const ACTOR_REFERENCES = [
  ["agent_endpoints", "agent_id"], ["conversation_members", "actor_id"], ["conversation_read_cursors", "actor_id"],
  ["messages", "actor_id"], ["message_mentions", "actor_id"], ["message_reactions", "actor_id"],
  ["invocations", "requester_id"], ["invocations", "target_agent_id"],
  ["flights", "requester_id"], ["flights", "target_agent_id"], ["deliveries", "target_id"],
  ["collaboration_records", "created_by_id"], ["collaboration_records", "owner_id"], ["collaboration_records", "next_move_owner_id"],
  ["collaboration_events", "actor_id"], ["thread_events", "actor_id"],
  ["activity_items", "actor_id"], ["activity_items", "agent_id"], ["activity_items", "counterpart_id"],
  ["runtime_sessions", "agent_id"], ["runtime_session_aliases", "agent_id"],
] as const;
const unnamedBy = (row: AuxRegistryTable, references: ReadonlyArray<readonly [string, string]>) => references
  .map(([table, column]) => `AND NOT EXISTS (SELECT 1 FROM ${table} AS r WHERE r.${column} = ${row}.id)`).join("\n    ");
/** Deletes the rows of a JSON id list that nothing here names. */
export const AUX_REGISTRY_DELETE_SQL: Record<AuxRegistryTable, string> = {
  agent_endpoints: `DELETE FROM agent_endpoints WHERE id IN (SELECT value FROM json_each(?1))
    ${unnamedBy("agent_endpoints", [["runtime_sessions", "endpoint_id"], ["runtime_session_aliases", "endpoint_id"]])}`,
  agents: `DELETE FROM agents WHERE id IN (SELECT value FROM json_each(?1))
    ${unnamedBy("agents", ACTOR_REFERENCES)}`,
  actors: `DELETE FROM actors WHERE id IN (SELECT value FROM json_each(?1))
    ${unnamedBy("actors", [["agents", "id"], ...ACTOR_REFERENCES])}`,
};
/** An agent's metadata is stored on its agent row and again on its actor row. Drops the actor's copy in (?1, ?2] where the two are equal. */
export const AUX_ACTOR_METADATA_SQL = `UPDATE actors SET metadata_json = NULL
  WHERE rowid > ?1 AND rowid <= ?2 AND metadata_json IS NOT NULL
    AND metadata_json = (SELECT g.metadata_json FROM agents AS g WHERE g.id = actors.id)`;

export type AuxRegistryStep = {
  /** Rows read in this step; the caller's slice budget. */
  examined: number;
  deleted: number;
  cycleComplete: boolean;
};
export type AuxRegistryStepOptions = {
  table: AuxRegistryTable;
  /** Rows last changed at or after this epoch-ms time stay. */
  cutoff: number;
  now?: number;
  maxRows?: number;
  /** Of these ids, the ones Spine still has a record for. A throw leaves the page as it is. */
  held: (collection: "endpoint" | "actor", ids: readonly string[]) => ReadonlySet<string>;
};
export type AuxRegistryCursors = Map<AuxRegistryTable, { after: number; restartAt: number }>;

/**
 * One bounded step for `table`: a page by rowid from the walk's cursor, one
 * Spine lookup, then at most two more statements, in one transaction.
 */
export function runAuxRegistryStep(
  db: ControlPlaneSqliteDatabase,
  cursors: AuxRegistryCursors,
  options: AuxRegistryStepOptions,
): AuxRegistryStep {
  const { table, cutoff } = options;
  const now = options.now ?? Date.now();
  const cursor = cursors.get(table) ?? { after: 0, restartAt: 0 };
  if (!Number.isFinite(cutoff) || cutoff <= 0 || (cursor.after === 0 && now < cursor.restartAt)) {
    return { examined: 0, deleted: 0, cycleComplete: true };
  }
  const maxRows = Math.max(1, Math.min(AUX_REGISTRY_MAX_BATCH, Math.floor(options.maxRows ?? AUX_REGISTRY_MAX_BATCH)));
  const { page, deleted } = (db as ControlPlaneSqliteTransactionalDatabase).transaction(() => {
    const page = db.query<{ rid: number; id: string; at: number | null }>(AUX_REGISTRY_PAGE_SQL[table]).all(cursor.after, maxRows);
    const aged = page.filter((row) => row.at !== null && row.at < cutoff).map((row) => row.id);
    const held = aged.length > 0 ? options.held(AUX_REGISTRY_COLLECTION[table], aged) : new Set<string>();
    const gone = aged.filter((id) => !held.has(id));
    const deleted = gone.length > 0
      ? Number((db.query(AUX_REGISTRY_DELETE_SQL[table]).run(JSON.stringify(gone)) as { changes?: number }).changes ?? 0)
      : 0;
    if (table === "actors" && page.length > 0) db.query(AUX_ACTOR_METADATA_SQL).run(cursor.after, page.at(-1)!.rid);
    return { page, deleted };
  })();
  const cycleComplete = page.length < maxRows;
  cursors.set(table, cycleComplete
    ? { after: 0, restartAt: now + AUX_REGISTRY_CYCLE_MS }
    : { after: page.at(-1)!.rid, restartAt: 0 });
  return { examined: page.length, deleted, cycleComplete };
}

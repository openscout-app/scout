import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import {
  AUX_ACTOR_METADATA_SQL,
  AUX_REGISTRY_CYCLE_MS,
  AUX_REGISTRY_DELETE_SQL,
  AUX_REGISTRY_MAX_BATCH,
  AUX_REGISTRY_PAGE_SQL,
  AUX_REGISTRY_TABLES,
  type AuxRegistryStepOptions,
  type AuxRegistryTable,
} from "./aux-registry-retention.js";
import { assertAction, assertPlan } from "./sql-gate.js";
import { openSpineKernel, spinePresentIdsSql, type SpineCommand } from "./spine/index.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const CUTOFF = NOW - 14 * DAY;
const OLD = CUTOFF - DAY;
const RECENT = NOW - DAY;

const roots: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length) {
    try { closers.pop()!(); } catch {}
  }
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-aux-registry-"));
  roots.push(dir);
  return dir;
}

function openStore(options: { auxOnly?: boolean } = { auxOnly: true }): { store: SQLiteControlPlaneStore; db: Database; path: string } {
  const path = join(tempDir(), "control-plane.sqlite");
  const store = new SQLiteControlPlaneStore(path, options);
  closers.push(() => store.close());
  return { store, db: (store as unknown as { db: Database }).db, path };
}

/** Inserts a row, filling every other NOT NULL column that has no default. */
function insert(db: Database, table: string, values: Record<string, string | number | null>): void {
  const columns = db.query<{ name: string; type: string; notnull: number; dflt_value: unknown }, []>(`PRAGMA table_info(${table})`).all();
  const row: Record<string, string | number | null> = {};
  for (const column of columns) {
    if (column.name in values) row[column.name] = values[column.name]!;
    else if (column.notnull && column.dflt_value === null) row[column.name] = /INT/i.test(column.type) ? 0 : "x";
  }
  const names = Object.keys(row);
  db.query(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, i) => `?${i + 1}`).join(", ")})`)
    .run(...names.map((name) => row[name]!));
}

const ids = (db: Database, table: string) =>
  db.query<{ id: string }, []>(`SELECT id FROM ${table} ORDER BY id`).all().map((row) => row.id);

/** An agent as the old store kept it: an actor, an agent and an endpoint row. */
function agent(db: Database, id: string, at: number): void {
  const metadata = JSON.stringify({ card: id });
  insert(db, "actors", { id, kind: "agent", display_name: id, metadata_json: metadata, created_at: at });
  insert(db, "agents", { id, metadata_json: metadata, capabilities_json: "[]" });
  insert(db, "agent_endpoints", { id: `ep_${id}`, agent_id: id, updated_at: at });
}

const holds = (...present: string[]): AuxRegistryStepOptions["held"] => (_collection, asked) => new Set(asked.filter((id) => present.includes(id)));

function pruneAll(store: SQLiteControlPlaneStore, held: AuxRegistryStepOptions["held"], maxRows = 250): Record<AuxRegistryTable, number> {
  const deleted = {} as Record<AuxRegistryTable, number>;
  for (const table of AUX_REGISTRY_TABLES) {
    deleted[table] = 0;
    for (;;) {
      const step = store.pruneRegistryStep({ table, cutoff: CUTOFF, now: NOW, maxRows, held });
      deleted[table] += step.deleted;
      if (step.cycleComplete) break;
    }
  }
  return deleted;
}

describe("control-plane registry retention", () => {
  test("retires an agent Spine no longer has, and keeps one that is held or recent", () => {
    const { store, db } = openStore();
    agent(db, "gone", OLD);
    agent(db, "held", OLD);
    agent(db, "recent", RECENT);
    insert(db, "actors", { id: "session_gone", kind: "session", display_name: "s", created_at: OLD });
    expect(pruneAll(store, holds("held", "ep_held"))).toEqual({ agent_endpoints: 1, agents: 1, actors: 2 });
    expect(ids(db, "agent_endpoints")).toEqual(["ep_held", "ep_recent"]);
    expect(ids(db, "agents")).toEqual(["held", "recent"]);
    expect(ids(db, "actors")).toEqual(["held", "recent"]);
  });

  test("an agent whose endpoint is still held stays with it", () => {
    const { store, db } = openStore();
    agent(db, "gone", OLD);
    expect(pruneAll(store, holds("ep_gone"))).toEqual({ agent_endpoints: 0, agents: 0, actors: 0 });
    expect(ids(db, "actors")).toEqual(["gone"]);
  });

  test("a row that history here still names stays, for every column that names one", () => {
    const { store, db } = openStore();
    const references = [
      ["conversation_members", "actor_id"], ["conversation_read_cursors", "actor_id"], ["messages", "actor_id"],
      ["message_mentions", "actor_id"], ["message_reactions", "actor_id"], ["invocations", "requester_id"], ["invocations", "target_agent_id"],
      ["flights", "requester_id"], ["flights", "target_agent_id"], ["deliveries", "target_id"], ["collaboration_records", "created_by_id"],
      ["collaboration_records", "owner_id"], ["collaboration_records", "next_move_owner_id"], ["collaboration_events", "actor_id"],
      ["thread_events", "actor_id"], ["activity_items", "actor_id"], ["activity_items", "agent_id"], ["activity_items", "counterpart_id"],
      ["runtime_sessions", "agent_id"], ["runtime_session_aliases", "agent_id"],
    ] as const;
    db.exec("PRAGMA ignore_check_constraints = ON");
    const named = references.map(([table, column], n) => {
      const id = `named_${String(n).padStart(2, "0")}`;
      agent(db, id, OLD);
      const has = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name));
      // Unique keys must differ from row to row.
      const own = Object.fromEntries(["id", "message_id", "conversation_id", "alias", "session_id"].filter((name) => has.has(name)).map((name) => [name, `${table}_${n}`]));
      insert(db, table, { ...own, [column]: id });
      return id;
    });
    agent(db, "gone", OLD);
    expect(pruneAll(store, holds())).toEqual({ agent_endpoints: named.length + 1, agents: 1, actors: 1 });
    expect(ids(db, "agents")).toEqual(named);
    expect(ids(db, "actors")).toEqual(named);
  });

  test("an endpoint stays while a runtime session or an alias names it", () => {
    const { store, db } = openStore();
    for (const id of ["by_session", "by_alias", "gone"]) agent(db, id, OLD);
    insert(db, "runtime_sessions", { id: "s1", endpoint_id: "ep_by_session" });
    insert(db, "runtime_session_aliases", { endpoint_id: "ep_by_alias" });
    pruneAll(store, holds());
    expect(ids(db, "agent_endpoints")).toEqual(["ep_by_alias", "ep_by_session"]);
    expect(ids(db, "actors")).toEqual(["by_alias", "by_session"]);
  });

  test("keeps an agent's metadata once, and a snapshot still shows it on both records", () => {
    const { store, db } = openStore();
    insert(db, "nodes", { id: "x", mesh_id: "m", name: "n" });
    agent(db, "held", OLD);
    agent(db, "differs", OLD);
    db.exec(`UPDATE actors SET metadata_json = '{"own":true}' WHERE id = 'differs'`);
    insert(db, "actors", { id: "person", kind: "person", display_name: "p", metadata_json: '{"p":1}', created_at: OLD });
    const before = store.loadSnapshot();
    pruneAll(store, holds("held", "ep_held", "differs", "ep_differs", "person"));
    expect(db.query("SELECT id, metadata_json FROM actors ORDER BY id").all()).toEqual([
      { id: "differs", metadata_json: '{"own":true}' }, { id: "held", metadata_json: null }, { id: "person", metadata_json: '{"p":1}' },
    ]);
    const after = store.loadSnapshot();
    expect(after.actors).toEqual(before.actors);
    expect(after.agents).toEqual(before.agents);
    expect(after.actors.held!.metadata).toEqual({ card: "held" });
  });

  test("changes nothing when Spine cannot be read, and retries the same page", () => {
    const { store, db } = openStore();
    agent(db, "gone", OLD);
    const step = (held: AuxRegistryStepOptions["held"]) => store.pruneRegistryStep({ table: "agent_endpoints", cutoff: CUTOFF, now: NOW, held });
    expect(() => step(() => { throw new Error("spine busy"); })).toThrow("spine busy");
    expect(ids(db, "agent_endpoints")).toEqual(["ep_gone"]);
    expect(step(holds())).toEqual({ examined: 1, deleted: 1, cycleComplete: true });
  });

  test("does nothing while this file is still the primary store", () => {
    const { store, db } = openStore({ auxOnly: false });
    db.exec("PRAGMA foreign_keys = OFF");
    agent(db, "gone", OLD);
    expect(pruneAll(store, holds())).toEqual({ agent_endpoints: 0, agents: 0, actors: 0 });
    expect(ids(db, "actors")).toEqual(["gone"]);
  });

  test("resumes across bounded steps past rows it keeps, then rests until the next cycle", () => {
    const { store, db } = openStore();
    for (let n = 0; n < 11; n += 1) agent(db, `a_${String(n).padStart(2, "0")}`, OLD);
    const held = holds("ep_a_00", "ep_a_01", "ep_a_02", "ep_a_03");
    const step = (now: number) => store.pruneRegistryStep({ table: "agent_endpoints", cutoff: CUTOFF, now, maxRows: 3, held });
    const steps = [step(NOW), step(NOW), step(NOW), step(NOW)];
    expect(steps.map((s) => [s.examined, s.deleted, s.cycleComplete])).toEqual([[3, 0, false], [3, 2, false], [3, 3, false], [2, 2, true]]);
    expect(step(NOW + 1)).toEqual({ examined: 0, deleted: 0, cycleComplete: true });
    expect(step(NOW + AUX_REGISTRY_CYCLE_MS).examined).toBe(3);
  });

  test("searches an index in every statement, and a step's statement count does not grow with its rows", () => {
    const { store, db, path } = openStore();
    for (let n = 0; n < AUX_REGISTRY_MAX_BATCH + 5; n += 1) agent(db, `a_${n}`, OLD);
    const read = new Database(path, { readonly: true });
    for (const table of AUX_REGISTRY_TABLES) {
      assertPlan(read, AUX_REGISTRY_PAGE_SQL[table], { params: [0, 250] });
      assertPlan(read, AUX_REGISTRY_DELETE_SQL[table], { params: ['["a_1"]'] });
    }
    assertPlan(read, AUX_ACTOR_METADATA_SQL, { params: [0, 250] });
    read.close();
    // BEGIN, page, delete and COMMIT; an actor step also drops second metadata copies.
    for (const [table, statements] of [["agent_endpoints", 4], ["agents", 4], ["actors", 5]] as const) {
      const step = assertAction(db, () => store.pruneRegistryStep({ table, cutoff: CUTOFF, now: NOW, maxRows: 10_000, held: holds() }), { statements });
      expect(step.examined).toBe(AUX_REGISTRY_MAX_BATCH);
    }
  });

  test("Spine names the ids it still has a record for", () => {
    const kernel = openSpineKernel({ dbPath: join(tempDir(), "spine.sqlite"), nodeId: "node_1", synchronous: "NORMAL", readerPoolSize: 1 });
    closers.push(() => kernel.close());
    const commit = (cmd: Record<string, unknown>) => kernel.writer.commit(cmd as SpineCommand);
    commit({ op: "actor.put", idem: "a", record: { id: "held", kind: "agent", displayName: "Held" } });
    commit({ op: "actor.put", idem: "b", record: { id: "retired", kind: "agent", displayName: "Retired" } });
    commit({ op: "actor.del", idem: "c", id: "retired" });
    expect([...kernel.reader.presentIds("actor", ["held", "retired", "never"])]).toEqual(["held"]);
    expect(kernel.reader.presentIds("endpoint", ["held"]).size).toBe(0);
    expect(kernel.reader.presentIds("actor", []).size).toBe(0);
    const db = new Database(kernel.writer.dbPath, { readonly: true });
    for (const collection of ["actor", "endpoint"] as const) assertPlan(db, spinePresentIdsSql(collection), { params: ['["held"]'] });
    db.close();
  });
});

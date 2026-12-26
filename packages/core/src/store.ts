// @openscout/core — Single-writer SQLite state store (9 tables, explicit columns, CAS flight states, change log).

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  Agent,
  ChangeEntry,
  DeliveryMode,
  DeliveryRecord,
  DeliveryState,
  ErrorCode,
  Flight,
  FlightState,
  Gate,
  GateAnswer,
  GateKind,
  GateOption,
  GateState,
  Message,
  Peer,
  Route,
  RuntimeConfig,
  Session,
  SessionPolicy,
  SessionStatus,
  TrustState,
} from "./types.js";

const SCHEMA_VERSION = 2;

const ALLOWED_FLIGHT_PREDECESSORS: Readonly<Record<FlightState, readonly FlightState[]>> = {
  reserved: [],
  dispatched: ["reserved"],
  running: ["dispatched", "waiting"],
  waiting: ["running", "dispatched"],
  delivered: ["dispatched", "running"],
  completed: ["dispatched", "running", "waiting"],
  failed: ["reserved", "dispatched", "running", "waiting"],
  cancelled: ["reserved", "dispatched", "running", "waiting"],
  uncertain: ["dispatched", "running", "waiting"],
};

const SESSION_COLS =
  "id, authority_node, harness, native_id, native_home, forked_from, agent_id, project_dir, status, policy_json, requested_runtime_json, observed_runtime_json, metadata_json, created_at, updated_at";
const AGENT_COLS =
  "id, name, harness, project_dir, runtime_json, policy_json, metadata_json, created_at, updated_at";
const ROUTE_COLS =
  "id, from_id, alias, target_kind, target_id, priority, created_at";
const MESSAGE_COLS =
  "id, conversation_id, session_id, sender_id, role, body, mode, reply_to, request_id, metadata_json, created_at";
const FLIGHT_COLS =
  "id, message_id, session_id, sender_id, request_id, request_hash, owner_epoch, adapter_id, native_turn_id, parent_flight_id, state, output, error_code, error_message, started_at, dispatched_at, accepted_at, finished_at";
const GATE_COLS =
  "id, flight_id, session_id, kind, prompt, options_json, state, answer_json, answered_by, metadata_json, created_at, resolved_at";
const DELIVERY_COLS =
  "id, message_id, recipient_id, state, lease_until, acked_at, created_at";
const PEER_COLS =
  "node_id, label, base_url, key_id, public_key, trust_state, last_seen_at, created_at, updated_at";
const CHANGE_COLS =
  "seq, epoch, collection, entity_id, rev, op, payload_json, at";

export interface StoreOptions {
  readonly path?: string;
  readonly lockFile?: boolean;
  readonly onChange?: (change: ChangeEntry) => void;
}

export interface ReserveFlightInput {
  readonly sessionId: string;
  readonly conversationId: string;
  readonly senderId: string;
  readonly body: string;
  readonly mode: DeliveryMode;
  readonly requestId: string | null;
  readonly requestHash: string;
  readonly ownerEpoch: string;
  readonly parentFlightId?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type ReserveFlightOutcome =
  | { readonly status: "created"; readonly message: Message; readonly flight: Flight }
  | { readonly status: "existing"; readonly message: Message; readonly flight: Flight }
  | { readonly status: "rearmed"; readonly message: Message; readonly flight: Flight }
  | { readonly status: "hash_mismatch"; readonly existingFlight: Flight };

export interface BootRecoveryReport {
  readonly failedReserved: number;
  readonly uncertainInflight: number;
  readonly expiredGates: number;
  readonly idledSessions: number;
}

export interface UpsertSessionInput {
  readonly id?: string;
  readonly authorityNode: string;
  readonly harness: string;
  readonly nativeId?: string | null;
  readonly nativeHome?: string | null;
  readonly forkedFrom?: string | null;
  readonly agentId?: string | null;
  readonly projectDir: string;
  readonly status?: SessionStatus;
  readonly policy?: SessionPolicy;
  readonly requestedRuntime?: RuntimeConfig;
  readonly observedRuntime?: RuntimeConfig;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface UpsertAgentInput {
  readonly id: string;
  readonly name: string;
  readonly harness: string;
  readonly projectDir: string;
  readonly runtime?: RuntimeConfig;
  readonly policy?: SessionPolicy;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface UpsertRouteInput {
  readonly id?: string;
  readonly fromId: string;
  readonly alias: string;
  readonly targetKind: "session" | "agent" | "peer";
  readonly targetId: string;
  readonly priority?: number;
}

export interface UpsertPeerInput {
  readonly nodeId: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly keyId: string;
  readonly publicKey: string;
  readonly trustState?: TrustState;
  readonly lastSeenAt?: number | null;
}

export class ScoutStore {
  private readonly db: Database;
  private readonly dbPath: string;
  private readonly lockPath: string | null;
  private readonly onChange?: (change: ChangeEntry) => void;
  readonly epoch: string;
  private closed = false;

  constructor(options: StoreOptions = {}) {
    this.dbPath = options.path ?? ":memory:";
    this.onChange = options.onChange;
    this.lockPath = null;

    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true });
      if (options.lockFile !== false) {
        this.lockPath = `${this.dbPath}.lock`;
        acquireSingleWriterLock(this.lockPath);
      }
    }

    try {
      this.db = new Database(this.dbPath);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.migrate();
      this.epoch = this.ensureMetaEpoch();
    } catch (err) {
      this.releaseLock();
      throw err;
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        authority_node TEXT NOT NULL,
        harness TEXT NOT NULL,
        native_id TEXT,
        native_home TEXT,
        forked_from TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        agent_id TEXT,
        project_dir TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        policy_json TEXT NOT NULL DEFAULT '{}',
        requested_runtime_json TEXT NOT NULL DEFAULT '{}',
        observed_runtime_json TEXT NOT NULL DEFAULT '{}',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_physical
        ON sessions(harness, native_id) WHERE native_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_dir, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_native_id ON sessions(native_id) WHERE native_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        harness TEXT NOT NULL,
        project_dir TEXT NOT NULL,
        runtime_json TEXT NOT NULL DEFAULT '{}',
        policy_json TEXT NOT NULL DEFAULT '{}',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS routes (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        alias TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 100,
        created_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_routes_unique ON routes(from_id, alias);
      CREATE INDEX IF NOT EXISTS idx_routes_target ON routes(target_kind, target_id);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        sender_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        body TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'submit',
        reply_to TEXT REFERENCES messages(id) ON DELETE SET NULL,
        request_id TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_sender_req
        ON messages(sender_id, request_id) WHERE request_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_conv_time
        ON messages(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_session_time
        ON messages(session_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS flights (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE RESTRICT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
        sender_id TEXT NOT NULL,
        request_id TEXT,
        request_hash TEXT,
        owner_epoch TEXT NOT NULL,
        adapter_id TEXT,
        native_turn_id TEXT,
        parent_flight_id TEXT REFERENCES flights(id) ON DELETE SET NULL,
        state TEXT NOT NULL,
        output TEXT,
        error_code TEXT,
        error_message TEXT,
        started_at INTEGER NOT NULL,
        dispatched_at INTEGER,
        accepted_at INTEGER,
        finished_at INTEGER
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_flights_sender_req
        ON flights(sender_id, request_id) WHERE request_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_flights_session_state
        ON flights(session_id, state, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_flights_state
        ON flights(state, started_at DESC);

      CREATE TABLE IF NOT EXISTS gates (
        id TEXT PRIMARY KEY,
        flight_id TEXT NOT NULL REFERENCES flights(id) ON DELETE RESTRICT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
        kind TEXT NOT NULL,
        prompt TEXT NOT NULL,
        options_json TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL DEFAULT 'open',
        answer_json TEXT,
        answered_by TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_gates_session_state ON gates(session_id, state, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_gates_flight_state ON gates(flight_id, state);

      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE RESTRICT,
        recipient_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        lease_until INTEGER,
        acked_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_deliveries_recipient_state
        ON deliveries(recipient_id, state, created_at DESC);

      CREATE TABLE IF NOT EXISTS peers (
        node_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        base_url TEXT NOT NULL,
        key_id TEXT NOT NULL,
        public_key TEXT NOT NULL,
        trust_state TEXT NOT NULL DEFAULT 'pending',
        last_seen_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_peers_label ON peers(label);

      CREATE TABLE IF NOT EXISTS changes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        epoch TEXT NOT NULL,
        collection TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        rev INTEGER NOT NULL DEFAULT 1,
        op TEXT NOT NULL,
        payload_json TEXT,
        at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_changes_collection ON changes(collection, seq DESC);
    `);

    const row = this.db.query("SELECT value FROM _meta WHERE key = 'schema_version'").get() as { value: string } | null;
    if (!row) {
      this.db.query("INSERT INTO _meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    }
  }

  private ensureMetaEpoch(): string {
    const row = this.db.query("SELECT value FROM _meta WHERE key = 'store_epoch'").get() as { value: string } | null;
    if (row) return row.value;
    const epoch = `ep_${randomUUID().slice(0, 12)}`;
    this.db.query("INSERT INTO _meta (key, value) VALUES ('store_epoch', ?)").run(epoch);
    return epoch;
  }

  private appendChange(
    collection: ChangeEntry["collection"],
    entityId: string,
    op: ChangeEntry["op"],
    payload?: Readonly<Record<string, unknown>>,
  ): ChangeEntry {
    const at = Date.now();
    const res = this.db
      .query(
        "INSERT INTO changes (epoch, collection, entity_id, rev, op, payload_json, at) VALUES (?, ?, ?, 1, ?, ?, ?)",
      )
      .run(this.epoch, collection, entityId, op, payload ? JSON.stringify(payload) : null, at);
    const entry: ChangeEntry = {
      seq: Number(res.lastInsertRowid),
      epoch: this.epoch,
      collection,
      entityId,
      rev: 1,
      op,
      payload,
      at,
    };
    this.onChange?.(entry);
    return entry;
  }

  // -------------------------------------------------------------------------
  // Boot recovery (crash safety)
  // -------------------------------------------------------------------------

  recoverOnBoot(currentOwnerEpoch: string): BootRecoveryReport {
    const now = Date.now();
    let failedReserved = 0;
    let uncertainInflight = 0;
    let expiredGates = 0;
    let idledSessions = 0;

    const tx = this.db.transaction(() => {
      const reservedRows = this.db
        .query("SELECT id FROM flights WHERE state = 'reserved' AND owner_epoch != ?")
        .all(currentOwnerEpoch) as Array<{ id: string }>;
      for (const r of reservedRows) {
        this.db
          .query(
            "UPDATE flights SET state = 'failed', error_code = 'internal_error', error_message = 'Daemon exited before input was sent', finished_at = ? WHERE id = ? AND state = 'reserved'",
          )
          .run(now, r.id);
        this.appendChange("flights", r.id, "upsert", { state: "failed" });
        failedReserved += 1;
      }

      const inflightRows = this.db
        .query("SELECT id FROM flights WHERE state IN ('dispatched', 'running', 'waiting') AND owner_epoch != ?")
        .all(currentOwnerEpoch) as Array<{ id: string }>;
      for (const r of inflightRows) {
        this.db
          .query(
            "UPDATE flights SET state = 'uncertain', error_code = 'uncertain_delivery', error_message = 'Daemon restarted while flight was in progress', finished_at = ? WHERE id = ? AND state IN ('dispatched', 'running', 'waiting')",
          )
          .run(now, r.id);
        this.appendChange("flights", r.id, "upsert", { state: "uncertain" });
        uncertainInflight += 1;
      }

      const openGates = this.db
        .query("SELECT g.id FROM gates g JOIN flights f ON f.id = g.flight_id WHERE g.state = 'open' AND f.owner_epoch != ?")
        .all(currentOwnerEpoch) as Array<{ id: string }>;
      for (const g of openGates) {
        this.db
          .query("UPDATE gates SET state = 'expired', resolved_at = ? WHERE id = ? AND state = 'open'")
          .run(now, g.id);
        this.appendChange("gates", g.id, "upsert", { state: "expired" });
        expiredGates += 1;
      }

      const liveSessions = this.db
        .query("SELECT id FROM sessions WHERE status = 'live'")
        .all() as Array<{ id: string }>;
      for (const s of liveSessions) {
        this.db
          .query("UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ? AND status = 'live'")
          .run(now, s.id);
        this.appendChange("sessions", s.id, "upsert", { status: "idle" });
        idledSessions += 1;
      }
    });
    tx();

    return { failedReserved, uncertainInflight, expiredGates, idledSessions };
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  upsertSession(input: UpsertSessionInput): Session {
    const now = Date.now();
    const tx = this.db.transaction((): Session => {
      if (input.nativeId) {
        const existing = this.db
          .query(`SELECT ${SESSION_COLS} FROM sessions WHERE harness = ? AND native_id = ?`)
          .get(input.harness, input.nativeId) as Record<string, unknown> | null;
        if (existing) {
          const prev = hydrateSession(existing);
          const mergedPolicy = { ...prev.policy, ...(input.policy ?? {}) };
          const mergedReqRuntime = { ...prev.requestedRuntime, ...(input.requestedRuntime ?? {}) };
          const mergedObsRuntime = { ...prev.observedRuntime, ...(input.observedRuntime ?? {}) };
          const mergedMeta = { ...prev.metadata, ...(input.metadata ?? {}) };
          this.db
            .query(
              `UPDATE sessions SET
                authority_node = ?,
                native_home = COALESCE(?, native_home),
                agent_id = COALESCE(?, agent_id),
                project_dir = ?,
                status = ?,
                policy_json = ?,
                requested_runtime_json = ?,
                observed_runtime_json = ?,
                metadata_json = ?,
                updated_at = ?
              WHERE id = ?`,
            )
            .run(
              input.authorityNode || prev.authorityNode,
              input.nativeHome ?? null,
              input.agentId ?? null,
              input.projectDir || prev.projectDir,
              input.status ?? prev.status,
              JSON.stringify(mergedPolicy),
              JSON.stringify(mergedReqRuntime),
              JSON.stringify(mergedObsRuntime),
              JSON.stringify(mergedMeta),
              now,
              prev.id,
            );
          const updated = this.getSession(prev.id)!;
          this.appendChange("sessions", updated.id, "upsert", { status: updated.status, nativeId: updated.nativeId });
          return updated;
        }
      }

      if (input.id) {
        const existingById = this.getSession(input.id);
        if (existingById) {
          const mergedPolicy = { ...existingById.policy, ...(input.policy ?? {}) };
          const mergedReqRuntime = { ...existingById.requestedRuntime, ...(input.requestedRuntime ?? {}) };
          const mergedObsRuntime = { ...existingById.observedRuntime, ...(input.observedRuntime ?? {}) };
          const mergedMeta = { ...existingById.metadata, ...(input.metadata ?? {}) };
          this.db
            .query(
              `UPDATE sessions SET
                authority_node = ?,
                harness = ?,
                native_id = COALESCE(?, native_id),
                native_home = COALESCE(?, native_home),
                agent_id = COALESCE(?, agent_id),
                project_dir = ?,
                status = ?,
                policy_json = ?,
                requested_runtime_json = ?,
                observed_runtime_json = ?,
                metadata_json = ?,
                updated_at = ?
              WHERE id = ?`,
            )
            .run(
              input.authorityNode || existingById.authorityNode,
              input.harness || existingById.harness,
              input.nativeId ?? null,
              input.nativeHome ?? null,
              input.agentId ?? null,
              input.projectDir || existingById.projectDir,
              input.status ?? existingById.status,
              JSON.stringify(mergedPolicy),
              JSON.stringify(mergedReqRuntime),
              JSON.stringify(mergedObsRuntime),
              JSON.stringify(mergedMeta),
              now,
              existingById.id,
            );
          const updated = this.getSession(existingById.id)!;
          this.appendChange("sessions", updated.id, "upsert", { status: updated.status, nativeId: updated.nativeId });
          return updated;
        }
      }

      const id = input.id ?? `sess_${randomUUID().slice(0, 12)}`;
      this.db
        .query(
          `INSERT INTO sessions (
            id, authority_node, harness, native_id, native_home, forked_from,
            agent_id, project_dir, status, policy_json,
            requested_runtime_json, observed_runtime_json, metadata_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.authorityNode,
          input.harness,
          input.nativeId ?? null,
          input.nativeHome ?? null,
          input.forkedFrom ?? null,
          input.agentId ?? null,
          input.projectDir,
          input.status ?? "idle",
          JSON.stringify(input.policy ?? {}),
          JSON.stringify(input.requestedRuntime ?? {}),
          JSON.stringify(input.observedRuntime ?? {}),
          JSON.stringify(input.metadata ?? {}),
          now,
          now,
        );
      const created = this.getSession(id)!;
      this.appendChange("sessions", created.id, "upsert", { status: created.status, nativeId: created.nativeId });
      return created;
    });

    return tx();
  }

  getSession(id: string): Session | null {
    const row = this.db.query(`SELECT ${SESSION_COLS} FROM sessions WHERE id = ?`).get(id) as Record<string, unknown> | null;
    return row ? hydrateSession(row) : null;
  }

  findSessionByNative(harness: string, nativeId: string): Session | null {
    const row = this.db
      .query(`SELECT ${SESSION_COLS} FROM sessions WHERE harness = ? AND native_id = ?`)
      .get(harness, nativeId) as Record<string, unknown> | null;
    return row ? hydrateSession(row) : null;
  }

  findSessionsByNativeId(nativeId: string, limit = 20): Session[] {
    const rows = this.db
      .query(`SELECT ${SESSION_COLS} FROM sessions WHERE native_id = ? ORDER BY updated_at DESC LIMIT ?`)
      .all(nativeId, clampLimit(limit, 100)) as Record<string, unknown>[];
    return rows.map(hydrateSession);
  }

  listSessions(filter: { readonly harness?: string; readonly agentId?: string; readonly projectDir?: string; readonly limit?: number } = {}): Session[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.harness) {
      where.push("harness = ?");
      params.push(filter.harness);
    }
    if (filter.agentId) {
      where.push("agent_id = ?");
      params.push(filter.agentId);
    }
    if (filter.projectDir) {
      where.push("project_dir = ?");
      params.push(filter.projectDir);
    }
    const sql = `SELECT ${SESSION_COLS} FROM sessions${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC LIMIT ?`;
    params.push(clampLimit(filter.limit ?? 100, 500));
    const rows = this.db.query(sql).all(...params) as Record<string, unknown>[];
    return rows.map(hydrateSession);
  }

  bindSessionNativeId(
    sessionId: string,
    nativeId: string,
    opts?: { readonly nativeHome?: string | null; readonly observedRuntime?: Partial<RuntimeConfig> },
  ): { readonly ok: true; readonly session: Session } | { readonly ok: false; readonly conflictSessionId: string } {
    const now = Date.now();
    const existing = this.getSession(sessionId);
    if (!existing) throw new Error(`Session "${sessionId}" not found`);

    // Prevent UNIQUE(harness, native_id) collisions from throwing inside sinks or rolling back finalizeFlight.
    const owner = this.findSessionByNative(existing.harness, nativeId);
    if (owner && owner.id !== sessionId) {
      return { ok: false, conflictSessionId: owner.id };
    }

    const observed = opts?.observedRuntime
      ? { ...existing.observedRuntime, ...opts.observedRuntime }
      : existing.observedRuntime;
    this.db
      .query(
        `UPDATE sessions SET
          native_id = ?,
          native_home = COALESCE(?, native_home),
          observed_runtime_json = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(nativeId, opts?.nativeHome ?? null, JSON.stringify(observed), now, sessionId);
    const updated = this.getSession(sessionId)!;
    this.appendChange("sessions", updated.id, "upsert", { nativeId: updated.nativeId });
    return { ok: true, session: updated };
  }

  updateSessionStatus(sessionId: string, status: SessionStatus): void {
    const now = Date.now();
    this.db.query("UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?").run(status, now, sessionId);
    this.appendChange("sessions", sessionId, "upsert", { status });
  }

  // -------------------------------------------------------------------------
  // Agents (no active_session_id column — routes own active pointers)
  // -------------------------------------------------------------------------

  upsertAgent(input: UpsertAgentInput): Agent {
    const now = Date.now();
    const existing = this.getAgent(input.id);
    if (existing) {
      this.db
        .query(
          `UPDATE agents SET
            name = ?,
            harness = ?,
            project_dir = ?,
            runtime_json = ?,
            policy_json = ?,
            metadata_json = ?,
            updated_at = ?
          WHERE id = ?`,
        )
        .run(
          input.name,
          input.harness,
          input.projectDir,
          JSON.stringify(input.runtime ?? existing.runtime),
          JSON.stringify(input.policy ?? existing.policy),
          JSON.stringify(input.metadata ?? existing.metadata),
          now,
          input.id,
        );
    } else {
      this.db
        .query(
          `INSERT INTO agents (
            id, name, harness, project_dir, runtime_json, policy_json, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.name,
          input.harness,
          input.projectDir,
          JSON.stringify(input.runtime ?? {}),
          JSON.stringify(input.policy ?? {}),
          JSON.stringify(input.metadata ?? {}),
          now,
          now,
        );
    }
    const agent = this.getAgent(input.id)!;
    this.appendChange("agents", agent.id, "upsert", { harness: agent.harness });
    return agent;
  }

  getAgent(id: string): Agent | null {
    const row = this.db.query(`SELECT ${AGENT_COLS} FROM agents WHERE id = ?`).get(id) as Record<string, unknown> | null;
    return row ? hydrateAgent(row) : null;
  }

  listAgents(limit = 200): Agent[] {
    const rows = this.db
      .query(`SELECT ${AGENT_COLS} FROM agents ORDER BY name ASC LIMIT ?`)
      .all(clampLimit(limit, 500)) as Record<string, unknown>[];
    return rows.map(hydrateAgent);
  }

  deleteAgent(id: string): boolean {
    const res = this.db.query("DELETE FROM agents WHERE id = ?").run(id);
    if (res.changes > 0) {
      this.db.query("DELETE FROM routes WHERE from_id = ? OR (target_kind = 'agent' AND target_id = ?)").run(`agent:${id}`, id);
      this.appendChange("agents", id, "delete");
      return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Routes (active pointers & aliases)
  // -------------------------------------------------------------------------

  upsertRoute(input: UpsertRouteInput): Route {
    const now = Date.now();
    const existing = this.getRoute(input.fromId, input.alias);
    if (existing) {
      this.db
        .query("UPDATE routes SET target_kind = ?, target_id = ?, priority = ? WHERE id = ?")
        .run(input.targetKind, input.targetId, input.priority ?? existing.priority, existing.id);
      const updated = this.getRoute(input.fromId, input.alias)!;
      this.appendChange("routes", updated.id, "upsert", { fromId: updated.fromId, alias: updated.alias, targetId: updated.targetId });
      return updated;
    }
    const id = input.id ?? `rt_${randomUUID().slice(0, 12)}`;
    this.db
      .query(
        "INSERT INTO routes (id, from_id, alias, target_kind, target_id, priority, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, input.fromId, input.alias, input.targetKind, input.targetId, input.priority ?? 100, now);
    const created = this.getRoute(input.fromId, input.alias)!;
    this.appendChange("routes", created.id, "upsert", { fromId: created.fromId, alias: created.alias, targetId: created.targetId });
    return created;
  }

  getRoute(fromId: string, alias: string): Route | null {
    const row = this.db
      .query(`SELECT ${ROUTE_COLS} FROM routes WHERE from_id = ? AND alias = ? ORDER BY priority ASC LIMIT 1`)
      .get(fromId, alias) as Record<string, unknown> | null;
    return row ? hydrateRoute(row) : null;
  }

  listRoutes(fromId?: string, limit = 200): Route[] {
    if (fromId) {
      const rows = this.db
        .query(`SELECT ${ROUTE_COLS} FROM routes WHERE from_id = ? ORDER BY priority ASC, alias ASC LIMIT ?`)
        .all(fromId, clampLimit(limit, 500)) as Record<string, unknown>[];
      return rows.map(hydrateRoute);
    }
    const rows = this.db
      .query(`SELECT ${ROUTE_COLS} FROM routes ORDER BY priority ASC, from_id ASC, alias ASC LIMIT ?`)
      .all(clampLimit(limit, 500)) as Record<string, unknown>[];
    return rows.map(hydrateRoute);
  }

  deleteRoute(fromId: string, alias: string): boolean {
    const existing = this.getRoute(fromId, alias);
    if (!existing) return false;
    this.db.query("DELETE FROM routes WHERE id = ?").run(existing.id);
    this.appendChange("routes", existing.id, "delete");
    return true;
  }

  setAgentActiveSession(agentId: string, sessionId: string): Route {
    return this.upsertRoute({
      fromId: `agent:${agentId}`,
      alias: "active",
      targetKind: "session",
      targetId: sessionId,
      priority: 10,
    });
  }

  getAgentActiveSessionId(agentId: string): string | null {
    const route = this.getRoute(`agent:${agentId}`, "active");
    return route && route.targetKind === "session" ? route.targetId : null;
  }

  // -------------------------------------------------------------------------
  // Messages, Flights (strict CAS + idempotency), and Reply commits
  // -------------------------------------------------------------------------

  reserveFlight(input: ReserveFlightInput): ReserveFlightOutcome {
    const now = Date.now();
    const tx = this.db.transaction((): ReserveFlightOutcome => {
      if (input.requestId) {
        const existingFlightRow = this.db
          .query(`SELECT ${FLIGHT_COLS} FROM flights WHERE sender_id = ? AND request_id = ?`)
          .get(input.senderId, input.requestId) as Record<string, unknown> | null;

        if (existingFlightRow) {
          const existingFlight = hydrateFlight(existingFlightRow);
          if (existingFlight.requestHash && existingFlight.requestHash !== input.requestHash) {
            return { status: "hash_mismatch", existingFlight };
          }
          const existingMsg = this.getMessage(existingFlight.messageId)!;

          // Re-arm ONLY a pre-wire failure (`dispatched_at IS NULL`) so bytes that crossed the wire can NEVER resend!
          if (existingFlight.state === "failed" && existingFlight.dispatchedAt === null) {
            this.db
              .query(
                `UPDATE flights SET
                  session_id = ?,
                  state = 'reserved',
                  owner_epoch = ?,
                  adapter_id = NULL,
                  error_code = NULL,
                  error_message = NULL,
                  started_at = ?,
                  finished_at = NULL
                WHERE id = ? AND state = 'failed' AND dispatched_at IS NULL`,
              )
              .run(input.sessionId, input.ownerEpoch, now, existingFlight.id);
            const rearmed = this.getFlight(existingFlight.id)!;
            this.appendChange("flights", rearmed.id, "upsert", { state: rearmed.state });
            return { status: "rearmed", message: existingMsg, flight: rearmed };
          }

          return { status: "existing", message: existingMsg, flight: existingFlight };
        }
      }

      const messageId = `msg_${randomUUID().slice(0, 12)}`;
      const flightId = `flt_${randomUUID().slice(0, 12)}`;

      // Guard against a prior FYI reusing the same (sender_id, request_id) in `messages`.
      const msgReqId = input.requestId
        ? this.db
            .query("SELECT id FROM messages WHERE sender_id = ? AND request_id = ?")
            .get(input.senderId, input.requestId)
          ? null
          : input.requestId
        : null;

      this.db
        .query(
          `INSERT INTO messages (
            id, conversation_id, session_id, sender_id, role, body, mode, reply_to, request_id, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, 'user', ?, ?, NULL, ?, ?, ?)`,
        )
        .run(
          messageId,
          input.conversationId,
          input.sessionId,
          input.senderId,
          input.body,
          input.mode,
          msgReqId,
          JSON.stringify(input.metadata ?? {}),
          now,
        );

      this.db
        .query(
          `INSERT INTO flights (
            id, message_id, session_id, sender_id, request_id, request_hash, owner_epoch,
            adapter_id, native_turn_id, parent_flight_id, state, output, error_code, error_message,
            started_at, dispatched_at, accepted_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 'reserved', NULL, NULL, NULL, ?, NULL, NULL, NULL)`,
        )
        .run(
          flightId,
          messageId,
          input.sessionId,
          input.senderId,
          input.requestId,
          input.requestHash,
          input.ownerEpoch,
          input.parentFlightId ?? null,
          now,
        );

      const message = this.getMessage(messageId)!;
      const flight = this.getFlight(flightId)!;
      this.appendChange("messages", message.id, "upsert", { conversationId: message.conversationId, role: "user" });
      this.appendChange("flights", flight.id, "upsert", { state: flight.state, sessionId: flight.sessionId });
      return { status: "created", message, flight };
    });

    return tx();
  }

  transitionFlight(
    flightId: string,
    toState: FlightState,
    patch: {
      readonly adapterId?: string | null;
      readonly nativeTurnId?: string | null;
      readonly output?: string | null;
      readonly errorCode?: ErrorCode | null;
      readonly errorMessage?: string | null;
    } = {},
  ): Flight | null {
    const allowed = ALLOWED_FLIGHT_PREDECESSORS[toState];
    if (!allowed || allowed.length === 0) return null;

    const now = Date.now();
    const isTerminal =
      toState === "delivered"
      || toState === "completed"
      || toState === "failed"
      || toState === "cancelled"
      || toState === "uncertain";
    const setDispatched = toState === "dispatched" ? now : null;
    const setAccepted = toState === "running" ? now : null;
    const placeholders = allowed.map(() => "?").join(", ");

    const res = this.db
      .query(
        `UPDATE flights SET
          state = ?,
          adapter_id = COALESCE(?, adapter_id),
          native_turn_id = COALESCE(?, native_turn_id),
          output = COALESCE(?, output),
          error_code = ?,
          error_message = ?,
          dispatched_at = COALESCE(dispatched_at, ?),
          accepted_at = COALESCE(accepted_at, ?),
          finished_at = CASE WHEN ? THEN COALESCE(finished_at, ?) ELSE finished_at END
        WHERE id = ? AND state IN (${placeholders})`,
      )
      .run(
        toState,
        patch.adapterId ?? null,
        patch.nativeTurnId ?? null,
        patch.output ?? null,
        patch.errorCode ?? null,
        patch.errorMessage ?? null,
        setDispatched,
        setAccepted,
        isTerminal ? 1 : 0,
        now,
        flightId,
        ...allowed,
      );

    if (res.changes === 0) return null;
    const updated = this.getFlight(flightId)!;
    this.appendChange("flights", updated.id, "upsert", { state: updated.state, sessionId: updated.sessionId });
    return updated;
  }

  /**
   * Atomically complete/fail/cancel a flight, store the assistant reply message (if any),
   * optionally update the session's nativeId/runtime/status, and close any open gates.
   */
  finalizeFlight(
    flightId: string,
    toState: "completed" | "failed" | "cancelled",
    params: {
      readonly output?: string | null;
      readonly errorCode?: ErrorCode | null;
      readonly errorMessage?: string | null;
      readonly nativeId?: string | null;
      readonly observedRuntime?: Partial<RuntimeConfig>;
      readonly sessionStatus?: SessionStatus;
    } = {},
  ): { readonly flight: Flight; readonly replyMessage: Message | null } | null {
    const tx = this.db.transaction(() => {
      const updated = this.transitionFlight(flightId, toState, {
        output: params.output ?? null,
        errorCode: params.errorCode ?? null,
        errorMessage: params.errorMessage ?? null,
      });
      if (!updated) return null;

      const now = Date.now();
      const promptMsg = this.getMessage(updated.messageId);
      let replyMessage: Message | null = null;

      if (params.output && params.output.trim().length > 0 && promptMsg) {
        const replyId = `msg_${randomUUID().slice(0, 12)}`;
        this.db
          .query(
            `INSERT INTO messages (
              id, conversation_id, session_id, sender_id, role, body, mode, reply_to, request_id, metadata_json, created_at
            ) VALUES (?, ?, ?, ?, 'assistant', ?, 'submit', ?, NULL, ?, ?)`,
          )
          .run(
            replyId,
            promptMsg.conversationId,
            updated.sessionId,
            `session:${updated.sessionId}`,
            params.output,
            promptMsg.id,
            JSON.stringify({ flightId: updated.id }),
            now,
          );
        replyMessage = this.getMessage(replyId);
        if (replyMessage) {
          this.appendChange("messages", replyMessage.id, "upsert", {
            conversationId: replyMessage.conversationId,
            role: "assistant",
            replyTo: promptMsg.id,
          });
        }
      }

      if (params.nativeId) {
        const sess = this.getSession(updated.sessionId);
        if (sess && sess.nativeId !== params.nativeId) {
          // Collision-safe: if another session already owns (harness, nativeId), do NOT roll back finalizeFlight.
          this.bindSessionNativeId(updated.sessionId, params.nativeId, {
            observedRuntime: params.observedRuntime,
          });
        }
      } else if (params.observedRuntime) {
        const sess = this.getSession(updated.sessionId);
        if (sess) {
          const merged = { ...sess.observedRuntime, ...params.observedRuntime };
          this.db
            .query("UPDATE sessions SET observed_runtime_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify(merged), now, updated.sessionId);
        }
      }

      if (params.sessionStatus) {
        this.updateSessionStatus(updated.sessionId, params.sessionStatus);
      }

      // Close any leftover open gates on this flight.
      const gateState: GateState = toState === "cancelled" ? "cancelled" : "expired";
      const leftover = this.db
        .query("SELECT id FROM gates WHERE flight_id = ? AND state = 'open'")
        .all(flightId) as Array<{ id: string }>;
      for (const g of leftover) {
        this.db
          .query("UPDATE gates SET state = ?, resolved_at = ? WHERE id = ? AND state = 'open'")
          .run(gateState, now, g.id);
        this.appendChange("gates", g.id, "upsert", { state: gateState });
      }

      return { flight: updated, replyMessage };
    });

    return tx();
  }

  getFlight(id: string): Flight | null {
    const row = this.db.query(`SELECT ${FLIGHT_COLS} FROM flights WHERE id = ?`).get(id) as Record<string, unknown> | null;
    return row ? hydrateFlight(row) : null;
  }

  findFlightByRequestId(senderId: string, requestId: string): Flight | null {
    const row = this.db
      .query(`SELECT ${FLIGHT_COLS} FROM flights WHERE sender_id = ? AND request_id = ?`)
      .get(senderId, requestId) as Record<string, unknown> | null;
    return row ? hydrateFlight(row) : null;
  }

  getActiveFlightForSession(sessionId: string): Flight | null {
    const row = this.db
      .query(
        `SELECT ${FLIGHT_COLS} FROM flights WHERE session_id = ? AND state IN ('reserved', 'dispatched', 'running', 'waiting') ORDER BY started_at DESC LIMIT 1`,
      )
      .get(sessionId) as Record<string, unknown> | null;
    return row ? hydrateFlight(row) : null;
  }

  listFlights(filter: { readonly sessionId?: string; readonly state?: FlightState; readonly limit?: number } = {}): Flight[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.sessionId) {
      where.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.state) {
      where.push("state = ?");
      params.push(filter.state);
    }
    const sql = `SELECT ${FLIGHT_COLS} FROM flights${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at DESC LIMIT ?`;
    params.push(clampLimit(filter.limit ?? 100, 500));
    const rows = this.db.query(sql).all(...params) as Record<string, unknown>[];
    return rows.map(hydrateFlight);
  }

  getMessage(id: string): Message | null {
    const row = this.db.query(`SELECT ${MESSAGE_COLS} FROM messages WHERE id = ?`).get(id) as Record<string, unknown> | null;
    return row ? hydrateMessage(row) : null;
  }

  listConversationMessages(conversationId: string, limit = 100): Message[] {
    const rows = this.db
      .query(`SELECT ${MESSAGE_COLS} FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(conversationId, clampLimit(limit, 500)) as Record<string, unknown>[];
    return rows.map(hydrateMessage).reverse();
  }

  // -------------------------------------------------------------------------
  // Gates (permissions, questions, operator decisions)
  // -------------------------------------------------------------------------

  openGate(input: {
    readonly id?: string;
    readonly flightId: string;
    readonly sessionId: string;
    readonly kind: GateKind;
    readonly prompt: string;
    readonly options?: readonly GateOption[];
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): Gate {
    const now = Date.now();
    const id = input.id ?? `gate_${randomUUID().slice(0, 12)}`;
    this.db
      .query(
        `INSERT INTO gates (
          id, flight_id, session_id, kind, prompt, options_json, state, answer_json, answered_by, metadata_json, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        input.flightId,
        input.sessionId,
        input.kind,
        input.prompt,
        JSON.stringify(input.options ?? []),
        JSON.stringify(input.metadata ?? {}),
        now,
      );
    const gate = this.getGate(id)!;
    this.appendChange("gates", gate.id, "upsert", { state: "open", flightId: gate.flightId, sessionId: gate.sessionId });
    return gate;
  }

  resolveGate(gateId: string, answer: GateAnswer, answeredBy: string): Gate | null {
    const now = Date.now();
    const nextState: GateState = answer.decision === "deny" ? "denied" : "answered";
    const res = this.db
      .query(
        "UPDATE gates SET state = ?, answer_json = ?, answered_by = ?, resolved_at = ? WHERE id = ? AND state = 'open'",
      )
      .run(nextState, JSON.stringify(answer), answeredBy, now, gateId);
    if (res.changes === 0) return null;
    const gate = this.getGate(gateId)!;
    this.appendChange("gates", gate.id, "upsert", { state: gate.state, flightId: gate.flightId });
    return gate;
  }

  reopenGate(gateId: string): Gate | null {
    const res = this.db
      .query(
        "UPDATE gates SET state = 'open', answer_json = NULL, answered_by = NULL, resolved_at = NULL WHERE id = ? AND state IN ('answered', 'denied')",
      )
      .run(gateId);
    if (res.changes === 0) return null;
    const gate = this.getGate(gateId)!;
    this.appendChange("gates", gate.id, "upsert", { state: "open", flightId: gate.flightId });
    return gate;
  }

  expireOpenGatesForFlight(flightId: string): number {
    const now = Date.now();
    const open = this.db
      .query("SELECT id FROM gates WHERE flight_id = ? AND state = 'open'")
      .all(flightId) as Array<{ id: string }>;
    for (const g of open) {
      this.db
        .query("UPDATE gates SET state = 'expired', resolved_at = ? WHERE id = ? AND state = 'open'")
        .run(now, g.id);
      this.appendChange("gates", g.id, "upsert", { state: "expired" });
    }
    return open.length;
  }

  getGate(id: string): Gate | null {
    const row = this.db.query(`SELECT ${GATE_COLS} FROM gates WHERE id = ?`).get(id) as Record<string, unknown> | null;
    return row ? hydrateGate(row) : null;
  }

  listOpenGates(sessionId?: string, limit = 100): Gate[] {
    if (sessionId) {
      const rows = this.db
        .query(`SELECT ${GATE_COLS} FROM gates WHERE session_id = ? AND state = 'open' ORDER BY created_at DESC LIMIT ?`)
        .all(sessionId, clampLimit(limit, 500)) as Record<string, unknown>[];
      return rows.map(hydrateGate);
    }
    const rows = this.db
      .query(`SELECT ${GATE_COLS} FROM gates WHERE state = 'open' ORDER BY created_at DESC LIMIT ?`)
      .all(clampLimit(limit, 500)) as Record<string, unknown>[];
    return rows.map(hydrateGate);
  }

  // -------------------------------------------------------------------------
  // FYIs / Inbox Deliveries (without forcing a Flight)
  // -------------------------------------------------------------------------

  createFyi(input: {
    readonly conversationId: string;
    readonly sessionId?: string | null;
    readonly senderId: string;
    readonly recipients: readonly string[];
    readonly body: string;
    readonly requestId?: string | null;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): { readonly message: Message; readonly deliveries: readonly DeliveryRecord[] } {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      if (input.requestId) {
        const existingRow = this.db
          .query(`SELECT ${MESSAGE_COLS} FROM messages WHERE sender_id = ? AND request_id = ?`)
          .get(input.senderId, input.requestId) as Record<string, unknown> | null;
        if (existingRow) {
          const message = hydrateMessage(existingRow);
          const dRows = this.db
            .query(`SELECT ${DELIVERY_COLS} FROM deliveries WHERE message_id = ? ORDER BY created_at ASC`)
            .all(message.id) as Record<string, unknown>[];
          return { message, deliveries: dRows.map(hydrateDelivery) };
        }
      }

      const msgId = `msg_${randomUUID().slice(0, 12)}`;
      this.db
        .query(
          `INSERT INTO messages (
            id, conversation_id, session_id, sender_id, role, body, mode, reply_to, request_id, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, 'user', ?, 'submit', NULL, ?, ?, ?)`,
        )
        .run(
          msgId,
          input.conversationId,
          input.sessionId ?? null,
          input.senderId,
          input.body,
          input.requestId ?? null,
          JSON.stringify(input.metadata ?? {}),
          now,
        );
      const message = this.getMessage(msgId)!;
      this.appendChange("messages", message.id, "upsert", { conversationId: message.conversationId, fyi: true });

      const deliveries: DeliveryRecord[] = [];
      for (const recipientId of input.recipients) {
        const delId = `del_${randomUUID().slice(0, 12)}`;
        this.db
          .query(
            "INSERT INTO deliveries (id, message_id, recipient_id, state, lease_until, acked_at, created_at) VALUES (?, ?, ?, 'pending', NULL, NULL, ?)",
          )
          .run(delId, msgId, recipientId, now);
        const row = this.db.query(`SELECT ${DELIVERY_COLS} FROM deliveries WHERE id = ?`).get(delId) as Record<string, unknown>;
        const record = hydrateDelivery(row);
        deliveries.push(record);
        this.appendChange("deliveries", record.id, "upsert", { recipientId, state: "pending" });
      }
      return { message, deliveries };
    });
    return tx();
  }

  ackDelivery(deliveryId: string): DeliveryRecord | null {
    const now = Date.now();
    const res = this.db
      .query("UPDATE deliveries SET state = 'acked', acked_at = ? WHERE id = ? AND state IN ('pending', 'leased')")
      .run(now, deliveryId);
    if (res.changes === 0) return null;
    const row = this.db.query(`SELECT ${DELIVERY_COLS} FROM deliveries WHERE id = ?`).get(deliveryId) as Record<string, unknown>;
    const record = hydrateDelivery(row);
    this.appendChange("deliveries", record.id, "upsert", { state: "acked" });
    return record;
  }

  listInbox(recipientId: string, state: DeliveryState = "pending", limit = 100): DeliveryRecord[] {
    const rows = this.db
      .query(`SELECT ${DELIVERY_COLS} FROM deliveries WHERE recipient_id = ? AND state = ? ORDER BY created_at DESC LIMIT ?`)
      .all(recipientId, state, clampLimit(limit, 500)) as Record<string, unknown>[];
    return rows.map(hydrateDelivery);
  }

  // -------------------------------------------------------------------------
  // Peers (asymmetric public keys ONLY — never store secrets here)
  // -------------------------------------------------------------------------

  upsertPeer(input: UpsertPeerInput): Peer {
    const now = Date.now();
    const existing = this.getPeer(input.nodeId);
    if (existing) {
      this.db
        .query(
          `UPDATE peers SET
            label = ?,
            base_url = ?,
            key_id = ?,
            public_key = ?,
            trust_state = ?,
            last_seen_at = COALESCE(?, last_seen_at),
            updated_at = ?
          WHERE node_id = ?`,
        )
        .run(
          input.label,
          input.baseUrl,
          input.keyId,
          input.publicKey,
          input.trustState ?? existing.trustState,
          input.lastSeenAt ?? null,
          now,
          input.nodeId,
        );
    } else {
      this.db
        .query(
          `INSERT INTO peers (
            node_id, label, base_url, key_id, public_key, trust_state, last_seen_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.nodeId,
          input.label,
          input.baseUrl,
          input.keyId,
          input.publicKey,
          input.trustState ?? "pending",
          input.lastSeenAt ?? null,
          now,
          now,
        );
    }
    const peer = this.getPeer(input.nodeId)!;
    this.appendChange("peers", peer.nodeId, "upsert", { trustState: peer.trustState });
    return peer;
  }

  getPeer(nodeIdOrLabel: string): Peer | null {
    const row = this.db
      .query(`SELECT ${PEER_COLS} FROM peers WHERE node_id = ? OR label = ? LIMIT 1`)
      .get(nodeIdOrLabel, nodeIdOrLabel) as Record<string, unknown> | null;
    return row ? hydratePeer(row) : null;
  }

  listPeers(limit = 200): Peer[] {
    const rows = this.db
      .query(`SELECT ${PEER_COLS} FROM peers ORDER BY label ASC LIMIT ?`)
      .all(clampLimit(limit, 500)) as Record<string, unknown>[];
    return rows.map(hydratePeer);
  }

  // -------------------------------------------------------------------------
  // Durable change log & health counts
  // -------------------------------------------------------------------------

  listChangesSince(sinceSeq: number, limit = 200): ChangeEntry[] {
    const rows = this.db
      .query(`SELECT ${CHANGE_COLS} FROM changes WHERE seq > ? ORDER BY seq ASC LIMIT ?`)
      .all(sinceSeq, clampLimit(limit, 1000)) as Record<string, unknown>[];
    return rows.map(hydrateChange);
  }

  latestChangeSeq(): number {
    const row = this.db.query("SELECT COALESCE(MAX(seq), 0) AS seq FROM changes").get() as { seq: number };
    return row.seq;
  }

  getCounts(): {
    readonly sessions: number;
    readonly agents: number;
    readonly peers: number;
    readonly activeFlights: number;
    readonly openGates: number;
    readonly latestSeq: number;
  } {
    const sessions = (this.db.query("SELECT COUNT(*) AS c FROM sessions").get() as { c: number }).c;
    const agents = (this.db.query("SELECT COUNT(*) AS c FROM agents").get() as { c: number }).c;
    const peers = (this.db.query("SELECT COUNT(*) AS c FROM peers").get() as { c: number }).c;
    const activeFlights = (
      this.db.query("SELECT COUNT(*) AS c FROM flights WHERE state IN ('reserved', 'dispatched', 'running', 'waiting')").get() as { c: number }
    ).c;
    const openGates = (this.db.query("SELECT COUNT(*) AS c FROM gates WHERE state = 'open'").get() as { c: number }).c;
    const latestSeq = this.latestChangeSeq();
    return { sessions, agents, peers, activeFlights, openGates, latestSeq };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } finally {
      this.releaseLock();
    }
  }

  private releaseLock(): void {
    if (!this.lockPath) return;
    try {
      if (existsSync(this.lockPath)) {
        const content = readFileSync(this.lockPath, "utf8").trim();
        if (content === String(process.pid)) {
          unlinkSync(this.lockPath);
        }
      }
    } catch {
      // Ignore unlock races on shutdown.
    }
  }
}

// ---------------------------------------------------------------------------
// Single-writer lockfile & strict JSON hydrators
// ---------------------------------------------------------------------------

function acquireSingleWriterLock(lockPath: string): void {
  // POSIX atomic lockfile creation: write PID to a unique temp file first, then hard-link onto lockPath
  // so no other process can ever observe an empty lockfile between open() and write().
  const tmpPath = `${lockPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, `${process.pid}\n`, { mode: 0o600 });

  const tryLink = (): boolean => {
    try {
      linkSync(tmpPath, lockPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  };

  try {
    if (tryLink()) return;

    let holderPid: number | null = null;
    try {
      const raw = readFileSync(lockPath, "utf8").trim();
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed > 0) holderPid = parsed;
    } catch {
      holderPid = null;
    }

    if (holderPid !== null && isPidAlive(holderPid)) {
      throw new Error(`ScoutStore lock "${lockPath}" is already held by live PID ${holderPid}`);
    }

    // Reclaim stale lockfile from a dead process atomically.
    try {
      unlinkSync(lockPath);
    } catch {
      // Another process may have reclaimed it first.
    }
    if (!tryLink()) {
      throw new Error(`ScoutStore lock "${lockPath}" is held by another writer`);
    }
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup race.
    }
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function clampLimit(value: number, max: number): number {
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.min(Math.floor(value), max);
}

/** Fail-closed JSON parser for security-sensitive fields (policy_json). */
function parseStrictPolicyJson(raw: unknown): SessionPolicy {
  if (typeof raw !== "string") {
    throw new Error("Corrupt policy_json in store: expected string");
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Corrupt policy_json in store: expected object");
  }
  return parsed as SessionPolicy;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function hydrateSession(row: Record<string, unknown>): Session {
  return {
    id: String(row.id),
    authorityNode: String(row.authority_node),
    harness: String(row.harness),
    nativeId: row.native_id === null ? null : String(row.native_id),
    nativeHome: row.native_home === null ? null : String(row.native_home),
    forkedFrom: row.forked_from === null ? null : String(row.forked_from),
    agentId: row.agent_id === null ? null : String(row.agent_id),
    projectDir: String(row.project_dir),
    status: String(row.status) as SessionStatus,
    policy: parseStrictPolicyJson(row.policy_json),
    requestedRuntime: parseJsonObject(row.requested_runtime_json) as RuntimeConfig,
    observedRuntime: parseJsonObject(row.observed_runtime_json) as RuntimeConfig,
    metadata: parseJsonObject(row.metadata_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function hydrateAgent(row: Record<string, unknown>): Agent {
  return {
    id: String(row.id),
    name: String(row.name),
    harness: String(row.harness),
    projectDir: String(row.project_dir),
    runtime: parseJsonObject(row.runtime_json) as RuntimeConfig,
    policy: parseStrictPolicyJson(row.policy_json),
    metadata: parseJsonObject(row.metadata_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function hydrateRoute(row: Record<string, unknown>): Route {
  return {
    id: String(row.id),
    fromId: String(row.from_id),
    alias: String(row.alias),
    targetKind: String(row.target_kind) as Route["targetKind"],
    targetId: String(row.target_id),
    priority: Number(row.priority),
    createdAt: Number(row.created_at),
  };
}

function hydrateMessage(row: Record<string, unknown>): Message {
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    sessionId: row.session_id === null ? null : String(row.session_id),
    senderId: String(row.sender_id),
    role: String(row.role) as Message["role"],
    body: String(row.body),
    mode: String(row.mode) as DeliveryMode,
    replyTo: row.reply_to === null ? null : String(row.reply_to),
    requestId: row.request_id === null ? null : String(row.request_id),
    metadata: parseJsonObject(row.metadata_json),
    createdAt: Number(row.created_at),
  };
}

function hydrateFlight(row: Record<string, unknown>): Flight {
  return {
    id: String(row.id),
    messageId: String(row.message_id),
    sessionId: String(row.session_id),
    senderId: String(row.sender_id),
    requestId: row.request_id === null ? null : String(row.request_id),
    requestHash: row.request_hash === null ? null : String(row.request_hash),
    ownerEpoch: String(row.owner_epoch),
    adapterId: row.adapter_id === null ? null : String(row.adapter_id),
    nativeTurnId: row.native_turn_id === null ? null : String(row.native_turn_id),
    parentFlightId: row.parent_flight_id === null ? null : String(row.parent_flight_id),
    state: String(row.state) as FlightState,
    output: row.output === null ? null : String(row.output),
    errorCode: row.error_code === null ? null : (String(row.error_code) as ErrorCode),
    errorMessage: row.error_message === null ? null : String(row.error_message),
    startedAt: Number(row.started_at),
    dispatchedAt: row.dispatched_at === null || row.dispatched_at === undefined ? null : Number(row.dispatched_at),
    acceptedAt: row.accepted_at === null ? null : Number(row.accepted_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
  };
}

function hydrateGate(row: Record<string, unknown>): Gate {
  return {
    id: String(row.id),
    flightId: String(row.flight_id),
    sessionId: String(row.session_id),
    kind: String(row.kind) as GateKind,
    prompt: String(row.prompt),
    options: parseJsonArray<GateOption>(row.options_json),
    state: String(row.state) as GateState,
    answer: row.answer_json === null ? null : (parseJsonObject(row.answer_json) as GateAnswer),
    answeredBy: row.answered_by === null ? null : String(row.answered_by),
    metadata: parseJsonObject(row.metadata_json),
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at === null ? null : Number(row.resolved_at),
  };
}

function hydrateDelivery(row: Record<string, unknown>): DeliveryRecord {
  return {
    id: String(row.id),
    messageId: String(row.message_id),
    recipientId: String(row.recipient_id),
    state: String(row.state) as DeliveryState,
    leaseUntil: row.lease_until === null ? null : Number(row.lease_until),
    ackedAt: row.acked_at === null ? null : Number(row.acked_at),
    createdAt: Number(row.created_at),
  };
}

function hydratePeer(row: Record<string, unknown>): Peer {
  return {
    nodeId: String(row.node_id),
    label: String(row.label),
    baseUrl: String(row.base_url),
    keyId: String(row.key_id),
    publicKey: String(row.public_key),
    trustState: String(row.trust_state) as TrustState,
    lastSeenAt: row.last_seen_at === null ? null : Number(row.last_seen_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function hydrateChange(row: Record<string, unknown>): ChangeEntry {
  return {
    seq: Number(row.seq),
    epoch: String(row.epoch),
    collection: String(row.collection) as ChangeEntry["collection"],
    entityId: String(row.entity_id),
    rev: Number(row.rev),
    op: String(row.op) as ChangeEntry["op"],
    payload: row.payload_json === null ? undefined : parseJsonObject(row.payload_json),
    at: Number(row.at),
  };
}

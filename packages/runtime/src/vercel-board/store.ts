import { VERCEL_BOARD_LABELS, type ScoutDeliverRequest, type VercelBoardPlanLineage } from "@openscout/protocol";
import type { ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { VERCEL_BOARD_ROOM_ROUTER_SQL } from "./schema.js";

/** `blocked`: the flight waits on a person, the board holds the task, and the claim has ended. */
type VercelBoardCustodyState = "claiming" | "claim_unknown" | "held" | "blocked" | "settling" | "settled" | "lost";
export type VercelBoardSettleOutcome = "completed" | "failed" | "released";
/** How a row ended. A blocked claim ends without a settle; the flight carries on in a new row. */
type VercelBoardCustodyOutcome = VercelBoardSettleOutcome | "blocked";

export interface VercelBoardCustodyRow {
  connectionId: string;
  taskId: string;
  attemptId: string;
  epoch: number | null;
  /** Raw: the runtime presents it to Board. Never in status, logs or records. */
  token: string | null;
  until: number | null;
  leaseSeconds: number;
  agentId: string;
  workId: string;
  startedBy: string;
  /** The Board profile the claim was made as: a role, or the agent's own profile. Null on rows from before roles. */
  profile: string | null;
  /** Who asked the agent for the work: the operator when they picked the agent, else the task's author. Null on older rows. */
  requestedBy?: string | null;
  flightId: string | null;
  state: VercelBoardCustodyState;
  outcome: VercelBoardCustodyOutcome | null;
  /** The agent's result, kept from the first settle attempt so a retry or a re-claim sends the same one. */
  result: string | null;
  detail: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface VercelBoardOutboxRow {
  connectionId: string;
  clientId: string;
  lane: string;
  kind: "post" | "plan";
  request: unknown;
  state: "pending" | "unknown" | "done" | "failed";
  attempts: number;
  response: unknown;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

type CustodySql = {
  connection_id: string; task_id: string; attempt_id: string; epoch: number | null; token: string | null; until: number | null;
  lease_seconds: number; agent_id: string; work_id: string; started_by: string; profile: string | null; requested_by?: string | null; flight_id: string | null; state: VercelBoardCustodyState;
  outcome: VercelBoardCustodyOutcome | null; result: string | null; detail: string | null; created_at: number; updated_at: number;
};
type OutboxSql = {
  connection_id: string; client_id: string; lane: string; kind: "post" | "plan"; request: string; state: VercelBoardOutboxRow["state"];
  attempts: number; response: string | null; error: string | null; created_at: number; updated_at: number;
};

const custody = (row: CustodySql): VercelBoardCustodyRow => ({
  connectionId: row.connection_id, taskId: row.task_id, attemptId: row.attempt_id, epoch: row.epoch, token: row.token, until: row.until,
  leaseSeconds: row.lease_seconds, agentId: row.agent_id, workId: row.work_id, startedBy: row.started_by, profile: row.profile, requestedBy: row.requested_by ?? null, flightId: row.flight_id,
  state: row.state, outcome: row.outcome, result: row.result, detail: row.detail, createdAt: row.created_at, updatedAt: row.updated_at,
});
const outbox = (row: OutboxSql): VercelBoardOutboxRow => ({
  connectionId: row.connection_id, clientId: row.client_id, lane: row.lane, kind: row.kind, request: JSON.parse(row.request),
  state: row.state, attempts: row.attempts, response: row.response ? JSON.parse(row.response) : null, error: row.error,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

/** A batch commit lost the compare-and-set: another follower moved the cursor. */
export class VercelBoardCursorConflictError extends Error {
  constructor(readonly connectionId: string, readonly channel: string) {
    super(`vercel_board_cursor_conflict: the cursor for ${channel} moved under this follower`);
    this.name = "VercelBoardCursorConflictError";
  }
}

const ACTIVE_CUSTODY: VercelBoardCustodyState[] = ["claiming", "claim_unknown", "held", "blocked", "settling"];

type VercelBoardDeclaredRole = { agentId: string; role: string; declaredBy: string; declaredAt: number };

/** One notice to a plan's lead. It is saved before it is sent, so every retry sends the same request. */
export interface VercelBoardPendingNotice {
  /** The lead it addresses. It is never sent to anyone else. */
  lead: string;
  /** The last event it covers: where the cursor goes once the runtime takes it. */
  through: number;
  request: ScoutDeliverRequest & { requestId: string };
  /** The runtime recorded that it did not take this request. Sending it again only replays that answer. */
  refused?: boolean;
  /** The operator named a lead, the same one or another, after this was written. */
  reassigned?: boolean;
}

/** A plan the lead loop follows. */
export interface VercelBoardLeadRow {
  planId: string;
  channel: string;
  lead: string | null;
  lineage: VercelBoardPlanLineage | null;
  /** Direct edits only. Notices, task progress and confirmations leave these alone. */
  leadRevision: number;
  lineageRevision: number;
  cursor: number;
  done: boolean;
  lastNoticeAt: number | null;
  lastError: string | null;
  createdAt: number;
  pending: VercelBoardPendingNotice | null;
}
type LeadSql = {
  plan_id: string; channel: string; lead: string | null; lineage_json: string | null; pending_json: string | null; cursor: number; done: number;
  lead_revision: number; lineage_revision: number;
  last_notice_at: number | null; last_error: string | null; created_at: number;
};
type LeadPatch = { cursor?: number; done?: boolean; lastNoticeAt?: number; lastError?: string | null; pending?: VercelBoardPendingNotice | null };
const LEAD_COLUMNS = "plan_id, channel, lead, lineage_json, pending_json, lead_revision, lineage_revision, cursor, done, last_notice_at, last_error, created_at";

export type PlanFollow = Pick<VercelBoardLeadRow, "planId" | "channel" | "lead" | "cursor"> & {
  /** Saved with the original post. Older outbox rows have neither revision. */
  leadRevision?: number;
  lineageRevision?: number;
  lineage?: VercelBoardPlanLineage | null;
};

function parseLineageJson(raw: string | null | undefined): VercelBoardPlanLineage | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as VercelBoardPlanLineage : null;
  } catch {
    return null;
  }
}

function leadRow(row: LeadSql): VercelBoardLeadRow {
  const pending = row.pending_json ? JSON.parse(row.pending_json) as VercelBoardPendingNotice : null;
  return {
    planId: row.plan_id, channel: row.channel, lead: row.lead, lineage: parseLineageJson(row.lineage_json), cursor: row.cursor, done: row.done === 1,
    leadRevision: row.lead_revision, lineageRevision: row.lineage_revision,
    lastNoticeAt: row.last_notice_at, lastError: row.last_error, createdAt: row.created_at,
    // An older build moves the cursor and leaves this column alone: a notice behind the cursor is over.
    pending: pending && pending.through > row.cursor ? pending : null,
  };
}

export class VercelBoardStore {
  private written<T>(row: T | null): T {
    if (!row) throw new Error("Board write did not leave a row");
    return row;
  }

  /*
   * Connections known to have no active custody or no queued writes. The
   * connection's runtime is the only writer of these tables (the host lock
   * fences other processes), so a quiet connection needs no query until this store writes
   * a row that ends the quiet. Idle timers then cost no SQL at all.
   */
  private readonly quietCustody = new Set<string>();
  private readonly quietOutbox = new Set<string>();
  private roomRouterTablesEnsured = false;

  constructor(private readonly database: ControlPlaneSqliteTransactionalDatabase, private readonly now = Date.now) {}

  private ensureRoomRouterTables(): void {
    if (this.roomRouterTablesEnsured) return;
    this.database.exec(VERCEL_BOARD_ROOM_ROUTER_SQL);
    this.roomRouterTablesEnsured = true;
  }

  cursor(connectionId: string, channel: string): { cursor: string; updatedAt: number; lastDeltaAt: number | null } | null {
    const row = this.database.query<{ cursor: string; updated_at: number; last_delta_at: number | null }>(
      "SELECT cursor, updated_at, last_delta_at FROM vercel_board_cursors WHERE connection_id = ?1 AND channel = ?2").get(connectionId, channel);
    return row ? { cursor: row.cursor, updatedAt: row.updated_at, lastDeltaAt: row.last_delta_at } : null;
  }

  /**
   * Commit a read in one transaction: compare-and-set the cursor from `from`
   * to `to`, and apply the read's changes to the mirror. A lost
   * compare-and-set applies nothing, so the next read replays the same events.
   */
  commit<T>(input: { connectionId: string; channel: string; from: string | null; to: string; delta: boolean; apply: () => T }): T {
    return this.database.transaction(() => {
      const current = this.cursor(input.connectionId, input.channel);
      if ((current?.cursor ?? null) !== input.from) throw new VercelBoardCursorConflictError(input.connectionId, input.channel);
      const result = input.apply();
      const at = this.now();
      this.database.query(`INSERT INTO vercel_board_cursors (connection_id, channel, cursor, last_delta_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
        ON CONFLICT (connection_id, channel) DO UPDATE SET cursor = excluded.cursor, last_delta_at = COALESCE(excluded.last_delta_at, vercel_board_cursors.last_delta_at), updated_at = excluded.updated_at`)
        .run(input.connectionId, input.channel, input.to, input.delta ? at : null, at);
      return result;
    })();
  }

  /** Drop a channel's cursor so the next read reconciles and then follows from the head. */
  dropCursor(connectionId: string, channel: string): void {
    this.database.query("DELETE FROM vercel_board_cursors WHERE connection_id = ?1 AND channel = ?2").run(connectionId, channel);
  }

  insertCustody(row: Omit<VercelBoardCustodyRow, "createdAt" | "updatedAt">): void {
    this.quietCustody.delete(row.connectionId);
    const at = this.now();
    this.database.query(`INSERT INTO vercel_board_custody (connection_id, task_id, attempt_id, epoch, token, until, lease_seconds, agent_id, work_id, started_by, profile, requested_by, flight_id, state, outcome, result, detail, created_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18)`).run(
      row.connectionId, row.taskId, row.attemptId, row.epoch, row.token, row.until, row.leaseSeconds, row.agentId, row.workId,
      row.startedBy, row.profile, row.requestedBy ?? null, row.flightId, row.state, row.outcome, row.result, row.detail, at);
  }

  updateCustody(connectionId: string, attemptId: string, patch: Partial<Pick<VercelBoardCustodyRow, "epoch" | "token" | "until" | "leaseSeconds" | "flightId" | "state" | "outcome" | "result" | "detail">>): void {
    const columns: Record<string, string> = { epoch: "epoch", token: "token", until: "until", leaseSeconds: "lease_seconds", flightId: "flight_id", state: "state", outcome: "outcome", result: "result", detail: "detail" };
    const keys = Object.keys(patch).filter(key => key in columns) as (keyof typeof patch)[];
    if (!keys.length) return;
    if (patch.state && ACTIVE_CUSTODY.includes(patch.state)) this.quietCustody.delete(connectionId);
    const sets = keys.map((key, index) => `${columns[key]} = ?${index + 3}`).join(", ");
    this.database.query(`UPDATE vercel_board_custody SET ${sets}, updated_at = ?${keys.length + 3} WHERE connection_id = ?1 AND attempt_id = ?2`)
      .run(connectionId, attemptId, ...keys.map(key => patch[key] ?? null), this.now());
  }

  custody(connectionId: string, attemptId: string): VercelBoardCustodyRow | null {
    const row = this.database.query<CustodySql>("SELECT * FROM vercel_board_custody WHERE connection_id = ?1 AND attempt_id = ?2").get(connectionId, attemptId);
    return row ? custody(row) : null;
  }

  /** The newest attempt on a task, settled or not. */
  latestCustody(connectionId: string, taskId: string): VercelBoardCustodyRow | null {
    const row = this.database.query<CustodySql>("SELECT * FROM vercel_board_custody WHERE connection_id = ?1 AND task_id = ?2 ORDER BY created_at DESC, rowid DESC LIMIT 1").get(connectionId, taskId);
    return row ? custody(row) : null;
  }

  /**
   * Forget everything Scout copied from the board behind a connection: the
   * copy, its cursors, hand-offs, promotions, claims, plans, thread
   * subscriptions and pending writes. Declared roles stay: they are Scout's.
   * For a board that is no longer the one the connection first read.
   */
  resetBoardCopy(connectionId: string): void {
    this.database.transaction(() => {
      for (const table of ["vercel_board_cursors", "vercel_board_messages", "vercel_board_task_events", "vercel_board_promotions", "vercel_board_custody",
        "vercel_board_leads", "vercel_board_thread_subscriptions", "vercel_board_handled_messages", "vercel_board_outbox"]) {
        this.database.query(`DELETE FROM ${table} WHERE connection_id = ?1`).run(connectionId);
      }
    })();
  }

  /** How many of Scout's claims on a task in a row ended because Scout's own dispatch failed, newest first. */
  dispatchFailures(connectionId: string, taskId: string, marker: string): number {
    const rows = this.database.query<{ detail: string | null }>("SELECT detail FROM vercel_board_custody WHERE connection_id = ?1 AND task_id = ?2 ORDER BY created_at DESC, rowid DESC LIMIT 20").all(connectionId, taskId);
    let count = 0;
    for (const row of rows) { if (!row.detail?.startsWith(marker)) break; count++; }
    return count;
  }

  /** The custody row for exactly this epoch: how a replayed `task.completed` is matched to Scout's claim. */
  custodyForEpoch(connectionId: string, taskId: string, epoch: number): VercelBoardCustodyRow | null {
    const row = this.database.query<CustodySql>("SELECT * FROM vercel_board_custody WHERE connection_id = ?1 AND task_id = ?2 AND epoch = ?3").get(connectionId, taskId, epoch);
    return row ? custody(row) : null;
  }

  activeCustody(connectionId: string): VercelBoardCustodyRow[] {
    if (this.quietCustody.has(connectionId)) return [];
    const rows = this.database.query<CustodySql>(`SELECT * FROM vercel_board_custody WHERE connection_id = ?1 AND state IN (${ACTIVE_CUSTODY.map(s => `'${s}'`).join(", ")}) ORDER BY created_at`)
      .all(connectionId).map(custody);
    if (!rows.length) this.quietCustody.add(connectionId);
    return rows;
  }

  /** Called inside the outbox transaction. Confirmation can arrive after a handoff or a clear. */
  private followPlan(row: PlanFollow & { connectionId: string }): void {
    const current = this.plan(row.connectionId, row.planId);
    // Values alone miss a handoff away and back. Older rows without a
    // revision conservatively defer to the assignment already on file.
    const lead = current && current.leadRevision !== row.leadRevision ? current.lead : row.lead;
    const lineage = current?.lineage && row.lineage
      ? current.lineageRevision === row.lineageRevision
        ? { ...current.lineage, ...row.lineage }
        : { ...row.lineage, ...current.lineage }
      : row.lineage;
    const lineageJson = lineage ? JSON.stringify(lineage) : null;
    this.database.query(`INSERT INTO vercel_board_leads (connection_id, plan_id, channel, lead, lineage_json, cursor, done, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?7)
      ON CONFLICT (connection_id, plan_id) DO UPDATE SET
        lead = COALESCE(excluded.lead, vercel_board_leads.lead),
        lineage_json = COALESCE(excluded.lineage_json, vercel_board_leads.lineage_json),
        done = 0,
        updated_at = excluded.updated_at`)
      .run(row.connectionId, row.planId, row.channel, lead, lineageJson, row.cursor, this.now());
  }

  /** One plan this connection follows, or null if not yet tracked. */
  plan(connectionId: string, planId: string): VercelBoardLeadRow | null {
    const row = this.database.query<LeadSql>(`SELECT ${LEAD_COLUMNS} FROM vercel_board_leads WHERE connection_id = ?1 AND plan_id = ?2`).get(connectionId, planId);
    return row ? leadRow(row) : null;
  }

  /** Attach, migrate, or clear a plan's lead and/or merge factual lineage fields. */
  setPlanLead(input: {
    connectionId: string;
    planId: string;
    channel?: string;
    lead?: string | null;
    lineage?: VercelBoardPlanLineage;
    initialCursor?: number;
  }): VercelBoardLeadRow {
    const existing = this.plan(input.connectionId, input.planId);
    const at = this.now();
    const named = input.lead !== undefined;
    const annotated = input.lineage !== undefined;
    if (!existing) {
      const channel = input.channel;
      const lead = input.lead ?? null;
      const lineageJson = input.lineage ? JSON.stringify(input.lineage) : null;
      const cursor = input.initialCursor ?? 0;
      this.database.query(`INSERT INTO vercel_board_leads (connection_id, plan_id, channel, lead, lineage_json, cursor, done, created_at, updated_at, lead_revision, lineage_revision)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?7, ?8, ?9)`)
        .run(input.connectionId, input.planId, channel, lead, lineageJson, cursor, at, Number(named), Number(annotated));
      return this.written(this.plan(input.connectionId, input.planId));
    }
    const nextLead = input.lead !== undefined ? input.lead : existing.lead;
    const mergedLineage = input.lineage
      ? { ...(existing.lineage ?? {}), ...input.lineage }
      : existing.lineage;
    const lineageJson = mergedLineage ? JSON.stringify(mergedLineage) : null;
    // Naming a lead answers a refusal, even with the same lead: the notice it left may be written again.
    const pending = existing.pending && named ? { ...existing.pending, reassigned: true } : existing.pending;
    this.database.query(`UPDATE vercel_board_leads
      SET lead = ?3, lineage_json = ?4, last_error = ?5, pending_json = ?6, updated_at = ?7,
          lead_revision = lead_revision + ?8, lineage_revision = lineage_revision + ?9
      WHERE connection_id = ?1 AND plan_id = ?2`)
      .run(input.connectionId, input.planId, nextLead, lineageJson, named ? null : existing.lastError,
        pending && JSON.stringify(pending), at, Number(named), Number(annotated));
    return this.written(this.plan(input.connectionId, input.planId));
  }

  /** A finished plan can gain tasks. Keep its cursor, and only reopen it for newer events on its own roots. */
  reopenPlansWithUnreadEvents(connectionId: string, taskIds?: string[]): void {
    const filter = taskIds ? "AND e.task_id IN (SELECT value FROM json_each(?2))" : "";
    this.database.query(`UPDATE vercel_board_leads AS p SET done = 0
      FROM vercel_board_task_events e JOIN vercel_board_messages m
        ON m.connection_id = e.connection_id AND m.message_id = e.task_id
      WHERE p.connection_id = ?1 AND p.done = 1 AND e.connection_id = p.connection_id AND e.rowid > p.cursor
        AND m.origin = 'scout' AND json_extract(m.labels_json, '$."${VERCEL_BOARD_LABELS.plan}"') = p.plan_id ${filter}`)
      .run(connectionId, ...(taskIds ? [JSON.stringify(taskIds)] : []));
  }

  /** The plans a connection follows, newest first. */
  plans(connectionId: string): VercelBoardLeadRow[] {
    return this.database.query<LeadSql>(`SELECT ${LEAD_COLUMNS} FROM vercel_board_leads WHERE connection_id = ?1 ORDER BY created_at DESC, rowid DESC`)
      .all(connectionId).map(leadRow);
  }

  updatePlan(connectionId: string, planId: string, patch: LeadPatch): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    if (patch.cursor !== undefined) { sets.push(`cursor = ?${values.length + 3}`); values.push(patch.cursor); }
    if (patch.done !== undefined) { sets.push(`done = ?${values.length + 3}`); values.push(patch.done ? 1 : 0); }
    if (patch.lastNoticeAt !== undefined) { sets.push(`last_notice_at = ?${values.length + 3}`); values.push(patch.lastNoticeAt); }
    if (patch.lastError !== undefined) { sets.push(`last_error = ?${values.length + 3}`); values.push(patch.lastError); }
    if (patch.pending !== undefined) { sets.push(`pending_json = ?${values.length + 3}`); values.push(patch.pending && JSON.stringify(patch.pending)); }
    sets.push(`updated_at = ?${values.length + 3}`); values.push(this.now());
    this.database.query(`UPDATE vercel_board_leads SET ${sets.join(", ")} WHERE connection_id = ?1 AND plan_id = ?2`).run(connectionId, planId, ...values);
  }

  /** Update a plan only if its lead, cursor and notice are still the ones that were read. False: something else moved it. */
  updatePlanAsRead(connectionId: string, read: VercelBoardLeadRow, patch: LeadPatch): boolean {
    return this.database.transaction(() => {
      const row = this.plan(connectionId, read.planId);
      if (!row || row.lead !== read.lead || row.leadRevision !== read.leadRevision
        || row.cursor !== read.cursor || row.pending?.request.requestId !== read.pending?.request.requestId) return false;
      this.updatePlan(connectionId, read.planId, patch);
      return true;
    })();
  }

  /** Record the runtime's answer to a notice. Taken moves the cursor past it in the same write; a refusal keeps it, with the reason. */
  settleNotice(connectionId: string, planId: string, requestId: string, refusal?: string): void {
    this.database.transaction(() => {
      const pending = this.plan(connectionId, planId)?.pending;
      if (pending?.request.requestId !== requestId) return;
      this.updatePlan(connectionId, planId, refusal === undefined
        ? { cursor: pending.through, pending: null, lastNoticeAt: this.now(), lastError: null }
        : { pending: { ...pending, refused: true }, lastError: refusal });
    })();
  }

  declareRole(connectionId: string, agentId: string, role: string, declaredBy: string): void {
    this.database.query(`INSERT INTO vercel_board_roles (connection_id, agent_id, role, declared_by, declared_at) VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT (connection_id, agent_id, role) DO NOTHING`).run(connectionId, agentId, role, declaredBy, this.now());
  }

  removeRole(connectionId: string, agentId: string, role: string): void {
    this.database.query("DELETE FROM vercel_board_roles WHERE connection_id = ?1 AND agent_id = ?2 AND role = ?3").run(connectionId, agentId, role);
  }

  /** The declared roles on a connection, oldest first: the matcher's order. */
  declaredRoles(connectionId: string, role?: string): VercelBoardDeclaredRole[] {
    return this.database.query<{ agent_id: string; role: string; declared_by: string; declared_at: number }>(
      `SELECT agent_id, role, declared_by, declared_at FROM vercel_board_roles WHERE connection_id = ?1 ${role ? "AND role = ?2" : ""} ORDER BY declared_at, rowid`)
      .all(...(role ? [connectionId, role] : [connectionId]))
      .map(row => ({ agentId: row.agent_id, role: row.role, declaredBy: row.declared_by, declaredAt: row.declared_at }));
  }

  custodyCounts(connectionId: string): { held: number; blocked: number; settling: number; settled: number; lost: number } {
    const rows = this.database.query<{ state: VercelBoardCustodyState; n: number }>("SELECT state, COUNT(*) AS n FROM vercel_board_custody WHERE connection_id = ?1 GROUP BY state").all(connectionId);
    const count = (...states: VercelBoardCustodyState[]) => rows.filter(row => states.includes(row.state)).reduce((sum, row) => sum + row.n, 0);
    return { held: count("claiming", "held"), blocked: count("blocked"), settling: count("settling", "claim_unknown"), settled: count("settled"), lost: count("lost") };
  }

  enqueue(row: { connectionId: string; clientId: string; lane: string; kind: "post" | "plan"; request: unknown }): VercelBoardOutboxRow {
    this.quietOutbox.delete(row.connectionId);
    const at = this.now();
    this.database.query(`INSERT INTO vercel_board_outbox (connection_id, client_id, lane, kind, request, state, attempts, created_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6, ?6) ON CONFLICT (connection_id, client_id) DO NOTHING`).run(
      row.connectionId, row.clientId, row.lane, row.kind, JSON.stringify(row.request), at);
    return this.written(this.outboxRow(row.connectionId, row.clientId));
  }

  outboxRow(connectionId: string, clientId: string): VercelBoardOutboxRow | null {
    const row = this.database.query<OutboxSql>("SELECT * FROM vercel_board_outbox WHERE connection_id = ?1 AND client_id = ?2").get(connectionId, clientId);
    return row ? outbox(row) : null;
  }

  /** The oldest unfinished write in a lane. A lane sends one write at a time, in order. */
  laneHead(connectionId: string, lane: string): VercelBoardOutboxRow | null {
    const row = this.database.query<OutboxSql>("SELECT * FROM vercel_board_outbox WHERE connection_id = ?1 AND lane = ?2 AND state IN ('pending', 'unknown') ORDER BY created_at, rowid LIMIT 1").get(connectionId, lane);
    return row ? outbox(row) : null;
  }

  pendingLanes(connectionId: string): string[] {
    if (this.quietOutbox.has(connectionId)) return [];
    const lanes = this.database.query<{ lane: string }>("SELECT DISTINCT lane FROM vercel_board_outbox WHERE connection_id = ?1 AND state IN ('pending', 'unknown')").all(connectionId).map(row => row.lane);
    if (!lanes.length) this.quietOutbox.add(connectionId);
    return lanes;
  }

  /** A confirmed batch and the lead's subscription become visible together. */
  finishOutbox(row: VercelBoardOutboxRow, response: unknown): void {
    this.database.transaction(() => {
      if (row.kind === "plan") {
        // A legacy replay may have attached the lead while the remote read-back was in flight.
        const current = this.written(this.outboxRow(row.connectionId, row.clientId));
        const { follow } = current.request as { follow?: PlanFollow };
        if (current.state !== "done" && follow) this.followPlan({ connectionId: row.connectionId, ...follow });
      }
      this.markOutbox(row.connectionId, row.clientId, { state: "done", response });
    })();
  }

  /** On explicit replay, older batches can recover the lead their original row did not store. */
  adoptLegacyPlan(row: VercelBoardOutboxRow, follow: PlanFollow): void {
    if ((row.request as { follow?: PlanFollow }).follow) return;
    this.database.transaction(() => {
      const current = this.written(this.outboxRow(row.connectionId, row.clientId));
      const request = current.request as { channel: string; tasks: { labels?: Record<string, string> }[]; follow?: PlanFollow };
      if (request.follow || request.channel !== follow.channel || request.tasks[0]?.labels?.["scout.plan"] !== follow.planId) return;
      // Start at the beginning of this plan's history. An existing subscription keeps its cursor.
      const saved = { ...request, follow: { ...follow, cursor: 0 } };
      this.database.query("UPDATE vercel_board_outbox SET request = ?3 WHERE connection_id = ?1 AND client_id = ?2")
        .run(row.connectionId, row.clientId, JSON.stringify(saved));
      if (current.state === "done") this.followPlan({ connectionId: row.connectionId, ...saved.follow });
    })();
  }

  markOutbox(connectionId: string, clientId: string, patch: { state: VercelBoardOutboxRow["state"]; response?: unknown; error?: string; attempt?: boolean }): void {
    if (patch.state === "pending" || patch.state === "unknown") this.quietOutbox.delete(connectionId);
    this.database.query(`UPDATE vercel_board_outbox SET state = ?3, response = COALESCE(?4, response), error = ?5, attempts = attempts + ?6, updated_at = ?7
      WHERE connection_id = ?1 AND client_id = ?2`).run(connectionId, clientId, patch.state,
      patch.response === undefined ? null : JSON.stringify(patch.response), patch.error ?? null, patch.attempt ? 1 : 0, this.now());
  }

  outboxCounts(connectionId: string): { pending: number; unknown: number; failed: number } {
    const rows = this.database.query<{ state: string; n: number }>("SELECT state, COUNT(*) AS n FROM vercel_board_outbox WHERE connection_id = ?1 GROUP BY state").all(connectionId);
    const count = (state: string) => rows.find(row => row.state === state)?.n ?? 0;
    return { pending: count("pending"), unknown: count("unknown"), failed: count("failed") };
  }

  /** Subscribe a local agent to replies on a thread root. Idempotent. */
  subscribeThread(connectionId: string, channel: string, threadRootId: string, agentId: string): void {
    this.ensureRoomRouterTables();
    this.database.query(`INSERT INTO vercel_board_thread_subscriptions (connection_id, channel, thread_root_id, agent_id, subscribed_at)
      VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (connection_id, thread_root_id, agent_id) DO NOTHING`)
      .run(connectionId, channel, threadRootId, agentId, this.now());
  }

  /** Remove a local agent's subscription to a thread root. */
  unsubscribeThread(connectionId: string, threadRootId: string, agentId: string): void {
    this.ensureRoomRouterTables();
    this.database.query("DELETE FROM vercel_board_thread_subscriptions WHERE connection_id = ?1 AND thread_root_id = ?2 AND agent_id = ?3")
      .run(connectionId, threadRootId, agentId);
  }

  /** Agents subscribed to a thread root, oldest subscription first. */
  threadSubscribers(connectionId: string, threadRootId: string): string[] {
    this.ensureRoomRouterTables();
    return this.database.query<{ agent_id: string }>(
      "SELECT agent_id FROM vercel_board_thread_subscriptions WHERE connection_id = ?1 AND thread_root_id = ?2 ORDER BY subscribed_at, rowid",
    ).all(connectionId, threadRootId).map(row => row.agent_id);
  }

  /** Number of distinct threads with at least one local agent subscription on this connection. */
  subscribedThreadCount(connectionId: string): number {
    this.ensureRoomRouterTables();
    return this.database.query<{ n: number }>(
      "SELECT COUNT(DISTINCT thread_root_id) AS n FROM vercel_board_thread_subscriptions WHERE connection_id = ?1",
    ).get(connectionId)?.n ?? 0;
  }

  /** Whether a message wake has already been durably handled for `(connectionId, agentId, messageId)`. */
  isMessageHandled(connectionId: string, agentId: string, messageId: string): boolean {
    this.ensureRoomRouterTables();
    return Boolean(this.database.query<{ hit: number }>(
      "SELECT 1 AS hit FROM vercel_board_handled_messages WHERE connection_id = ?1 AND agent_id = ?2 AND message_id = ?3",
    ).get(connectionId, agentId, messageId));
  }

  /** Record that `(connectionId, agentId, messageId)` has been handled. Returns true if newly inserted. */
  markMessageHandled(connectionId: string, agentId: string, messageId: string): boolean {
    this.ensureRoomRouterTables();
    const result = this.database.query(`INSERT INTO vercel_board_handled_messages (connection_id, agent_id, message_id, handled_at)
      VALUES (?1, ?2, ?3, ?4) ON CONFLICT (connection_id, agent_id, message_id) DO NOTHING`)
      .run(connectionId, agentId, messageId, this.now());
    return Number((result as { changes?: number } | null)?.changes ?? 0) > 0;
  }

  /** Durably record a batch of handled messages for one `(connectionId, agentId)` in one transaction. */
  markMessagesHandled(connectionId: string, agentId: string, messageIds: readonly string[]): void {
    if (!messageIds.length) return;
    this.ensureRoomRouterTables();
    const at = this.now();
    this.database.transaction(() => {
      const stmt = this.database.query(`INSERT INTO vercel_board_handled_messages (connection_id, agent_id, message_id, handled_at)
        VALUES (?1, ?2, ?3, ?4) ON CONFLICT (connection_id, agent_id, message_id) DO NOTHING`);
      for (const messageId of messageIds) {
        stmt.run(connectionId, agentId, messageId, at);
      }
    })();
  }
}

import { createHash, randomUUID } from "node:crypto";
import type { ScoutAttribution } from "@openscout/protocol";
import type { ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";
import type { SessionControlAuthorityTier } from "./session-control-authority.js";

export type SessionControlIntent = "queue" | "steer" | "interrupt" | "cancel";

export type SessionControlStatus =
  | "queued"
  | "claimed"
  | "submitted"
  | "accepted"
  | "confirmed"
  | "uncertain"
  | "refused_nothing_sent"
  | "blocked"
  | "stale"
  | "expired"
  | "cancelled";

export type SessionControlRung =
  | "managed_protocol"
  | "codex_daemon"
  | "claude_channel"
  | "mcp_event"
  | "hook_post_tool"
  | "leased_gui"
  | "terminal_host"
  | "tmux_fallback";

export interface SessionControlOperationRecord {
  id: string;
  requestId: string;
  sessionId: string;
  intent: SessionControlIntent;
  urgent: boolean;
  allowUiFallback: boolean;
  prompt: string | null;
  promptDigest: string;
  reason: string | null;
  expectedTurnId: string | null;
  authorityTier: SessionControlAuthorityTier;
  actorId: string;
  requesterSessionId: string | null;
  attribution: ScoutAttribution;
  targetHarness: string | null;
  targetHolder: string | null;
  status: SessionControlStatus;
  rung: SessionControlRung | null;
  leaseId: string | null;
  leaseExpiresAt: number | null;
  method: string | null;
  transport: string | null;
  detail: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EnqueueSessionControlInput {
  requestId?: string;
  sessionId: string;
  intent: SessionControlIntent;
  urgent?: boolean;
  allowUiFallback?: boolean;
  prompt?: string | null;
  reason?: string | null;
  expectedTurnId?: string | null;
  authorityTier: SessionControlAuthorityTier;
  attribution: ScoutAttribution;
  requesterSessionId?: string | null;
  targetHarness?: string | null;
  targetHolder?: string | null;
}

export class SessionControlConflictError extends Error {
  readonly status = 409;
  readonly code = "control_request_id_conflict";
  constructor(message: string) {
    super(message);
    this.name = "SessionControlConflictError";
  }
}

const SESSION_CONTROL_OPERATIONS_SQL = `
CREATE TABLE IF NOT EXISTS session_control_operations (
  id                   TEXT PRIMARY KEY,
  request_id           TEXT NOT NULL,
  session_id           TEXT NOT NULL,
  intent               TEXT NOT NULL,
  urgent               INTEGER NOT NULL DEFAULT 0,
  allow_ui_fallback    INTEGER NOT NULL DEFAULT 1,
  prompt               TEXT,
  prompt_digest        TEXT NOT NULL,
  reason               TEXT,
  expected_turn_id     TEXT,
  authority_tier       TEXT NOT NULL,
  actor_id             TEXT NOT NULL,
  requester_session_id TEXT,
  attribution_json     TEXT NOT NULL,
  target_harness       TEXT,
  target_holder        TEXT,
  status               TEXT NOT NULL,
  rung                 TEXT,
  lease_id             TEXT,
  lease_expires_at     INTEGER,
  method               TEXT,
  transport            TEXT,
  detail               TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  UNIQUE(session_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_session_control_session_status
  ON session_control_operations(session_id, status, urgent DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_session_control_created
  ON session_control_operations(created_at DESC);
`;

type SqlRow = {
  id: string;
  request_id: string;
  session_id: string;
  intent: SessionControlIntent;
  urgent: number;
  allow_ui_fallback: number;
  prompt: string | null;
  prompt_digest: string;
  reason: string | null;
  expected_turn_id: string | null;
  authority_tier: SessionControlAuthorityTier;
  actor_id: string;
  requester_session_id: string | null;
  attribution_json: string;
  target_harness: string | null;
  target_holder: string | null;
  status: SessionControlStatus;
  rung: SessionControlRung | null;
  lease_id: string | null;
  lease_expires_at: number | null;
  method: string | null;
  transport: string | null;
  detail: string | null;
  created_at: number;
  updated_at: number;
};

function rowToRecord(row: SqlRow): SessionControlOperationRecord {
  return {
    id: row.id,
    requestId: row.request_id,
    sessionId: row.session_id,
    intent: row.intent,
    urgent: row.urgent === 1,
    allowUiFallback: row.allow_ui_fallback !== 0,
    prompt: row.prompt,
    promptDigest: row.prompt_digest,
    reason: row.reason,
    expectedTurnId: row.expected_turn_id,
    authorityTier: row.authority_tier,
    actorId: row.actor_id,
    requesterSessionId: row.requester_session_id,
    attribution: JSON.parse(row.attribution_json) as ScoutAttribution,
    targetHarness: row.target_harness,
    targetHolder: row.target_holder,
    status: row.status,
    rung: row.rung,
    leaseId: row.lease_id,
    leaseExpiresAt: row.lease_expires_at,
    method: row.method,
    transport: row.transport,
    detail: row.detail,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function digestPrompt(prompt: string | null | undefined): string {
  return createHash("sha256").update(prompt ?? "").digest("hex");
}

const DEFAULT_CLAIM_LEASE_MS = 30_000;

/**
 * Single durable SQLite control reservation & audit ledger per `(sessionId, requestId)`.
 *
 * Iron invariant:
 * - Only `"queued"` or `"refused_nothing_sent"` (or an expired `"claimed"` lease
 *   before submission) may be claimed by a rung.
 * - Once `"submitted"` is written before an irreversible external write, no
 *   other rung can claim the record; crashes reconcile `"submitted"` to
 *   `"uncertain"`, never blindly replaying across rungs.
 */
export class SessionControlLedger {
  private readonly now: () => number;
  private readonly onPendingChange?: (sessionId: string, hasPending: boolean) => void;

  constructor(
    private readonly db: ControlPlaneSqliteTransactionalDatabase,
    options: {
      now?: () => number;
      onPendingChange?: (sessionId: string, hasPending: boolean) => void;
    } = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.onPendingChange = options.onPendingChange;
    this.db.exec(SESSION_CONTROL_OPERATIONS_SQL);
    const columns = this.db
      .query<{ name: string }>("PRAGMA table_info(session_control_operations)")
      .all();
    if (!columns.some((col) => col.name === "allow_ui_fallback")) {
      this.db.exec("ALTER TABLE session_control_operations ADD COLUMN allow_ui_fallback INTEGER NOT NULL DEFAULT 1");
    }
  }

  private notifyPending(sessionId: string): void {
    if (!this.onPendingChange) return;
    this.onPendingChange(sessionId, this.hasPending(sessionId, ["steer", "interrupt"]));
  }

  get(id: string): SessionControlOperationRecord | undefined {
    const row = this.db
      .query<SqlRow>("SELECT * FROM session_control_operations WHERE id = ?")
      .get(id);
    return row ? rowToRecord(row) : undefined;
  }

  getByRequestId(sessionId: string, requestId: string): SessionControlOperationRecord | undefined {
    const row = this.db
      .query<SqlRow>("SELECT * FROM session_control_operations WHERE session_id = ? AND request_id = ?")
      .get(sessionId, requestId);
    return row ? rowToRecord(row) : undefined;
  }

  enqueueOrGet(input: EnqueueSessionControlInput): { inserted: boolean; record: SessionControlOperationRecord } {
    const sessionId = input.sessionId.trim();
    const requestId = input.requestId?.trim() || `ctrl-${randomUUID()}`;
    const prompt = typeof input.prompt === "string" ? input.prompt : null;
    const promptDigest = digestPrompt(prompt);

    const result = this.db.transaction(() => {
      const existing = this.getByRequestId(sessionId, requestId);
      if (existing) {
        if (
          existing.intent !== input.intent
          || existing.promptDigest !== promptDigest
          || existing.actorId !== input.attribution.actorId
        ) {
          throw new SessionControlConflictError(
            `Control requestId ${requestId} was already used on session ${sessionId} with a different intent, prompt, or actor.`,
          );
        }
        return { inserted: false, record: existing };
      }

      const id = `ctl_${randomUUID()}`;
      const ts = this.now();
      this.db
        .query(
          `INSERT INTO session_control_operations (
            id, request_id, session_id, intent, urgent, allow_ui_fallback, prompt, prompt_digest, reason,
            expected_turn_id, authority_tier, actor_id, requester_session_id,
            attribution_json, target_harness, target_holder, status, rung, lease_id,
            lease_expires_at, method, transport, detail, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          requestId,
          sessionId,
          input.intent,
          input.urgent ? 1 : 0,
          input.allowUiFallback === false ? 0 : 1,
          prompt,
          promptDigest,
          input.reason ?? null,
          input.expectedTurnId ?? null,
          input.authorityTier,
          input.attribution.actorId,
          input.requesterSessionId ?? null,
          JSON.stringify(input.attribution),
          input.targetHarness ?? null,
          input.targetHolder ?? null,
          ts,
          ts,
        );
      const record = this.get(id)!;
      return { inserted: true, record };
    })();
    if (result.inserted) this.notifyPending(sessionId);
    return result;
  }

  /**
   * Atomically claim an operation for a specific actuation rung.
   * Returns `null` if another rung currently holds an active claim or if the
   * record has already been submitted, accepted, confirmed, uncertain, or settled.
   */
  claimForRung(
    id: string,
    options: {
      rung: SessionControlRung;
      leaseId?: string;
      leaseMs?: number;
      targetHarness?: string | null;
      targetHolder?: string | null;
    },
  ): { record: SessionControlOperationRecord; leaseId: string } | null {
    const leaseId = options.leaseId ?? `lease_${randomUUID()}`;
    const leaseMs = options.leaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    const ts = this.now();

    return this.db.transaction(() => {
      const current = this.get(id);
      if (!current) return null;
      const expiredClaim = current.status === "claimed"
        && current.leaseExpiresAt !== null
        && current.leaseExpiresAt <= ts;
      const claimable = current.status === "queued"
        || current.status === "refused_nothing_sent"
        || expiredClaim;
      if (!claimable) return null;

      this.db
        .query(
          `UPDATE session_control_operations
             SET status = 'claimed',
                 rung = ?,
                 lease_id = ?,
                 lease_expires_at = ?,
                 target_harness = COALESCE(?, target_harness),
                 target_holder = COALESCE(?, target_holder),
                 updated_at = ?
           WHERE id = ?`,
        )
        .run(
          options.rung,
          leaseId,
          ts + leaseMs,
          options.targetHarness ?? null,
          options.targetHolder ?? null,
          ts,
          id,
        );
      return { record: this.get(id)!, leaseId };
    })();
  }

  /**
   * Atomically claim the next pending operation for a session (urgent first,
   * then FIFO) for a given rung (for example `hook_post_tool` or turn-end drain).
   */
  claimNextPendingForSession(
    sessionId: string,
    options: {
      rung: SessionControlRung;
      intents: readonly SessionControlIntent[];
      leaseId?: string;
      leaseMs?: number;
    },
  ): { record: SessionControlOperationRecord; leaseId: string } | null {
    if (options.intents.length === 0) return null;
    const leaseId = options.leaseId ?? `lease_${randomUUID()}`;
    const leaseMs = options.leaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    const ts = this.now();

    return this.db.transaction(() => {
      const placeholders = options.intents.map(() => "?").join(", ");
      const candidate = this.db
        .query<SqlRow>(
          `SELECT * FROM session_control_operations
            WHERE session_id = ?
              AND intent IN (${placeholders})
              AND (
                status IN ('queued', 'refused_nothing_sent')
                OR (status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
              )
            ORDER BY urgent DESC, created_at ASC, rowid ASC
            LIMIT 1`,
        )
        .get(sessionId, ...options.intents, ts);
      if (!candidate) return null;
      this.db
        .query(
          `UPDATE session_control_operations
             SET status = 'claimed',
                 rung = ?,
                 lease_id = ?,
                 lease_expires_at = ?,
                 updated_at = ?
           WHERE id = ?`,
        )
        .run(options.rung, leaseId, ts + leaseMs, ts, candidate.id);
      return { record: this.get(candidate.id)!, leaseId };
    })();
  }

  /**
   * Durable write-ahead checkpoint recorded immediately before performing an
   * irreversible external side effect. Returns false if the lease was lost.
   */
  markSubmitted(
    id: string,
    leaseId: string,
    info: { method?: string | null; transport?: string | null; detail?: string | null } = {},
  ): boolean {
    const ts = this.now();
    return this.db.transaction(() => {
      const current = this.get(id);
      if (!current || current.status !== "claimed" || current.leaseId !== leaseId) return false;
      this.db
        .query(
          `UPDATE session_control_operations
             SET status = 'submitted',
                 lease_expires_at = NULL,
                 method = COALESCE(?, method),
                 transport = COALESCE(?, transport),
                 detail = COALESCE(?, detail),
                 updated_at = ?
           WHERE id = ? AND lease_id = ?`,
        )
        .run(info.method ?? null, info.transport ?? null, info.detail ?? null, ts, id, leaseId);
      return true;
    })();
  }

  /**
   * Settle a claimed or submitted operation with its verified outcome.
   * Only `"refused_nothing_sent"` permits another rung to try next.
   */
  settle(
    id: string,
    leaseId: string,
    patch: {
      status: Extract<
        SessionControlStatus,
        "accepted" | "confirmed" | "uncertain" | "refused_nothing_sent" | "blocked" | "stale" | "expired" | "cancelled"
      >;
      method?: string | null;
      transport?: string | null;
      detail?: string | null;
      /**
       * Set true only when the actuator explicitly proved no external write
       * occurred prior to refusal (for example `no_active_turn`, `turn_changed`,
       * `ui_policy_denied`, or `nothingSent: true`).
       */
      provedNothingSent?: boolean;
    },
  ): SessionControlOperationRecord | null {
    const ts = this.now();
    const updated = this.db.transaction(() => {
      const current = this.get(id);
      if (!current || current.leaseId !== leaseId) return null;
      if (current.status !== "claimed" && current.status !== "submitted") return null;
      // Once submitted, an operation can never downgrade to refused_nothing_sent
      // unless the caller explicitly proved nothing was sent before the write.
      const nextStatus = current.status === "submitted"
        && patch.status === "refused_nothing_sent"
        && patch.provedNothingSent !== true
        ? "uncertain"
        : patch.status;
      this.db
        .query(
          `UPDATE session_control_operations
             SET status = ?,
                 lease_id = NULL,
                 lease_expires_at = NULL,
                 method = COALESCE(?, method),
                 transport = COALESCE(?, transport),
                 detail = COALESCE(?, detail),
                 updated_at = ?
           WHERE id = ?`,
        )
        .run(nextStatus, patch.method ?? null, patch.transport ?? null, patch.detail ?? null, ts, id);
      return this.get(id) ?? null;
    })();
    if (updated) this.notifyPending(updated.sessionId);
    return updated;
  }

  /**
   * Reconcile stranded records after a broker restart:
   * - `"submitted"` records become `"uncertain"` (NEVER auto-replayed!)
   * - Expired `"claimed"` leases (never submitted) return to `"queued"`.
   */
  reconcileAfterRestart(): { markedUncertain: number; releasedClaims: number } {
    const ts = this.now();
    return this.db.transaction(() => {
      const uncertain = this.db
        .query(
          `UPDATE session_control_operations
             SET status = 'uncertain',
                 lease_id = NULL,
                 lease_expires_at = NULL,
                 detail = COALESCE(detail, 'Broker restarted after submission checkpoint; refusing blind replay.'),
                 updated_at = ?
           WHERE status = 'submitted'`,
        )
        .run(ts) as { changes?: number } | null;

      const released = this.db
        .query(
          `UPDATE session_control_operations
             SET status = 'queued',
                 rung = NULL,
                 lease_id = NULL,
                 lease_expires_at = NULL,
                 updated_at = ?
           WHERE status = 'claimed'`,
        )
        .run(ts) as { changes?: number } | null;

      return {
        markedUncertain: Number(uncertain?.changes ?? 0),
        releasedClaims: Number(released?.changes ?? 0),
      };
    })();
  }

  hasPending(sessionId: string, intents?: readonly SessionControlIntent[]): boolean {
    const ts = this.now();
    if (intents && intents.length > 0) {
      const placeholders = intents.map(() => "?").join(", ");
      const row = this.db
        .query<{ id: string }>(
          `SELECT id FROM session_control_operations
            WHERE session_id = ?
              AND intent IN (${placeholders})
              AND (
                status IN ('queued', 'refused_nothing_sent')
                OR (status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
              )
            LIMIT 1`,
        )
        .get(sessionId, ...intents, ts);
      return Boolean(row);
    }
    const row = this.db
      .query<{ id: string }>(
        `SELECT id FROM session_control_operations
          WHERE session_id = ?
            AND (
              status IN ('queued', 'refused_nothing_sent')
              OR (status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
            )
          LIMIT 1`,
      )
      .get(sessionId, ts);
    return Boolean(row);
  }

  listForSession(
    sessionId: string,
    options: { includeSettled?: boolean; limit?: number } = {},
  ): SessionControlOperationRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const rows = options.includeSettled
      ? this.db
        .query<SqlRow>(
          `SELECT * FROM session_control_operations
            WHERE session_id = ?
            ORDER BY created_at DESC, rowid DESC
            LIMIT ?`,
        )
        .all(sessionId, limit)
      : this.db
        .query<SqlRow>(
          `SELECT * FROM session_control_operations
            WHERE session_id = ? AND status IN ('queued', 'claimed', 'submitted', 'refused_nothing_sent')
            ORDER BY urgent DESC, created_at ASC, rowid ASC
            LIMIT ?`,
        )
        .all(sessionId, limit);
    return rows.map(rowToRecord);
  }

  auditLog(options: { sessionId?: string; limit?: number } = {}): SessionControlOperationRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const rows = options.sessionId
      ? this.db
        .query<SqlRow>(
          `SELECT * FROM session_control_operations
            WHERE session_id = ?
            ORDER BY updated_at DESC, rowid DESC
            LIMIT ?`,
        )
        .all(options.sessionId, limit)
      : this.db
        .query<SqlRow>(
          `SELECT * FROM session_control_operations
            ORDER BY updated_at DESC, rowid DESC
            LIMIT ?`,
        )
        .all(limit);
    return rows.map(rowToRecord);
  }
}

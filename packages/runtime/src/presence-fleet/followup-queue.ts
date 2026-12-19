import { randomUUID } from "node:crypto";
import type { EnqueueSessionFollowupInput, QueuedSessionFollowup } from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";

export class FollowupQueueError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FollowupQueueError";
  }
}

interface FollowupRow {
  id: string;
  request_id: string;
  session_id: string;
  host_node_id: string;
  body: string;
  actor_id: string;
  share_id: string | null;
  auth_generation: number;
  state: "queued" | "dispatched" | "cancelled";
  queued_at: number;
  dispatched_at: number | null;
  cancelled_at: number | null;
  cancel_reason: string | null;
}

export interface DispatchFollowupResult {
  dispatched: boolean;
  item: QueuedSessionFollowup | null;
  reason?: "empty" | "session_busy" | "delivery_failed";
  detail?: string;
  receipt?: unknown;
}

export interface SessionFollowupQueueOptions {
  hostNodeId: string;
  database: ControlPlaneSqliteDatabase;
  currentAuthGeneration?: () => number;
  now?: () => number;
}

/**
 * Per-session FIFO follow-up queue for harnesses that do not support mid-turn
 * steer (for example managed Claude `stream-json` and Pi).
 *
 * Guarantees:
 * - Idempotent enqueue by `(sessionId, requestId)` with `409 idempotency_conflict`
 *   if the same `requestId` arrives with a different body or share binding.
 * - Revalidates active `authGeneration` and Share revocation before dequeue.
 * - Immediately cancels queued collaborator follow-ups when a Share is revoked.
 */
export class SessionFollowupQueueService {
  private readonly hostNodeId: string;
  private readonly db: ControlPlaneSqliteDatabase;
  private readonly currentAuthGeneration: () => number;
  private readonly now: () => number;

  constructor(options: SessionFollowupQueueOptions) {
    this.hostNodeId = options.hostNodeId;
    this.db = options.database;
    this.currentAuthGeneration = options.currentAuthGeneration ?? (() => 1);
    this.now = options.now ?? (() => Date.now());
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_followup_queue (
        id              TEXT PRIMARY KEY,
        request_id      TEXT NOT NULL,
        session_id      TEXT NOT NULL,
        host_node_id    TEXT NOT NULL,
        body            TEXT NOT NULL,
        actor_id        TEXT NOT NULL,
        share_id        TEXT,
        auth_generation INTEGER NOT NULL,
        state           TEXT NOT NULL DEFAULT 'queued',
        queued_at       INTEGER NOT NULL,
        dispatched_at   INTEGER,
        cancelled_at    INTEGER,
        cancel_reason   TEXT,
        UNIQUE(session_id, request_id)
      );
      CREATE INDEX IF NOT EXISTS idx_session_followup_session_state
        ON session_followup_queue(session_id, state, queued_at);
      CREATE INDEX IF NOT EXISTS idx_session_followup_share_state
        ON session_followup_queue(share_id, state);
    `);
  }

  private mapRow(row: FollowupRow, position: number): QueuedSessionFollowup {
    return {
      id: row.id,
      requestId: row.request_id,
      sessionId: row.session_id,
      hostNodeId: row.host_node_id,
      body: row.body,
      actorId: row.actor_id,
      ...(row.share_id ? { shareId: row.share_id } : {}),
      authGeneration: row.auth_generation,
      state: row.state,
      queuedAt: row.queued_at,
      ...(row.dispatched_at !== null ? { dispatchedAt: row.dispatched_at } : {}),
      ...(row.cancelled_at !== null ? { cancelledAt: row.cancelled_at } : {}),
      ...(row.cancel_reason ? { cancelReason: row.cancel_reason } : {}),
      position,
    };
  }

  private positionOf(sessionId: string, id: string): number {
    const rows = this.db
      .query<{ id: string }>(
        `SELECT id FROM session_followup_queue WHERE session_id = ? AND state = 'queued' ORDER BY queued_at ASC, rowid ASC`,
      )
      .all(sessionId);
    const index = rows.findIndex((row) => row.id === id);
    return index === -1 ? 0 : index + 1;
  }

  enqueue(input: EnqueueSessionFollowupInput): { item: QueuedSessionFollowup; replayed: boolean } {
    const sessionId = input.sessionId.trim();
    const requestId = input.requestId.trim();
    const body = input.body.trim();
    if (!sessionId) throw new FollowupQueueError(400, "session_id_required", "Session ID is required.");
    if (!requestId) throw new FollowupQueueError(400, "request_id_required", "Idempotency requestId is required.");
    if (!body) throw new FollowupQueueError(400, "followup_body_required", "Follow-up prompt body cannot be empty.");

    const existing = this.db
      .query<FollowupRow>(
        `SELECT * FROM session_followup_queue WHERE session_id = ? AND request_id = ?`,
      )
      .get(sessionId, requestId);

    if (existing) {
      if (existing.body !== body || (existing.share_id ?? undefined) !== (input.shareId?.trim() || undefined)) {
        throw new FollowupQueueError(
          409,
          "idempotency_conflict",
          `Follow-up requestId ${requestId} already exists with a different body or share binding.`,
        );
      }
      return {
        item: this.mapRow(existing, existing.state === "queued" ? this.positionOf(sessionId, existing.id) : 0),
        replayed: true,
      };
    }

    const id = `fup_${randomUUID()}`;
    const hostNodeId = input.hostNodeId?.trim() || this.hostNodeId;
    const actorId = input.actorId?.trim() || "operator";
    const shareId = input.shareId?.trim() || null;
    const authGeneration = this.currentAuthGeneration();
    const queuedAt = this.now();

    this.db
      .query(
        `INSERT INTO session_followup_queue (
          id, request_id, session_id, host_node_id, body, actor_id, share_id, auth_generation, state, queued_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(id, requestId, sessionId, hostNodeId, body, actorId, shareId, authGeneration, queuedAt);

    const inserted = this.db
      .query<FollowupRow>(`SELECT * FROM session_followup_queue WHERE id = ?`)
      .get(id)!;

    return {
      item: this.mapRow(inserted, this.positionOf(sessionId, id)),
      replayed: false,
    };
  }

  list(sessionId: string, options: { includeSettled?: boolean } = {}): QueuedSessionFollowup[] {
    const query = options.includeSettled
      ? `SELECT * FROM session_followup_queue WHERE session_id = ? ORDER BY queued_at ASC, rowid ASC`
      : `SELECT * FROM session_followup_queue WHERE session_id = ? AND state = 'queued' ORDER BY queued_at ASC, rowid ASC`;
    const rows = this.db.query<FollowupRow>(query).all(sessionId);
    let queuedPos = 0;
    return rows.map((row) => {
      if (row.state === "queued") {
        queuedPos += 1;
        return this.mapRow(row, queuedPos);
      }
      return this.mapRow(row, 0);
    });
  }

  /**
   * Pops the next valid FIFO item for a session. Any queued item whose Share or
   * authGeneration has been invalidated is atomically marked cancelled and skipped.
   */
  dequeueNextValid(
    sessionId: string,
    isAllowed: (item: QueuedSessionFollowup) => boolean = (item) =>
      !item.shareId || item.authGeneration >= this.currentAuthGeneration(),
  ): QueuedSessionFollowup | null {
    const candidates = this.list(sessionId);
    const ts = this.now();
    for (const candidate of candidates) {
      if (!isAllowed(candidate)) {
        this.db
          .query(
            `UPDATE session_followup_queue
             SET state = 'cancelled', cancelled_at = ?, cancel_reason = 'auth_generation_revoked'
             WHERE id = ? AND state = 'queued'`,
          )
          .run(ts, candidate.id);
        continue;
      }
      this.db
        .query(
          `UPDATE session_followup_queue
           SET state = 'dispatched', dispatched_at = ?
           WHERE id = ? AND state = 'queued'`,
        )
        .run(ts, candidate.id);
      const updated = this.db
        .query<FollowupRow>(`SELECT * FROM session_followup_queue WHERE id = ?`)
        .get(candidate.id);
      return updated ? this.mapRow(updated, 0) : null;
    }
    return null;
  }

  /** Immediately cancels all queued follow-ups bound to a revoked Share. */
  cancelForShare(shareId: string, reason = "share_revoked"): number {
    const result = this.db
      .query(
        `UPDATE session_followup_queue
         SET state = 'cancelled', cancelled_at = ?, cancel_reason = ?
         WHERE share_id = ? AND state = 'queued'`,
      )
      .run(this.now(), reason, shareId) as { changes?: number } | null;
    return Number(result?.changes ?? 0);
  }

  /** Cancels a single queued follow-up item for a session. Returns null if not found or already settled. */
  cancel(sessionId: string, itemId: string, reason = "operator_cancelled"): QueuedSessionFollowup | null {
    const trimmedSession = sessionId.trim();
    const trimmedId = itemId.trim();
    if (!trimmedSession || !trimmedId) return null;
    const existing = this.db
      .query<FollowupRow>(
        `SELECT * FROM session_followup_queue WHERE id = ? AND session_id = ? AND state = 'queued'`,
      )
      .get(trimmedId, trimmedSession);
    if (!existing) return null;
    const ts = this.now();
    this.db
      .query(
        `UPDATE session_followup_queue
         SET state = 'cancelled', cancelled_at = ?, cancel_reason = ?
         WHERE id = ? AND session_id = ? AND state = 'queued'`,
      )
      .run(ts, reason, trimmedId, trimmedSession);
    const updated = this.db
      .query<FollowupRow>(`SELECT * FROM session_followup_queue WHERE id = ?`)
      .get(trimmedId);
    return updated ? this.mapRow(updated, 0) : null;
  }

  /** Restores a dispatched item back to queued state if delivery failed transiently. */
  requeue(itemId: string): QueuedSessionFollowup | null {
    const trimmedId = itemId.trim();
    if (!trimmedId) return null;
    const existing = this.db
      .query<FollowupRow>(`SELECT * FROM session_followup_queue WHERE id = ? AND state = 'dispatched'`)
      .get(trimmedId);
    if (!existing) return null;
    this.db
      .query(
        `UPDATE session_followup_queue
         SET state = 'queued', dispatched_at = NULL
         WHERE id = ? AND state = 'dispatched'`,
      )
      .run(trimmedId);
    const updated = this.db
      .query<FollowupRow>(`SELECT * FROM session_followup_queue WHERE id = ?`)
      .get(trimmedId);
    return updated ? this.mapRow(updated, this.positionOf(updated.session_id, updated.id)) : null;
  }

  /** Fast indexed check for whether a session has any queued follow-ups waiting. */
  hasQueued(sessionId: string): boolean {
    const trimmed = sessionId.trim();
    if (!trimmed) return false;
    const row = this.db
      .query<{ id: string }>(
        `SELECT id FROM session_followup_queue WHERE session_id = ? AND state = 'queued' LIMIT 1`,
      )
      .get(trimmed);
    return Boolean(row);
  }

  /**
   * Atomically pops the next valid FIFO follow-up and delivers it through the
   * caller's dispatcher. If delivery fails or throws, the item is restored to
   * `queued` so no prompt is silently dropped.
   */
  async dispatchNext(
    sessionId: string,
    options: {
      isAllowed?: (item: QueuedSessionFollowup) => boolean;
      deliver: (item: QueuedSessionFollowup) => Promise<{ ok: boolean; detail?: string; receipt?: unknown }>;
    },
  ): Promise<DispatchFollowupResult> {
    const item = this.dequeueNextValid(sessionId, options.isAllowed);
    if (!item) {
      return { dispatched: false, item: null, reason: "empty" };
    }
    try {
      const outcome = await options.deliver(item);
      if (outcome.ok) {
        return {
          dispatched: true,
          item,
          ...(outcome.detail ? { detail: outcome.detail } : {}),
          ...(outcome.receipt !== undefined ? { receipt: outcome.receipt } : {}),
        };
      }
      const restored = this.requeue(item.id) ?? item;
      return {
        dispatched: false,
        item: restored,
        reason: "delivery_failed",
        detail: outcome.detail ?? "Follow-up delivery did not succeed.",
      };
    } catch (error) {
      const restored = this.requeue(item.id) ?? item;
      return {
        dispatched: false,
        item: restored,
        reason: "delivery_failed",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

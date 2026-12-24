import { randomUUID } from "node:crypto";
import { z } from "zod";
import { IntegrationSetupError } from "./broker-integration-setup.js";
import type { ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";

/**
 * Serialized outbound Slack effects. Every post the Slack worker makes on
 * behalf of an event is reserved here first, and the thread does not advance
 * until that post is confirmed or definitely failed.
 *
 * - Reserve before send: a row in `reserved` is the only permission to post.
 * - Confirm before advance: one open (`reserved` or `unknown`) effect per
 *   Slack thread. A later effect in that thread is blocked until it closes.
 * - An ambiguous post (`unknown`) is never replaced automatically. Only an
 *   explicit reconcile can bind its `response_ts` or close it as failed.
 * - Each transition checks the binding revision, so an effect reserved under
 *   an earlier project binding cannot post or confirm.
 *
 * The table is auxiliary to the integration tables in schema-sql.ts and is
 * created by this module. It holds no message text.
 */
export const INTEGRATION_SLACK_EFFECTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS slack_effect (
  operation_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  step TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  binding_revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'unknown', 'confirmed', 'failed')),
  response_ts TEXT,
  updated_at INTEGER NOT NULL,
  attempt_nonce TEXT NOT NULL,
  PRIMARY KEY (operation_id, event_id, step),
  CHECK ((state = 'confirmed') = (response_ts IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_slack_effect_open_thread
  ON slack_effect (operation_id, channel_id, thread_ts)
  WHERE state IN ('reserved', 'unknown');
`;

export type SlackEffectState = "reserved" | "unknown" | "confirmed" | "failed";
export type SlackEffectKey = { operationId: string; eventId: string; step: string };
export type SlackEffect = SlackEffectKey & {
  channelId: string; threadTs: string; bindingRevision: number;
  attemptNonce: string; state: SlackEffectState; responseTs: string | null; updatedAt: number;
};
export type SlackEffectReservation =
  /** The caller holds the reservation and may post exactly once. */
  | { outcome: "reserved"; effect: SlackEffect }
  /** Idempotent replay: the post already landed. Do not post again. */
  | { outcome: "confirmed"; effect: SlackEffect; responseTs: string }
  /** Another attempt holds this reservation, or crashed holding it. Do not post. */
  | { outcome: "in_flight"; effect: SlackEffect }
  /** A previous post is ambiguous. Do not post; reconcile it first. */
  | { outcome: "unknown"; effect: SlackEffect }
  /** An earlier effect in this thread is still open. Do not post. */
  | { outcome: "blocked"; effect: null; blockedBy: SlackEffect };
export type SlackEffectReconciliation = { posted: true; responseTs: string } | { posted: false };
export type SlackEffectStoreOptions = {
  /** The operation's current binding revision, from the integration setup record. */
  currentBindingRevision: (operationId: string) => number;
  now?: () => number;
};

const stamp = z.string().regex(/^\d+\.\d+$/);
const keySchema = z.object({
  operationId: z.string().min(1).max(256), eventId: z.string().min(1).max(256),
  step: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
});
const revision = z.number().int().positive();
const reserveSchema = keySchema.extend({
  channelId: z.string().regex(/^[CGD][A-Z0-9]+$/), threadTs: stamp, bindingRevision: revision,
}).strict();
const transitionSchema = keySchema.extend({ bindingRevision: revision, attemptNonce: z.string().min(1) }).strict();
const confirmSchema = transitionSchema.extend({ responseTs: stamp }).strict();
const reconcileSchema = transitionSchema.extend({
  resolution: z.union([z.object({ posted: z.literal(true), responseTs: stamp }).strict(), z.object({ posted: z.literal(false) }).strict()]),
}).strict();

type Row = { operation_id: string; event_id: string; step: string; channel_id: string; thread_ts: string;
  binding_revision: number; attempt_nonce: string; state: SlackEffectState; response_ts: string | null; updated_at: number };
const effect = (row: Row): SlackEffect => ({
  operationId: row.operation_id, eventId: row.event_id, step: row.step, channelId: row.channel_id, threadTs: row.thread_ts,
  bindingRevision: row.binding_revision, attemptNonce: row.attempt_nonce, state: row.state, responseTs: row.response_ts, updatedAt: row.updated_at,
});
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new IntegrationSetupError("invalid_slack_effect", "Invalid Slack outbound effect fields.", 400);
  return parsed.data;
}

export class IntegrationSlackEffectStore {
  private readonly now: () => number;
  constructor(private readonly database: ControlPlaneSqliteTransactionalDatabase, private readonly options: SlackEffectStoreOptions) {
    this.now = options.now ?? Date.now;
    database.transaction(() => {
      database.exec(INTEGRATION_SLACK_EFFECTS_SCHEMA);
      if (!database.query("SELECT 1 FROM pragma_table_info('slack_effect') WHERE name='attempt_nonce'").get()) {
        database.exec("ALTER TABLE slack_effect ADD COLUMN attempt_nonce TEXT");
        database.exec("UPDATE slack_effect SET attempt_nonce = lower(hex(randomblob(16)))");
      }
    })();
  }

  get(key: SlackEffectKey): SlackEffect | undefined {
    const { operationId, eventId, step } = parse(keySchema, key);
    return this.row(operationId, eventId, step);
  }

  /** The open effect that holds a thread, if any. */
  openInThread(operationId: string, channelId: string, threadTs: string): SlackEffect | undefined {
    const row = this.database.query<Row>("SELECT * FROM slack_effect WHERE operation_id = ?1 AND channel_id = ?2 AND thread_ts = ?3 AND state IN ('reserved', 'unknown')")
      .get(operationId, channelId, threadTs);
    return row ? effect(row) : undefined;
  }

  /** Open effects for recovery after a worker restart, oldest first. */
  listOpen(operationId: string): SlackEffect[] {
    return this.database.query<Row>("SELECT * FROM slack_effect WHERE operation_id = ?1 AND state IN ('reserved', 'unknown') ORDER BY updated_at, rowid LIMIT 1000")
      .all(operationId).map(effect);
  }

  /** Reserve atomically before any Slack post. Only `reserved` permits a post. */
  reserve(input: unknown): SlackEffectReservation {
    const value = parse(reserveSchema, input);
    return this.database.transaction((): SlackEffectReservation => {
      this.requireCurrent(value.operationId, value.bindingRevision);
      const existing = this.row(value.operationId, value.eventId, value.step);
      if (existing && existing.bindingRevision !== value.bindingRevision) {
        throw new IntegrationSetupError("binding_changed", "This Slack event belongs to an earlier binding. Do not replay it.");
      }
      if (existing && (existing.channelId !== value.channelId || existing.threadTs !== value.threadTs)) {
        throw new IntegrationSetupError("slack_effect_conflict", "This Slack effect is reserved for a different thread.");
      }
      if (existing?.state === "confirmed") return { outcome: "confirmed", effect: existing, responseTs: existing.responseTs! };
      if (existing?.state === "unknown") return { outcome: "unknown", effect: existing };
      if (existing?.state === "reserved") return { outcome: "in_flight", effect: existing };
      const open = this.openInThread(value.operationId, value.channelId, value.threadTs);
      if (open) return { outcome: "blocked", effect: null, blockedBy: open };
      // A definite failure posted nothing, so it may be reserved again.
      this.database.query(`INSERT INTO slack_effect (operation_id,event_id,step,channel_id,thread_ts,binding_revision,state,response_ts,updated_at,attempt_nonce)
        VALUES (?1,?2,?3,?4,?5,?6,'reserved',NULL,?7,?8)
        ON CONFLICT (operation_id,event_id,step) DO UPDATE SET state = 'reserved', response_ts = NULL,
          attempt_nonce = excluded.attempt_nonce, updated_at = excluded.updated_at WHERE slack_effect.state = 'failed'`)
        .run(value.operationId, value.eventId, value.step, value.channelId, value.threadTs, value.bindingRevision, this.now(), randomUUID());
      return { outcome: "reserved", effect: this.row(value.operationId, value.eventId, value.step)! };
    })();
  }

  /** Slack acknowledged the post. The first confirmed `response_ts` wins. */
  confirm(input: unknown): SlackEffect {
    const value = parse(confirmSchema, input);
    return this.transition(value, row => {
      if (row.state === "confirmed") return this.sameResponse(row, value.responseTs);
      if (row.state === "unknown") throw new IntegrationSetupError("slack_effect_unknown", "This Slack post is ambiguous. Reconcile it explicitly before binding a response.");
      if (row.state === "failed") throw new IntegrationSetupError("slack_effect_failed", "This Slack effect already failed and posted nothing.");
      return this.write(row, "confirmed", value.responseTs);
    });
  }

  /** The post may or may not have landed: a timeout or an unreadable reply. */
  markUnknown(input: unknown): SlackEffect {
    const value = parse(transitionSchema, input);
    return this.transition(value, row => {
      if (row.state === "unknown" || row.state === "confirmed") return row;
      if (row.state === "failed") throw new IntegrationSetupError("slack_effect_failed", "This Slack effect already failed and posted nothing.");
      return this.write(row, "unknown", null);
    });
  }

  /** Slack definitely rejected the post. Only a reserved effect can fail this way. */
  fail(input: unknown): SlackEffect {
    const value = parse(transitionSchema, input);
    return this.transition(value, row => {
      if (row.state === "failed") return row;
      if (row.state === "unknown") throw new IntegrationSetupError("slack_effect_unknown", "This Slack post is ambiguous. Reconcile it explicitly instead of failing it.");
      if (row.state === "confirmed") throw new IntegrationSetupError("slack_effect_confirmed", "This Slack effect is already confirmed.");
      return this.write(row, "failed", null);
    });
  }

  /**
   * Explicit recovery, after someone has checked Slack. It closes a reserved or
   * unknown effect as posted (binding the observed `response_ts`) or as not
   * posted. The caller must hold the current binding; the effect may belong to
   * an earlier one, since this is how stale effects release their thread.
   */
  reconcile(input: unknown): SlackEffect {
    const value = parse(reconcileSchema, input);
    return this.database.transaction(() => {
      this.requireCurrent(value.operationId, value.bindingRevision);
      const row = this.require(value);
      const { resolution } = value;
      if (row.state === "confirmed") {
        if (!resolution.posted) throw new IntegrationSetupError("slack_effect_confirmed", "This Slack effect is already confirmed.");
        return this.sameResponse(row, resolution.responseTs);
      }
      if (row.state === "failed") {
        if (resolution.posted) throw new IntegrationSetupError("slack_effect_failed", "This Slack effect already failed and posted nothing.");
        return row;
      }
      return resolution.posted ? this.write(row, "confirmed", resolution.responseTs) : this.write(row, "failed", null);
    })();
  }

  /** Closed rows contain no payload. Keep them as replay fences for at least 30 days. */
  prune(operationId: string, before: number): number {
    const result = this.database.query("DELETE FROM slack_effect WHERE operation_id = ?1 AND state IN ('confirmed', 'failed') AND updated_at < ?2")
      .run(operationId, Math.min(before, this.now() - 30 * 86_400_000)) as { changes?: number } | undefined;
    return Number(result?.changes ?? 0);
  }

  private transition(value: SlackEffectKey & { bindingRevision: number; attemptNonce: string }, apply: (row: SlackEffect) => SlackEffect): SlackEffect {
    return this.database.transaction(() => {
      this.requireCurrent(value.operationId, value.bindingRevision);
      const row = this.require(value);
      if (row.bindingRevision !== value.bindingRevision) {
        throw new IntegrationSetupError("binding_changed", "This Slack effect belongs to an earlier project binding. Reconcile it explicitly.");
      }
      return apply(row);
    })();
  }

  private requireCurrent(operationId: string, bindingRevision: number) {
    if (this.options.currentBindingRevision(operationId) !== bindingRevision) {
      throw new IntegrationSetupError("binding_changed", "The Slack binding changed. This worker's binding is stale and cannot post.");
    }
  }

  private require(key: SlackEffectKey & { attemptNonce: string }): SlackEffect {
    const row = this.row(key.operationId, key.eventId, key.step);
    if (!row) throw new IntegrationSetupError("slack_effect_not_reserved", "No reservation exists for this Slack effect.", 404);
    if (row.attemptNonce !== key.attemptNonce) {
      throw new IntegrationSetupError("slack_effect_stale_attempt", "This Slack attempt has been superseded.");
    }
    return row;
  }

  private sameResponse(row: SlackEffect, responseTs: string): SlackEffect {
    if (row.responseTs !== responseTs) throw new IntegrationSetupError("slack_effect_conflict", "This Slack effect is already bound to a different message.");
    return row;
  }

  private write(row: SlackEffect, state: SlackEffectState, responseTs: string | null): SlackEffect {
    this.database.query("UPDATE slack_effect SET state = ?1, response_ts = ?2, updated_at = ?3 WHERE operation_id = ?4 AND event_id = ?5 AND step = ?6")
      .run(state, responseTs, this.now(), row.operationId, row.eventId, row.step);
    return this.row(row.operationId, row.eventId, row.step)!;
  }

  private row(operationId: string, eventId: string, step: string): SlackEffect | undefined {
    const row = this.database.query<Row>("SELECT * FROM slack_effect WHERE operation_id = ?1 AND event_id = ?2 AND step = ?3").get(operationId, eventId, step);
    return row ? effect(row) : undefined;
  }
}

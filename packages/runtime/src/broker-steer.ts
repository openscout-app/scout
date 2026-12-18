import { createHash } from "node:crypto";
import type { FlightRecord, MessageRecord, ScoutAttribution } from "@openscout/protocol";
import { brokerAttributionFromMetadata } from "./broker-attribution.js";
import type { TurnActuationResult } from "./broker-turn-actuator.js";
import type { ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";

export type SteerOptions = {
  prompt: string;
  attribution: ScoutAttribution;
  requestId?: string;
  /** Optional explicit turn generation bound at the actuator to reject stale steers. */
  turnGeneration?: number;
  allowRemoteForward: boolean;
};

export type SteerReceipt = {
  messageId?: string;
  attribution?: ScoutAttribution;
  /** True when a prior reservation exists without confirmed actuation (process crash mid-flight). */
  uncertain?: boolean;
};

export function forwardedSteerReceipt(payload: Record<string, unknown>): SteerReceipt {
  const attribution = brokerAttributionFromMetadata(payload);
  return {
    ...(attribution ? { attribution } : {}),
    ...(typeof payload.messageId === "string" ? { messageId: payload.messageId } : {}),
    ...(payload.uncertain === true ? { uncertain: true } : {}),
  };
}

type LocalSteer = {
  target: "session" | "flight";
  sessionId: string;
  flight?: FlightRecord;
  conversationId?: string;
  options: SteerOptions;
};

export type SteerResult = Omit<TurnActuationResult, "method"> & { method: string | null } & SteerReceipt;

export interface SteerReservationRecord {
  id: string;
  requestId: string;
  actorId: string;
  target: "session" | "flight";
  targetId: string;
  turnGeneration: number | null;
  promptDigest: string;
  attribution: ScoutAttribution;
  status: "reserved" | "confirmed" | "failed";
  method: string | null;
  transport: string | null;
  messageId: string | null;
  detail: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SteerIdempotencyStore {
  get(id: string): SteerReservationRecord | undefined;
  reserve(record: Omit<SteerReservationRecord, "status" | "method" | "transport" | "messageId" | "detail" | "updatedAt">): {
    inserted: boolean;
    record: SteerReservationRecord;
  };
  settle(
    id: string,
    patch: {
      status: "confirmed" | "failed";
      method: string | null;
      transport: string | null;
      messageId: string | null;
      detail: string | null;
      updatedAt: number;
    },
  ): void;
}

const STEER_RESERVATIONS_SQL = `
CREATE TABLE IF NOT EXISTS steer_idempotency_reservations (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  target TEXT NOT NULL,
  target_id TEXT NOT NULL,
  turn_generation INTEGER,
  prompt_digest TEXT NOT NULL,
  attribution_json TEXT NOT NULL,
  status TEXT NOT NULL,
  method TEXT,
  transport TEXT,
  message_id TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

type SteerReservationSqlRow = {
  id: string;
  request_id: string;
  actor_id: string;
  target: "session" | "flight";
  target_id: string;
  turn_generation: number | null;
  prompt_digest: string;
  attribution_json: string;
  status: "reserved" | "confirmed" | "failed";
  method: string | null;
  transport: string | null;
  message_id: string | null;
  detail: string | null;
  created_at: number;
  updated_at: number;
};

function sqlRowToReservation(row: SteerReservationSqlRow): SteerReservationRecord {
  return {
    id: row.id,
    requestId: row.request_id,
    actorId: row.actor_id,
    target: row.target,
    targetId: row.target_id,
    turnGeneration: row.turn_generation,
    promptDigest: row.prompt_digest,
    attribution: JSON.parse(row.attribution_json) as ScoutAttribution,
    status: row.status,
    method: row.method,
    transport: row.transport,
    messageId: row.message_id,
    detail: row.detail,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Durable SQLite store for pre-actuation steer reservations. Survives restarts
 * and covers cardless sessions with no conversationId so ambiguous external
 * side effects are never blindly replayed.
 */
export class SqliteSteerIdempotencyStore implements SteerIdempotencyStore {
  constructor(private readonly database: ControlPlaneSqliteTransactionalDatabase) {
    this.database.exec(STEER_RESERVATIONS_SQL);
  }

  get(id: string): SteerReservationRecord | undefined {
    const row = this.database
      .query<SteerReservationSqlRow>("SELECT * FROM steer_idempotency_reservations WHERE id = ?")
      .get(id);
    return row ? sqlRowToReservation(row) : undefined;
  }

  reserve(
    record: Omit<SteerReservationRecord, "status" | "method" | "transport" | "messageId" | "detail" | "updatedAt">,
  ): { inserted: boolean; record: SteerReservationRecord } {
    return this.database.transaction(() => {
      const existing = this.get(record.id);
      if (existing) return { inserted: false, record: existing };
      this.database
        .query(
          `INSERT INTO steer_idempotency_reservations
            (id, request_id, actor_id, target, target_id, turn_generation, prompt_digest, attribution_json, status, method, transport, message_id, detail, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          record.id,
          record.requestId,
          record.actorId,
          record.target,
          record.targetId,
          record.turnGeneration,
          record.promptDigest,
          JSON.stringify(record.attribution),
          record.createdAt,
          record.createdAt,
        );
      return { inserted: true, record: this.get(record.id)! };
    })();
  }

  settle(
    id: string,
    patch: {
      status: "confirmed" | "failed";
      method: string | null;
      transport: string | null;
      messageId: string | null;
      detail: string | null;
      updatedAt: number;
    },
  ): void {
    this.database
      .query(
        `UPDATE steer_idempotency_reservations
           SET status = ?, method = ?, transport = ?, message_id = ?, detail = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(patch.status, patch.method, patch.transport, patch.messageId, patch.detail, patch.updatedAt, id);
  }
}

function reservationMatchesInput(
  record: SteerReservationRecord,
  promptDigest: string,
  target: "session" | "flight",
  targetId: string,
  turnGeneration: number | null,
  actorId: string,
): boolean {
  return (
    record.promptDigest === promptDigest &&
    record.target === target &&
    record.targetId === targetId &&
    record.turnGeneration === turnGeneration &&
    record.actorId === actorId
  );
}

export function createSteerRecorder(deps: {
  nodeId: string;
  createId: () => string;
  read: (id: string) => MessageRecord | undefined;
  post: (message: MessageRecord) => Promise<unknown>;
  /** Optional durable pre-actuation store (SQLite in production). */
  reservations?: SteerIdempotencyStore;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  // Coalesce simultaneous in-flight retries before settlement completes.
  const pending = new Map<
    string,
    {
      digest: string;
      target: "session" | "flight";
      targetId: string;
      turnGeneration: number | null;
      actorId: string;
      result: Promise<SteerResult>;
    }
  >();
  const recent = new Map<
    string,
    {
      digest: string;
      target: "session" | "flight";
      targetId: string;
      turnGeneration: number | null;
      actorId: string;
      receipt: SteerResult;
    }
  >();

  return async function steer(input: LocalSteer, actuate: () => Promise<TurnActuationResult>): Promise<SteerResult> {
    const {
      sessionId,
      flight,
      conversationId,
      options: { attribution, requestId, prompt, turnGeneration },
    } = input;
    const targetId = (input.target === "flight" ? flight?.id : sessionId) ?? sessionId;
    const normalizedGeneration = turnGeneration ?? null;
    const id = requestId
      ? "msg-steer-" +
        createHash("sha256")
          .update(JSON.stringify([attribution.actorId, input.target, targetId, requestId]))
          .digest("hex")
      : deps.createId();
    const conflict: SteerResult = {
      ok: false,
      acted: false,
      method: null,
      transport: null,
      reason: "request_id_conflict",
      detail: "This steer requestId was already used with a different prompt, target, or turnGeneration.",
    };
    const digest = requestId ? createHash("sha256").update(prompt).digest("hex") : "";

    const messageReceipt = (existing: MessageRecord | undefined): SteerResult | undefined => {
      if (!existing) return undefined;
      const { kind, target, targetId: recordedTargetId, turnGeneration: generation, method, transport } = existing.metadata ?? {};
      // Older messages never recorded the target or generation, so absence is not a mismatch.
      if (
        existing.body !== prompt ||
        existing.actorId !== attribution.actorId ||
        kind !== "steer" ||
        (target !== undefined && target !== input.target) ||
        (recordedTargetId !== undefined && recordedTargetId !== targetId) ||
        (generation !== undefined && generation !== normalizedGeneration)
      ) {
        return conflict;
      }
      return {
        ok: true,
        acted: true,
        messageId: id,
        attribution: brokerAttributionFromMetadata(existing.metadata) ?? attribution,
        method: typeof method === "string" ? method : null,
        transport: typeof transport === "string" ? transport : null,
      };
    };

    if (requestId) {
      const active = pending.get(id);
      if (active) {
        return active.digest === digest &&
          active.target === input.target &&
          active.targetId === targetId &&
          active.turnGeneration === normalizedGeneration &&
          active.actorId === attribution.actorId
          ? active.result
          : conflict;
      }

      // The message receipt stands in where no reservation exists: without a durable
      // store, or for a steer delivered before this host kept reservations.
      if (!deps.reservations?.get(id)) {
        const receipt = messageReceipt(deps.read(id));
        if (receipt) return receipt;
      }

      // The durable pre-actuation reservation survives restarts and covers cardless sessions.
      if (deps.reservations) {
        const reserved = deps.reservations.reserve({
          id,
          requestId,
          actorId: attribution.actorId,
          target: input.target,
          targetId,
          turnGeneration: normalizedGeneration,
          promptDigest: digest,
          attribution,
          createdAt: now(),
        });
        if (!reserved.inserted) {
          const prev = reserved.record;
          if (!reservationMatchesInput(prev, digest, input.target, targetId, normalizedGeneration, attribution.actorId)) {
            return conflict;
          }
          if (prev.status === "confirmed") {
            return {
              ok: true,
              acted: true,
              method: prev.method,
              transport: prev.transport,
              ...(prev.messageId ? { messageId: prev.messageId } : {}),
              ...(prev.detail ? { detail: prev.detail } : {}),
              attribution: prev.attribution,
            };
          }
          if (prev.status === "reserved") {
            return {
              ok: false,
              acted: false,
              uncertain: true,
              method: null,
              transport: null,
              reason: "steer_delivery_uncertain",
              detail:
                "A prior steer with this requestId was reserved before actuation completed (possible restart). Refusing blind replay.",
              attribution: prev.attribution,
            };
          }
          return {
            ok: false,
            acted: false,
            method: prev.method,
            transport: prev.transport,
            reason: "steer_previously_failed",
            ...(prev.detail ? { detail: prev.detail } : {}),
            attribution: prev.attribution,
          };
        }
      } else {
        const cached = recent.get(id);
        if (cached) {
          return cached.digest === digest &&
            cached.target === input.target &&
            cached.targetId === targetId &&
            cached.turnGeneration === normalizedGeneration &&
            cached.actorId === attribution.actorId
            ? cached.receipt
            : conflict;
        }
      }
    }

    const run = async (): Promise<SteerResult> => {
      const result = await actuate();
      if (!result.ok || !result.acted) {
        if (requestId && deps.reservations) {
          deps.reservations.settle(id, {
            status: "failed",
            method: result.method ?? null,
            transport: result.transport ?? null,
            messageId: null,
            detail: result.detail ?? result.reason ?? null,
            updatedAt: now(),
          });
        }
        return result;
      }
      if (!conversationId) {
        if (requestId && deps.reservations) {
          deps.reservations.settle(id, {
            status: "confirmed",
            method: result.method ?? null,
            transport: result.transport ?? null,
            messageId: null,
            detail: result.detail ?? null,
            updatedAt: now(),
          });
        }
        return { ...result, attribution };
      }
      try {
        await deps.post({
          id,
          conversationId,
          originNodeId: deps.nodeId,
          actorId: attribution.actorId,
          class: "agent",
          body: prompt,
          visibility: "workspace",
          policy: "durable",
          audience: { delivery: "none" },
          createdAt: now(),
          ...(requestId ? { requestId } : {}),
          metadata: {
            kind: "steer",
            target: input.target,
            targetId,
            turnGeneration: normalizedGeneration,
            flightId: flight?.id,
            invocationId: flight?.invocationId,
            sessionId,
            method: result.method,
            transport: result.transport,
            attribution,
            ...(requestId ? { clientMessageId: id } : {}),
          },
        });
        if (requestId && deps.reservations) {
          deps.reservations.settle(id, {
            status: "confirmed",
            method: result.method ?? null,
            transport: result.transport ?? null,
            messageId: id,
            detail: result.detail ?? null,
            updatedAt: now(),
          });
        }
        return { ...result, attribution, messageId: id };
      } catch {
        const detail = "Steered, but the conversation message could not be confirmed.";
        if (requestId && deps.reservations) {
          deps.reservations.settle(id, {
            status: "confirmed",
            method: result.method ?? null,
            transport: result.transport ?? null,
            messageId: null,
            detail,
            updatedAt: now(),
          });
        }
        return { ...result, attribution, detail };
      }
    };

    if (!requestId) return run();
    const result = run();
    pending.set(id, {
      digest,
      target: input.target,
      targetId,
      turnGeneration: normalizedGeneration,
      actorId: attribution.actorId,
      result,
    });
    try {
      const receipt = await result;
      if (receipt.ok && receipt.acted && !deps.reservations) {
        recent.set(id, {
          digest,
          target: input.target,
          targetId,
          turnGeneration: normalizedGeneration,
          actorId: attribution.actorId,
          receipt,
        });
        while (recent.size > 1024) recent.delete(recent.keys().next().value!);
      }
      return receipt;
    } finally {
      pending.delete(id);
    }
  };
}

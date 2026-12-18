import { createHash } from "node:crypto";
import type { FlightRecord, MessageRecord, ScoutAttribution } from "@openscout/protocol";
import { brokerAttributionFromMetadata } from "./broker-attribution.js";
import type { TurnActuationResult } from "./broker-turn-actuator.js";

export type SteerOptions = {
  prompt: string;
  attribution: ScoutAttribution;
  requestId?: string;
  allowRemoteForward: boolean;
};

export type SteerReceipt = { messageId?: string; attribution?: ScoutAttribution };

export function forwardedSteerReceipt(payload: Record<string, unknown>): SteerReceipt {
  const attribution = brokerAttributionFromMetadata(payload);
  return {
    ...(attribution ? { attribution } : {}),
    ...(typeof payload.messageId === "string" ? { messageId: payload.messageId } : {}),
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

export function createSteerRecorder(deps: {
  nodeId: string;
  createId: () => string;
  read: (id: string) => MessageRecord | undefined;
  post: (message: MessageRecord) => Promise<unknown>;
}) {
  // Coalesce simultaneous retries, including the interval before the Spine commit.
  const pending = new Map<string, { prompt: string; result: Promise<SteerResult> }>();
  const recent = new Map<string, { digest: string; receipt: SteerResult }>();

  return async function steer(input: LocalSteer, actuate: () => Promise<TurnActuationResult>): Promise<SteerResult> {
    const { sessionId, flight, conversationId, options: { attribution, requestId, prompt } } = input;
    const targetId = input.target === "flight" ? flight?.id : sessionId;
    const id = requestId
      ? "msg-steer-" + createHash("sha256").update(JSON.stringify([
          attribution.actorId, input.target, targetId, requestId,
        ])).digest("hex")
      : deps.createId();
    const conflict = { ok: false, acted: false, method: null, transport: null,
      reason: "request_id_conflict", detail: "This steer requestId was already used with a different prompt." };
    const digest = requestId ? createHash("sha256").update(prompt).digest("hex") : "";
    if (requestId) {
      const active = pending.get(id);
      if (active) return active.prompt === prompt ? active.result : conflict;
      const existing = deps.read(id);
      if (existing) {
        if (existing.body !== prompt || existing.actorId !== attribution.actorId || existing.metadata?.kind !== "steer") return conflict;
        const { method, transport } = existing.metadata;
        return { ok: true, acted: true, messageId: id, attribution,
          method: typeof method === "string" ? method : null, transport: typeof transport === "string" ? transport : null };
      }
      const cached = recent.get(id);
      if (cached) return cached.digest === digest ? cached.receipt : conflict;
    }

    const run = async (): Promise<SteerResult> => {
      const result = await actuate();
      if (!result.ok || !result.acted) return result;
      if (!conversationId) return { ...result, attribution };
      try {
        await deps.post({
          id, conversationId, originNodeId: deps.nodeId, actorId: attribution.actorId,
          class: "agent", body: prompt, visibility: "workspace", policy: "durable",
          audience: { delivery: "none" }, createdAt: Date.now(),
          ...(requestId ? { requestId } : {}),
          metadata: {
            kind: "steer", flightId: flight?.id, invocationId: flight?.invocationId, sessionId,
            method: result.method, transport: result.transport, attribution,
            ...(requestId ? { clientMessageId: id } : {}),
          },
        });
        return { ...result, attribution, messageId: id };
      } catch {
        // Never report a failed actuation after the harness accepted the prompt.
        return { ...result, attribution, detail: "Steered, but the conversation message could not be confirmed." };
      }
    };
    if (!requestId) return run();
    const result = run();
    pending.set(id, { prompt, result });
    try {
      const receipt = await result;
      // No local journal entry for a cardless session or remote conversation authority.
      if (receipt.ok && receipt.acted) {
        recent.set(id, { digest, receipt });
        while (recent.size > 1024) recent.delete(recent.keys().next().value!);
      }
      return receipt;
    } finally {
      pending.delete(id);
    }
  };
}

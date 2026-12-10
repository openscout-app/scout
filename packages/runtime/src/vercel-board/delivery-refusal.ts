import type { ScoutDeliverResponse, VercelBoardDeliveryRefusal } from "@openscout/protocol";

/** The runtime did not take a Board dispatch. The message carries the runtime's own reason. */
export class VercelBoardDeliveryRefusedError extends Error {
  constructor(readonly refusal: VercelBoardDeliveryRefusal, target: string) {
    const kind = [refusal.reason ?? refusal.kind, refusal.remediation].filter(Boolean).join(", ");
    super(`the runtime did not deliver to ${target} (${kind}): ${refusal.detail}`);
    this.name = "VercelBoardDeliveryRefusedError";
  }
}

/** What a refused delivery response says, or null when the runtime took it. */
export function vercelBoardDeliveryRefusal(response: ScoutDeliverResponse): VercelBoardDeliveryRefusal | null {
  if (response.kind === "delivery" && response.accepted) return null;
  if (response.kind === "question") {
    const dispatch = response.question;
    return {
      kind: "question", reason: dispatch?.kind,
      ...(response.remediation?.kind ? { remediation: response.remediation.kind } : {}),
      detail: (dispatch?.target?.detail ?? dispatch?.detail ?? response.remediation?.detail ?? "the runtime asked for a clearer target").trim(),
    };
  }
  if (response.kind === "rejected") {
    return {
      kind: "rejected", reason: response.reason,
      ...(response.remediation?.kind ? { remediation: response.remediation.kind } : {}),
      detail: (response.rejection?.detail ?? response.remediation?.detail ?? "the runtime rejected the target").trim(),
    };
  }
  return { kind: String((response as { kind?: unknown }).kind ?? "unknown"), detail: "the runtime did not accept the delivery" };
}

/** Throw the runtime's reason when it did not take a delivery. */
export function requireVercelBoardDelivery(response: ScoutDeliverResponse, target: string): asserts response is Extract<ScoutDeliverResponse, { kind: "delivery" }> {
  const refusal = vercelBoardDeliveryRefusal(response);
  if (refusal) throw new VercelBoardDeliveryRefusedError(refusal, target);
}

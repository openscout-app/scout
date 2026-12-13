import { VERCEL_BOARD_ADAPTER_ID } from "@openscout/protocol";

type Meta = Record<string, unknown> | null | undefined;

/** Classify deliveries by their provenance. An operator can quote the same
 * text in a chat, and the operator can be the requester for a system delivery. */
export function mobileCoordinationKind(meta: Meta, room: Meta) {
  if (!meta) return;
  if (meta.source === "broker-channel-attention" && meta.brokerGenerated === true
    && meta.attentionKind === "channel_pointer") return "broker_notice";
  if (meta.source === VERCEL_BOARD_ADAPTER_ID && typeof meta.vercelBoardTaskId === "string"
    && meta.vercelBoardTaskId) return "board_task";
  if (room?.source !== VERCEL_BOARD_ADAPTER_ID) return;
  if (typeof meta.vercelBoardPlanId === "string" && meta.vercelBoardPlanId
    && Array.isArray(meta.vercelBoardEvents)) return "board_update";
  // Lead messages predating structured events still carry a scoped delivery
  // request id and belong to the adapter's room.
  if (typeof meta.requestId === "string" && /^vercel-board-lead-[a-f0-9]{32}$/u.test(meta.requestId)) return "board_update";
}

import type { ConversationDefinition } from "./conversations.js";
import { VERCEL_BOARD_ADAPTER_ID } from "./vercel-board.js";

type Meta = Record<string, unknown> | null | undefined;

/** Classify deliveries by their provenance. An operator can quote the same
 * text in a chat, and the operator can be the requester for a system delivery. */
export function messageCoordinationKind(meta: Meta, room: Meta): "broker_notice" | "board_task" | "board_update" | undefined {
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

/** The conversation kinds a chat list shows. */
export const CHAT_SUMMARY_KINDS = ["channel", "direct", "group_direct", "thread"] as const satisfies readonly ConversationDefinition["kind"][];
export type ChatSummaryKind = typeof CHAT_SUMMARY_KINDS[number];
export const CHAT_SUMMARY_MAX_LIMIT = 1_000;

/** One local chat. Counts and `last` cover the window since `ChatSummaryPage.since`, without coordination traffic. */
export type ChatSummary = {
  id: string;
  kind: ChatSummaryKind;
  title: string;
  topic: string | null;
  participantIds: string[];
  last: { actorId: string; at: number; preview: string | null } | null;
  messageCount: number;
  unreadCount: number;
};

/**
 * `GET /v1/coordination/chats?view=summary`: this host's chats, newest visible
 * message first, with only the records their labels need. Names stay raw: the
 * client decides what to call the reader and a direct chat's counterpart.
 */
export type ChatSummaryPage = {
  schema: "scout.chat-summary/v1";
  since: number;
  items: ChatSummary[];
  /** Participants and latest authors of `items`. */
  actors: { id: string; kind: string; displayName?: string; metadata: Record<string, true> }[];
  /** Endpoints of each direct chat's counterpart. */
  endpoints: { id: string; agentId: string; state: string; preferred?: true; projectRoot?: string; cwd?: string; metadata: Record<string, unknown> }[];
};

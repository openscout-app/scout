/**
 * Inbox admission: whether a delivery may enter a recipient's inbox.
 *
 * An inbox is `open` (anyone who can route to the recipient may start with it)
 * or `replies` (only parties the recipient itself asked may write back). The
 * mode is consent by the recipient. It sits beside sender authorization (mesh
 * access, guest grants, workload grants) and never replaces it: a delivery
 * needs both.
 *
 * A reply credit is not a stored counter. It is an open flight that the
 * recipient requested from the sender. The flight's own lifecycle opens,
 * spends and closes the credit:
 * - progress and blocked replies on the flight are admitted and spend nothing;
 * - the final reply is admitted once and spends the credit;
 * - a replay of that final reply (same message id) is admitted again;
 * - a terminal flight (completed, failed, cancelled, dead) holds no credit.
 *
 * The writer binds a delivery to a flight from typed reply metadata
 * (`completionReply`) or the replied-to message. It never reads a flight from
 * the message body.
 *
 * Pure and synchronous. The runtime resolves the facts and decides here, on
 * the recipient's authority node, before any record is written.
 */

import type { FlightState } from "./invocations.js";
import type { MetadataMap, ScoutId } from "./common.js";

export const INBOX_MODES = ["open", "replies"] as const;
export type InboxMode = (typeof INBOX_MODES)[number];

/** Metadata key on an agent card or a session endpoint. Absent means `open`. */
export const INBOX_MODE_METADATA_KEY = "inboxMode";
/** Metadata key for actor ids the operator lets past a `replies` inbox. */
export const INBOX_ALLOW_METADATA_KEY = "inboxAllow";

export function parseInboxMode(value: unknown): InboxMode | undefined {
  return value === "open" || value === "replies" ? value : undefined;
}

/**
 * The mode in effect for a recipient. The agent card sets its durable mode; a
 * session endpoint may tighten it to `replies` and never loosen it. A
 * cardless session has only its endpoint. Unknown values read as absent.
 */
export function effectiveInboxMode(input: {
  agent?: { metadata?: MetadataMap } | null;
  endpoint?: { metadata?: MetadataMap } | null;
}): InboxMode {
  const agentMode = parseInboxMode(input.agent?.metadata?.[INBOX_MODE_METADATA_KEY]);
  const endpointMode = parseInboxMode(input.endpoint?.metadata?.[INBOX_MODE_METADATA_KEY]);
  return agentMode === "replies" || endpointMode === "replies" ? "replies" : "open";
}

/** Actor ids allowed past a `replies` inbox. Read only from operator-written card metadata. */
export function inboxAllowList(metadata: MetadataMap | undefined): readonly ScoutId[] {
  const value = metadata?.[INBOX_ALLOW_METADATA_KEY];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

const TERMINAL_FLIGHT_STATES: ReadonlySet<FlightState> = new Set(["completed", "failed", "cancelled"]);

/** The facts of the one flight a delivery is bound to. */
export interface InboxFlightFacts {
  id: ScoutId;
  requesterId: ScoutId;
  targetAgentId: ScoutId;
  state: FlightState;
  /** The message that already carried the flight's final reply, if any. */
  finalReplyMessageId?: ScoutId;
}

export type InboxReplyKind = "progress" | "blocked" | "final";

export interface InboxAdmissionInput {
  recipient: {
    id: ScoutId;
    mode: InboxMode;
    /** Who the recipient acts for (`agentOwnerId`). */
    ownerId?: ScoutId;
    allow?: readonly ScoutId[];
  };
  senderId: ScoutId;
  operatorId: ScoutId;
  /** Set only when the writer bound this delivery to a flight from typed fields. */
  flight?: InboxFlightFacts;
  /** The typed reply kind, when the delivery is a reply on `flight`. */
  replyKind?: InboxReplyKind;
  /** The id the writer will give the message: a stable function of sender and requestId. */
  messageId?: ScoutId;
  /** Whether the sender may discover the recipient at all (advertise scope, access). */
  senderCanDiscover: boolean;
}

export type InboxAdmitVia = "open" | "self" | "operator" | "owner" | "allow" | "flight_credit" | "flight_party";

export type InboxRefusalCode = "recipient_replies_only" | "reply_credit_spent" | "reply_credit_closed";

export type InboxAdmission =
  | { admit: true; via: InboxAdmitVia; spendsCredit: boolean }
  | {
      admit: false;
      code: InboxRefusalCode;
      /** True when the sender may not learn the recipient exists: report it as an unknown target. */
      conceal: boolean;
      detail: string;
      action: string;
    };

function flightOpen(flight: InboxFlightFacts): boolean {
  return !TERMINAL_FLIGHT_STATES.has(flight.state);
}

export function admitInboxDelivery(input: InboxAdmissionInput): InboxAdmission {
  const { recipient, senderId, flight } = input;
  if (recipient.mode === "open") return { admit: true, via: "open", spendsCredit: false };
  if (senderId === recipient.id) return { admit: true, via: "self", spendsCredit: false };
  if (senderId === input.operatorId) return { admit: true, via: "operator", spendsCredit: false };
  if (recipient.ownerId && senderId === recipient.ownerId) return { admit: true, via: "owner", spendsCredit: false };
  if (recipient.allow?.includes(senderId)) return { admit: true, via: "allow", spendsCredit: false };

  if (flight && flight.requesterId === recipient.id && flight.targetAgentId === senderId && input.replyKind) {
    const replay = Boolean(flight.finalReplyMessageId && input.messageId && flight.finalReplyMessageId === input.messageId);
    if (replay) return { admit: true, via: "flight_credit", spendsCredit: false };
    if (flight.finalReplyMessageId) return refuse(input, "reply_credit_spent");
    if (!flightOpen(flight)) return refuse(input, "reply_credit_closed");
    return { admit: true, via: "flight_credit", spendsCredit: input.replyKind === "final" };
  }

  // The recipient already works this flight: its requester may keep talking on it.
  if (flight && flight.targetAgentId === recipient.id && flight.requesterId === senderId && flightOpen(flight)) {
    return { admit: true, via: "flight_party", spendsCredit: false };
  }

  return refuse(input, "recipient_replies_only");
}

function refuse(input: InboxAdmissionInput, code: InboxRefusalCode): InboxAdmission {
  const conceal = !input.senderCanDiscover;
  const who = input.recipient.id;
  const flightId = input.flight?.id;
  switch (code) {
    case "reply_credit_spent":
      return { admit: false, code, conceal, detail: `${who} accepts only replies to its own asks, and flight ${flightId} already has its final reply.`,
        action: "Send another progress reply only while the flight is open, or ask the operator to reach the recipient." };
    case "reply_credit_closed":
      return { admit: false, code, conceal, detail: `${who} accepts only replies to its own asks, and flight ${flightId} is finished.`,
        action: "The recipient asked nothing that is still open. Ask the operator to reach the recipient." };
    default:
      return { admit: false, code, conceal, detail: `${who} accepts only replies to asks it sent.`,
        action: "Reply on the recipient's open task if it asked you; otherwise ask the operator to reach the recipient." };
  }
}

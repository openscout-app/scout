import type { ConversationDefinition } from "./conversations.js";
import type { FlightState } from "./invocations.js";
import type { ScoutId } from "./common.js";

/**
 * The threads under one conversation, as `GET /v1/conversations/:id/threads`
 * returns them: agent threads under a DM and channel threads alike, newest
 * activity first.
 *
 * A thread's lifecycle (open or archived) is separate from its work: a thread
 * stays open after its flight finishes, until someone archives it.
 */
export interface ConversationThreadListItem {
  conversation: ConversationDefinition;
  /** Set once the thread is archived; an archived thread is reopened by a new message. */
  archivedAt?: number;
  /** The newest flight in the thread, when this runtime still holds it. */
  latestFlight?: { id: ScoutId; state: FlightState; at: number };
  /** The later of the thread's creation and its newest flight. */
  lastActivityAt: number;
}

export interface ConversationThreadList {
  parentConversationId: ScoutId;
  threads: ConversationThreadListItem[];
  /** Pass as `cursor` for the next, older page; absent on the last page. */
  nextCursor?: string;
}

/** Conversation metadata key for the time a thread was archived. */
export const THREAD_ARCHIVED_AT_METADATA_KEY = "archivedAt";

export function threadArchivedAt(conversation: Pick<ConversationDefinition, "metadata">): number | undefined {
  const value = conversation.metadata?.[THREAD_ARCHIVED_AT_METADATA_KEY];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

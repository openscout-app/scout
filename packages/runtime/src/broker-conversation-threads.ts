import {
  threadArchivedAt,
  type ConversationBinding,
  type ConversationDefinition,
  type ConversationThreadList,
  type ConversationThreadListItem,
  type FlightRecord,
  type InvocationRequest,
} from "@openscout/protocol";

export const THREAD_LIST_DEFAULT_LIMIT = 50;
export const THREAD_LIST_MAX_LIMIT = 200;

function encodeCursor(item: ConversationThreadListItem): string {
  return Buffer.from(JSON.stringify([item.lastActivityAt, item.conversation.id])).toString("base64url");
}

function decodeCursor(cursor: string): [number, string] {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && typeof value[0] === "number" && typeof value[1] === "string") return [value[0], value[1]];
  } catch {}
  throw new TypeError("invalid cursor");
}

/**
 * The threads under one conversation, newest activity first, one page at a
 * time. Activity is the thread's creation or its newest flight, whichever is
 * later; the cursor is the last item's activity and id, so a page is stable
 * while new threads open above it.
 */
export function listConversationThreads(
  source: {
    conversations: Record<string, ConversationDefinition>;
    invocations?: Record<string, InvocationRequest>;
    flights?: Record<string, FlightRecord>;
  },
  parentConversationId: string,
  options: { cursor?: string; limit?: number; includeArchived?: boolean } = {},
): ConversationThreadList {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? THREAD_LIST_DEFAULT_LIMIT), 1), THREAD_LIST_MAX_LIMIT);
  const after = options.cursor ? decodeCursor(options.cursor) : undefined;
  const threads = Object.values(source.conversations).filter((conversation) =>
    conversation.kind === "thread" && conversation.parentConversationId === parentConversationId);
  const threadIds = new Set(threads.map((thread) => thread.id));

  const latest = new Map<string, { id: string; state: FlightRecord["state"]; at: number }>();
  for (const flight of Object.values(source.flights ?? {})) {
    const conversationId = source.invocations?.[flight.invocationId]?.conversationId;
    if (!conversationId || !threadIds.has(conversationId)) continue;
    const at = Math.max(flight.completedAt ?? 0, flight.startedAt ?? 0);
    const prior = latest.get(conversationId);
    if (!prior || at > prior.at || (at === prior.at && flight.id > prior.id)) {
      latest.set(conversationId, { id: flight.id, state: flight.state, at });
    }
  }

  const items: ConversationThreadListItem[] = [];
  for (const conversation of threads) {
    const archivedAt = threadArchivedAt(conversation);
    if (archivedAt !== undefined && !options.includeArchived) continue;
    const latestFlight = latest.get(conversation.id);
    items.push({
      conversation,
      ...(archivedAt !== undefined ? { archivedAt } : {}),
      ...(latestFlight ? { latestFlight } : {}),
      lastActivityAt: Math.max(conversation.createdAt ?? 0, latestFlight?.at ?? 0),
    });
  }
  items.sort((left, right) =>
    right.lastActivityAt - left.lastActivityAt || right.conversation.id.localeCompare(left.conversation.id));
  const start = after
    ? items.findIndex((item) =>
      item.lastActivityAt < after[0] || (item.lastActivityAt === after[0] && item.conversation.id.localeCompare(after[1]) < 0))
    : 0;
  const page = start < 0 ? [] : items.slice(start, start + limit);
  const more = start >= 0 && start + limit < items.length;
  return {
    parentConversationId,
    threads: page,
    ...(more && page.length ? { nextCursor: encodeCursor(page[page.length - 1]!) } : {}),
  };
}

export type ConversationBindingQuery = {
  conversationId?: string;
  platform?: string;
  externalChannelId?: string;
  externalThreadId?: string;
  /** The integration installation or connection the binding belongs to (`metadata.installationId`). */
  installationId?: string;
};

/**
 * Bindings that match every given field. An external address lookup names
 * the platform and its installation, so one workspace's channel id never
 * finds another's binding.
 */
export function findConversationBindings(
  bindings: Record<string, ConversationBinding>,
  query: ConversationBindingQuery,
): ConversationBinding[] {
  if (!query.conversationId && !(query.platform && query.externalChannelId)) {
    throw new TypeError("give conversationId, or platform and externalChannelId");
  }
  return Object.values(bindings)
    .filter((binding) =>
      (!query.conversationId || binding.conversationId === query.conversationId)
      && (!query.platform || binding.platform === query.platform)
      && (!query.externalChannelId || binding.externalChannelId === query.externalChannelId)
      && (query.externalThreadId === undefined || binding.externalThreadId === query.externalThreadId)
      && (!query.installationId || binding.metadata?.installationId === query.installationId))
    .sort((left, right) => left.id.localeCompare(right.id));
}

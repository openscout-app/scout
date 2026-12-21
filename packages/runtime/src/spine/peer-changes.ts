import type { SpineReaderPool } from "./reader.js";
import {
  openSpineChangeStream,
  type SpineChangeFilter,
  type SpineChangeStreamHandle,
} from "./stream.js";
import {
  memberCompositeId,
  splitMemberCompositeId,
  SpineError,
  type SpineChangeEntry,
  type SpineCollection,
  type SpineHead,
  type SpineRecordObject,
} from "./types.js";
import type { SpineHeadListener } from "./writer.js";

/**
 * The part of a node's Spine that its trusted peers may mirror.
 *
 * Shared means, for the node that serves the stream:
 * - its own node card;
 * - actors whose authority is this node;
 * - conversations whose `shareMode` is `shared`, with their members;
 * - messages in those conversations that this node originated.
 *
 * A message a peer forwarded here keeps the peer as its origin and is left
 * out: the peer serves it from its own stream. That keeps one origin per
 * record, so two hosts never send the same record.
 */
export const PEER_SHARED_COLLECTIONS: readonly SpineCollection[] = ["node", "actor", "conversation", "member", "message"];
/** Fingerprint of the replicated collection set and authority policy bound to peer cursors. */
export const PEER_REPLICATED_SET_HASH = `v1:authority:${PEER_SHARED_COLLECTIONS.join(",")}`;

/** Shared authority predicate used identically by live filter and initial snapshot. */
export function isLocalSharedConversation(
  record: SpineRecordObject | null | undefined,
  localNodeId: string,
): boolean {
  return Boolean(record && record.shareMode === "shared" && record.authorityNodeId === localNodeId);
}

const SNAPSHOT_PAGE = 200;
const SHARE_CACHE_LIMIT = 2_000;

export type PeerChangeFilterOptions = {
  reader: SpineReaderPool;
  localNodeId: string;
};

/** The log join returns `{ refOnly: true, bytes }` in place of a record too large to inline. */
function isRefOnly(record: unknown): boolean {
  return Boolean(record && typeof record === "object" && (record as { refOnly?: unknown }).refOnly === true);
}

/** A change entry's record, read again in full when the log join returned a blob reference. */
function fullRecord(reader: SpineReaderPool, entry: SpineChangeEntry): SpineRecordObject | null {
  const record = entry.record;
  if (record && !isRefOnly(record)) {
    const object = record as SpineRecordObject;
    // Inline message rows keep `body`; blob-backed rows carry `body: null` and a bodyRef.
    if (entry.coll !== "message" || object.body !== null || !object.bodyRef) return object;
  }
  return reader.get(entry.coll, entry.id, { hydrateBlob: true }).record;
}

/** Builds the filter that keeps shared records only. One per open stream. */
export function createPeerChangeFilter(options: PeerChangeFilterOptions): SpineChangeFilter {
  const { reader, localNodeId } = options;
  const shared = new Map<string, boolean>();

  const conversationShared = (conversationId: string): boolean => {
    const cached = shared.get(conversationId);
    if (cached !== undefined) return cached;
    const record = reader.get("conversation", conversationId).record;
    const value = isLocalSharedConversation(record, localNodeId);
    if (shared.size >= SHARE_CACHE_LIMIT) shared.clear();
    shared.set(conversationId, value);
    return value;
  };

  return (entry) => {
    switch (entry.coll) {
      case "node": {
        if (entry.id !== localNodeId) return null;
        if (entry.op === "del") return entry;
        const record = fullRecord(reader, entry);
        return record ? { ...entry, record } : null;
      }
      case "actor": {
        // A deleted actor has no record left to check. Every actor this node is
        // the authority for was shared, and any other actor is another node's,
        // so the id alone reveals nothing private.
        if (entry.op === "del") return entry;
        const record = fullRecord(reader, entry);
        return record && record.authorityNodeId === localNodeId ? { ...entry, record } : null;
      }
      case "conversation": {
        // A delete carries no record, so it cannot show the conversation was
        // shared. Spine has no conversation delete today; drop one if it comes.
        if (entry.op === "del") return null;
        const record = fullRecord(reader, entry);
        const isShared = isLocalSharedConversation(record, localNodeId);
        shared.set(entry.id, isShared);
        return record && isShared ? { ...entry, record } : null;
      }
      case "member": {
        const ids = splitMemberCompositeId(entry.id);
        if (!ids || !conversationShared(ids.conversationId)) return null;
        if (entry.op === "del") return entry;
        const record = fullRecord(reader, entry);
        return record ? { ...entry, record } : null;
      }
      case "message": {
        if (entry.op === "del") return null;
        const record = fullRecord(reader, entry);
        if (!record || record.originNodeId !== localNodeId) return null;
        const conversationId = typeof record.conversationId === "string" ? record.conversationId : "";
        return conversationId && conversationShared(conversationId) ? { ...entry, record } : null;
      }
      default:
        return null;
    }
  };
}

function snapshotEntry(seq: number, ts: number, coll: SpineCollection, id: string, record: SpineRecordObject): SpineChangeEntry {
  return { seq, ts, coll, id, rev: 0, op: "put", record };
}

/**
 * Every shared record as it is now, read page by page. Entries carry the
 * snapshot head seq: the stream that follows resumes after it, so a record
 * that changes while the snapshot is read is sent again from the log.
 */
export function* peerSnapshotEntries(
  reader: SpineReaderPool,
  localNodeId: string,
  seq: number,
  now: () => number = Date.now,
): Generator<SpineChangeEntry> {
  const self = reader.get("node", localNodeId).record;
  if (self) yield snapshotEntry(seq, now(), "node", localNodeId, self);

  for (let before: string | null = null; ;) {
    const page = reader.listInternal("actor", { authorityNodeId: localNodeId }, { before, limit: SNAPSHOT_PAGE });
    for (const actor of page.items) {
      if (typeof actor.id === "string") yield snapshotEntry(seq, now(), "actor", actor.id, actor);
    }
    if (!page.hasMore || !page.nextCursor) break;
    before = page.nextCursor;
  }

  const sharedConversations: string[] = [];
  for (let before: string | null = null; ;) {
    const page = reader.listInternal("conversation", {}, { before, limit: SNAPSHOT_PAGE });
    for (const conversation of page.items) {
      if (!isLocalSharedConversation(conversation, localNodeId) || typeof conversation.id !== "string") continue;
      sharedConversations.push(conversation.id);
      yield snapshotEntry(seq, now(), "conversation", conversation.id, conversation);
    }
    if (!page.hasMore || !page.nextCursor) break;
    before = page.nextCursor;
  }

  for (const conversationId of sharedConversations) {
    for (let before: string | null = null; ;) {
      const page = reader.listInternal("member", { conversationId }, { before, limit: SNAPSHOT_PAGE });
      for (const member of page.items) {
        if (typeof member.actorId !== "string") continue;
        yield snapshotEntry(seq, now(), "member", memberCompositeId(conversationId, member.actorId), member);
      }
      if (!page.hasMore || !page.nextCursor) break;
      before = page.nextCursor;
    }
    for (let before: string | null = null; ;) {
      const page = reader.listInternal("message", { conversationId }, { before, limit: SNAPSHOT_PAGE });
      for (const listed of page.items) {
        if (listed.originNodeId !== localNodeId || typeof listed.id !== "string") continue;
        const message = listed.body === null && listed.bodyRef
          ? reader.get("message", listed.id, { hydrateBlob: true }).record ?? listed
          : listed;
        yield snapshotEntry(seq, now(), "message", listed.id, message);
      }
      if (!page.hasMore || !page.nextCursor) break;
      before = page.nextCursor;
    }
  }
}

export type PeerChangeStreamOptions = {
  reader: SpineReaderPool;
  subscribeHead: (listener: SpineHeadListener) => () => void;
  localNodeId: string;
  /**
   * Resume cursor `<storeId>:<storeEpoch>:<seq>` (or a shorter form accepted
   * by `parseStreamCursor`). Absent: send a snapshot, then stream live.
   */
  after?: { after: number; storeId?: string; storeEpoch?: number };
  heartbeatMs?: number;
  maxPendingFrames?: number;
  signal?: AbortSignal;
  onShed?: (reason: string) => void;
  now?: () => number;
};

function sseFrame(event: string, data: unknown, id?: string): string {
  return `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * The stream a peer reads to mirror this node's shared records.
 *
 * With a cursor it is the Spine change stream from that cursor, filtered.
 * A stale cursor fails before the stream opens: 409 `store_mismatch` or
 * `cursor_ahead`, or 410 `cursor_compacted`. The peer then asks again
 * without a cursor and gets a snapshot.
 *
 * Without a cursor it sends `snapshot-begin`, one `snapshot` frame per shared
 * record, and `snapshot-end` (whose id is the resume cursor), then continues
 * with the filtered live stream from the snapshot head.
 */
export function openPeerChangeStream(options: PeerChangeStreamOptions): SpineChangeStreamHandle {
  const { reader, subscribeHead, localNodeId } = options;
  const filter = createPeerChangeFilter({ reader, localNodeId });
  const liveOptions = {
    reader,
    subscribeHead,
    heartbeatMs: options.heartbeatMs,
    maxPendingFrames: options.maxPendingFrames,
    signal: options.signal,
    onShed: options.onShed,
    filter,
  };

  if (options.after) {
    return openSpineChangeStream({ ...liveOptions, ...options.after });
  }

  const head: SpineHead = reader.head();
  const now = options.now ?? Date.now;
  const encoder = new TextEncoder();
  const entries = peerSnapshotEntries(reader, localNodeId, head.seq, now);
  const store = { storeId: head.storeId, storeEpoch: head.storeEpoch, seq: head.seq };
  let phase: "begin" | "records" | "live" | "closed" = "begin";
  let live: SpineChangeStreamHandle | null = null;
  let liveReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  const close = () => {
    if (phase === "closed") return;
    phase = "closed";
    live?.close();
    void liveReader?.cancel().catch(() => undefined);
    try { controllerRef?.close(); } catch {}
  };
  options.signal?.addEventListener("abort", close, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      if (options.signal?.aborted) close();
    },
    async pull(controller) {
      try {
        if (phase === "begin") {
          phase = "records";
          controller.enqueue(encoder.encode(sseFrame("snapshot-begin", store)));
          return;
        }
        if (phase === "records") {
          const next = entries.next();
          if (!next.done) {
            controller.enqueue(encoder.encode(sseFrame("snapshot", next.value)));
            return;
          }
          // Open the live stream only now: opened earlier, its bounded queue
          // would fill during a long snapshot and shed this consumer.
          live = openSpineChangeStream({
            ...liveOptions,
            after: head.seq,
            storeId: head.storeId,
            storeEpoch: head.storeEpoch,
          });
          liveReader = live.stream.getReader();
          phase = "live";
          controller.enqueue(encoder.encode(sseFrame("snapshot-end", store, `${head.storeId}:${head.storeEpoch}:${head.seq}`)));
          return;
        }
        if (phase === "live" && liveReader) {
          const { value, done } = await liveReader.read();
          if (done) {
            close();
            return;
          }
          if (phase === "live") controller.enqueue(value);
        }
      } catch (error) {
        const payload = error instanceof SpineError
          ? error.toJSON()
          : { error: "stream_error", message: error instanceof Error ? error.message : String(error) };
        try { controller.enqueue(encoder.encode(sseFrame("error", payload))); } catch {}
        close();
      }
    },
    cancel() {
      close();
    },
  }, new CountQueuingStrategy({ highWaterMark: Math.max(1, options.maxPendingFrames ?? 32) }));

  return { head, stream, close };
}

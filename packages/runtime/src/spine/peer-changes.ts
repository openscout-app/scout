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
 * - messages in those conversations that this node originated;
 * - locally shared work and its events, shows and operator needs.
 *
 * A message a peer forwarded here keeps the peer as its origin and is left
 * out: the peer serves it from its own stream. That keeps one origin per
 * record, so two hosts never send the same record.
 */
export const PEER_SHARED_COLLECTIONS: readonly SpineCollection[] = ["node", "actor", "conversation", "member", "message", "work", "work_event", "show", "decision"];
/** Fingerprint of the replicated collection set and authority policy bound to peer cursors. */
export const PEER_REPLICATED_SET_HASH = `v2:authority-2:${PEER_SHARED_COLLECTIONS.join(",")}`;

/** Shared authority predicate used identically by live filter and initial snapshot. */
export function isLocalSharedConversation(
  record: SpineRecordObject | null | undefined,
  localNodeId: string,
): boolean {
  return Boolean(record && record.shareMode === "shared" && record.authorityNodeId === localNodeId);
}

const SNAPSHOT_PAGE = 200;

export type PeerChangeFilterOptions = {
  reader: SpineReaderPool;
  localNodeId: string;
};

/** The log join returns `{ refOnly: true, bytes }` in place of a record too large to inline. */
function isRefOnly(record: unknown): boolean {
  return Boolean(record && typeof record === "object" && (record as { refOnly?: unknown }).refOnly === true);
}

/** Dependants inherit visibility, never authority from a foreign parent. */
export function isRecordPeerShared(
  { reader, localNodeId }: PeerChangeFilterOptions,
  coll: SpineCollection, id: string, record: SpineRecordObject | null,
): boolean {
  const parent = (kind: "conversation" | "work", key: unknown) =>
    typeof key === "string" && isLocalSharedConversation(reader.get(kind, key).record, localNodeId);
  switch (coll) {
    case "node": return id === localNodeId;
    case "actor": return !record || record.authorityNodeId === localNodeId;
    case "work":
    case "conversation": return isLocalSharedConversation(record, localNodeId);
    case "member": return parent("conversation", splitMemberCompositeId(id)?.conversationId);
    case "message": return record?.originNodeId === localNodeId && parent("conversation", record.conversationId);
    case "work_event":
    case "decision":
    case "show": {
      if (!record || (coll === "decision" && record.kind !== "need")) return false;
      if (record.authorityNodeId !== undefined && record.authorityNodeId !== localNodeId) return false;
      if (record.shareMode !== undefined && record.shareMode !== "shared") return false;
      if (record.workId || coll === "work_event") {
        return parent("work", record.workId)
          && (!record.conversationId || parent("conversation", record.conversationId));
      }
      if (record.conversationId) return parent("conversation", record.conversationId);
      return isLocalSharedConversation(record, localNodeId);
    }
    default: return false;
  }
}

export function createPeerChangeFilter(options: PeerChangeFilterOptions): SpineChangeFilter {
  return entry => {
    if (!PEER_SHARED_COLLECTIONS.includes(entry.coll)) return null;
    // Resolve metadata before opening a blob; private bodies stay on disk.
    let record = entry.op === "del" ? null : entry.record && !isRefOnly(entry.record)
      ? entry.record as SpineRecordObject
      : options.reader.get(entry.coll, entry.id).record;
    if (!record && entry.op !== "del") return null;
    if (!isRecordPeerShared(options, entry.coll, entry.id, record)) return null;
    // Cached previews can outlive the message's visibility. Only ship bodies via filtered messages.
    if (entry.coll === "conversation" && record) record = { ...record, previewText: null };
    if (entry.coll === "message" && record?.body === null && record.bodyRef) {
      record = options.reader.get(entry.coll, entry.id, { hydrateBlob: true }).record;
      if (!record) return null;
    }
    return record ? { ...entry, record } : entry;
  };
}

export function* peerSnapshotEntries(
  reader: SpineReaderPool,
  localNodeId: string,
  seq: number,
  now: () => number = Date.now,
): Generator<SpineChangeEntry> {
  const filter = createPeerChangeFilter({ reader, localNodeId });
  function* records(coll: SpineCollection, scope: Record<string, string> = {}): Generator<SpineChangeEntry> {
    for (let before: string | null = null; ;) {
      const page = reader.listInternal(coll, scope, { before, limit: SNAPSHOT_PAGE, stableParentOrder: true });
      for (const record of page.items) {
        const id = coll === "member"
          ? memberCompositeId(String(record.conversationId), String(record.actorId))
          : record.id;
        if (typeof id !== "string") continue;
        const rev = coll === "work" && typeof record.rev === "number" ? record.rev : 0;
        const entry = filter({ seq, ts: now(), coll, id, rev, op: "put", record });
        if (entry) yield entry;
      }
      if (!page.hasMore || !page.nextCursor) return;
      before = page.nextCursor;
    }
  }
  // Do not page through private message histories or unrelated work events.
  // The same predicate still checks each descendant, including its origin.
  for (const coll of PEER_SHARED_COLLECTIONS) {
    if (coll === "member" || coll === "message" || coll === "work_event") continue;
    for (const entry of records(coll)) {
      yield entry;
      if (coll === "conversation") {
        yield* records("member", { conversationId: entry.id });
        yield* records("message", { conversationId: entry.id });
      }
      if (coll === "work") yield* records("work_event", { workId: entry.id });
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
  const head = reader.head();
  // Epoch is the log position of the last visibility transition. An offline
  // peer cannot skip revocations even if it missed the resync frame.
  const resyncRequired = () => reader.visibilityEpoch() > (options.after?.after ?? head.seq);
  const liveOptions = {
    resyncRequired,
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
          if (resyncRequired()) {
            controller.enqueue(encoder.encode(sseFrame("resync_required", { reason: "visibility_epoch" })));
            close();
            return;
          }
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

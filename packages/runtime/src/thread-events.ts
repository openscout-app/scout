import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";

import type {
  ConversationDefinition,
  ThreadEventEnvelope,
  ThreadSnapshot,
  ThreadWatchCloseRequest,
  ThreadWatchError,
  ThreadWatchOpenRequest,
  ThreadWatchOpenResponse,
  ThreadWatchRenewRequest,
  ThreadWatchRenewResponse,
} from "@openscout/protocol";
import { encodeSseFrame } from "./sse-wire.js";

export type ThreadEventProjectionStore = {
  oldestThreadSeq(conversationId: string): Promise<number>;
  latestThreadSeq(conversationId: string): Promise<number>;
  listThreadEvents(options: {
    conversationId: string;
    afterSeq?: number;
    limit?: number;
  }): Promise<ThreadEventEnvelope[]>;
  getThreadSnapshot(conversationId: string): Promise<ThreadSnapshot | null>;
};

type ConversationLookup = {
  conversation(conversationId: string): ConversationDefinition | undefined;
};

type LiveWatch = {
  watchId: string;
  conversationId: string;
  watcherNodeId: string;
  watcherId: string;
  acceptedAfterSeq: number;
  leaseExpiresAt: number;
  mode: "summary" | "shared";
  clients: Set<WatchClient>;
};

export class ThreadWatchProtocolError extends Error {
  constructor(
    readonly status: number,
    readonly body: ThreadWatchError,
  ) {
    super(body.message);
  }
}

function watchKey(conversationId: string, watcherNodeId: string, watcherId: string): string {
  return `${conversationId}:${watcherNodeId}:${watcherId}`;
}

/** Live bytes one watcher may leave unread, and how long it may take to read what it has. */
const MAX_UNREAD_LIVE_BYTES = 4 * 1024 * 1024;
const WATCH_DRAIN_TIMEOUT_MS = 30_000;

/**
 * One open watch stream. A watcher has no reconnect of its own, so a short
 * burst past the socket's high-water mark must not cut it off. It is dropped
 * when the unread live bytes pass the limit, or when it reads nothing in time.
 * Neither ever holds up `publish()` or another watcher.
 */
class WatchClient {
  private unread = 0;
  private closed = false;
  private deadline: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly response: RuntimeHttpResponseLike,
    private readonly release: (client: WatchClient) => void,
    private readonly limits: { maxUnreadBytes: number; drainTimeoutMs: number },
  ) {
    response.on("drain", () => this.settle());
    response.on("close", () => this.gone());
    response.on("error", () => this.gone());
  }

  /** The replay is bounded by its row limit, so only live frames count against the byte limit. */
  write(frame: Uint8Array, live = true): void {
    if (this.closed) return;
    if (this.response.destroyed || this.response.writableEnded) return this.gone();
    try {
      if (this.response.write(frame) !== false) return;
    } catch {
      return this.drop();
    }
    this.deadline ??= setTimeout(() => this.drop(), this.limits.drainTimeoutMs);
    this.deadline.unref?.();
    if (live && (this.unread += frame.byteLength) > this.limits.maxUnreadBytes) this.drop();
  }

  /** End the stream. What the socket already holds still has until the deadline to go out. */
  end(): void {
    if (this.closed) return;
    this.closed = true;
    this.release(this);
    try { this.response.end(); } catch { this.response.destroy?.(); }
  }

  private drop(): void {
    this.gone();
    if (this.response.destroy) this.response.destroy(); else this.response.end();
  }

  private gone(): void {
    this.settle();
    if (this.closed) return;
    this.closed = true;
    this.release(this);
  }

  private settle(): void {
    clearTimeout(this.deadline);
    this.deadline = undefined;
    this.unread = 0;
  }
}

export class ThreadEventPlane {
  private readonly watches = new Map<string, LiveWatch>();
  private readonly watchIdsByKey = new Map<string, string>();
  private readonly watchIdsByConversation = new Map<string, Set<string>>();

  constructor(
    private readonly options: {
      nodeId: string;
      runtime: ConversationLookup;
      projection: ThreadEventProjectionStore;
      defaultLeaseMs?: number;
      maxLeaseMs?: number;
      maxReplayLimit?: number;
      maxUnreadBytes?: number;
      drainTimeoutMs?: number;
    },
  ) {}

  async openWatch(request: ThreadWatchOpenRequest): Promise<ThreadWatchOpenResponse> {
    const conversation = this.requireConversationAuthority(request.conversationId);
    this.requireRemoteWatchAllowed(conversation);

    const afterSeq = Math.max(0, request.afterSeq ?? 0);
    const oldestSeq = await this.options.projection.oldestThreadSeq(conversation.id);
    const latestSeq = await this.options.projection.latestThreadSeq(conversation.id);

    if (latestSeq > 0 && oldestSeq > 0 && afterSeq < oldestSeq - 1) {
      throw new ThreadWatchProtocolError(409, {
        code: "cursor_out_of_range",
        message: `thread cursor ${afterSeq} is older than retained seq ${oldestSeq}`,
      });
    }

    const key = watchKey(conversation.id, request.watcherNodeId, request.watcherId);
    const existingWatchId = this.watchIdsByKey.get(key);
    if (existingWatchId) {
      this.closeWatchInternal(existingWatchId);
    }

    const watchId = `thread-watch:${conversation.id}:${request.watcherNodeId}:${request.watcherId}`;
    const leaseExpiresAt = Date.now() + this.normalizeLeaseMs(request.leaseMs);
    const watch: LiveWatch = {
      watchId,
      conversationId: conversation.id,
      watcherNodeId: request.watcherNodeId,
      watcherId: request.watcherId,
      acceptedAfterSeq: afterSeq,
      leaseExpiresAt,
      mode: conversation.shareMode === "summary" ? "summary" : "shared",
      clients: new Set(),
    };
    this.watches.set(watchId, watch);
    this.watchIdsByKey.set(key, watchId);
    this.indexWatch(watch);

    return {
      watchId,
      conversationId: conversation.id,
      authorityNodeId: conversation.authorityNodeId,
      acceptedAfterSeq: afterSeq,
      latestSeq,
      leaseExpiresAt,
      mode: watch.mode,
    };
  }

  async renewWatch(request: ThreadWatchRenewRequest): Promise<ThreadWatchRenewResponse> {
    const watch = this.requireLiveWatch(request.watchId);
    watch.leaseExpiresAt = Date.now() + this.normalizeLeaseMs(request.leaseMs);
    return {
      watchId: watch.watchId,
      leaseExpiresAt: watch.leaseExpiresAt,
    };
  }

  async closeWatch(request: ThreadWatchCloseRequest): Promise<void> {
    this.closeWatchInternal(request.watchId);
  }

  async replay(options: {
    conversationId: string;
    afterSeq: number;
    limit?: number;
  }): Promise<ThreadEventEnvelope[]> {
    const conversation = this.requireConversationAuthority(options.conversationId);
    this.requireRemoteWatchAllowed(conversation);

    const oldestSeq = await this.options.projection.oldestThreadSeq(conversation.id);
    const latestSeq = await this.options.projection.latestThreadSeq(conversation.id);
    if (latestSeq > 0 && oldestSeq > 0 && options.afterSeq < oldestSeq - 1) {
      throw new ThreadWatchProtocolError(409, {
        code: "cursor_out_of_range",
        message: `thread cursor ${options.afterSeq} is older than retained seq ${oldestSeq}`,
      });
    }

    return this.options.projection.listThreadEvents({
      conversationId: conversation.id,
      afterSeq: options.afterSeq,
      limit: Math.min(options.limit ?? 500, this.options.maxReplayLimit ?? 2_000),
    });
  }

  async snapshot(conversationId: string): Promise<ThreadSnapshot> {
    const conversation = this.requireConversationAuthority(conversationId);
    this.requireRemoteWatchAllowed(conversation);

    const snapshot = await this.options.projection.getThreadSnapshot(conversation.id);
    if (!snapshot) {
      throw new ThreadWatchProtocolError(404, {
        code: "unknown_conversation",
        message: `unknown conversation ${conversation.id}`,
      });
    }
    return snapshot;
  }

  async streamWatch(
    watchId: string,
    request: RuntimeHttpRequestLike,
    response: RuntimeHttpResponseLike,
  ): Promise<void> {
    const watch = this.requireLiveWatch(watchId);
    let connected = true;
    const client = new WatchClient(response, (gone) => {
      connected = false;
      watch.clients.delete(gone);
    }, {
      maxUnreadBytes: this.options.maxUnreadBytes ?? MAX_UNREAD_LIVE_BYTES,
      drainTimeoutMs: this.options.drainTimeoutMs ?? WATCH_DRAIN_TIMEOUT_MS,
    });
    const backlog = await this.options.projection.listThreadEvents({
      conversationId: watch.conversationId,
      afterSeq: watch.acceptedAfterSeq,
      limit: this.options.maxReplayLimit ?? 2_000,
    });
    // The watcher can leave during the read. Added now, it would never be removed.
    if (!connected) return;

    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    client.write(encodeSseFrame("hello", {
      watchId: watch.watchId,
      conversationId: watch.conversationId,
      leaseExpiresAt: watch.leaseExpiresAt,
    }), false);
    for (const event of backlog) {
      client.write(encodeSseFrame("thread.event", event), false);
    }
    if (connected) watch.clients.add(client);
    request.on("close", () => client.end());
  }

  publish(events: ThreadEventEnvelope[]): void {
    for (const event of events) {
      const watchIds = this.watchIdsByConversation.get(event.conversationId);
      if (!watchIds || watchIds.size === 0) {
        continue;
      }

      // Encoded for the first watcher and shared by the rest.
      let frame: Uint8Array | undefined;
      for (const watchId of [...watchIds]) {
        const watch = this.watches.get(watchId);
        if (!watch) {
          watchIds.delete(watchId);
          continue;
        }
        if (watch.leaseExpiresAt <= Date.now()) {
          this.closeWatchInternal(watchId);
          continue;
        }
        for (const client of watch.clients) {
          client.write(frame ??= encodeSseFrame("thread.event", event));
        }
      }
    }
  }

  private normalizeLeaseMs(requestedLeaseMs?: number): number {
    const defaultLeaseMs = this.options.defaultLeaseMs ?? 30_000;
    const maxLeaseMs = this.options.maxLeaseMs ?? 300_000;
    if (!requestedLeaseMs || !Number.isFinite(requestedLeaseMs) || requestedLeaseMs <= 0) {
      return defaultLeaseMs;
    }
    return Math.min(Math.max(requestedLeaseMs, 5_000), maxLeaseMs);
  }

  private requireConversationAuthority(conversationId: string): ConversationDefinition {
    const conversation = this.options.runtime.conversation(conversationId);
    if (!conversation) {
      throw new ThreadWatchProtocolError(404, {
        code: "unknown_conversation",
        message: `unknown conversation ${conversationId}`,
      });
    }
    if (conversation.authorityNodeId !== this.options.nodeId) {
      throw new ThreadWatchProtocolError(409, {
        code: "no_responder",
        message: `conversation ${conversationId} is owned by ${conversation.authorityNodeId}`,
      });
    }
    return conversation;
  }

  private requireRemoteWatchAllowed(conversation: ConversationDefinition): void {
    if (conversation.shareMode === "local") {
      throw new ThreadWatchProtocolError(403, {
        code: "forbidden",
        message: `conversation ${conversation.id} does not allow remote watches`,
      });
    }
  }

  private requireLiveWatch(watchId: string): LiveWatch {
    const watch = this.watches.get(watchId);
    if (!watch) {
      throw new ThreadWatchProtocolError(404, {
        code: "invalid_request",
        message: `unknown watch ${watchId}`,
      });
    }
    if (watch.leaseExpiresAt <= Date.now()) {
      this.closeWatchInternal(watchId);
      throw new ThreadWatchProtocolError(410, {
        code: "lease_expired",
        message: `watch ${watchId} lease expired`,
      });
    }
    return watch;
  }

  private indexWatch(watch: LiveWatch): void {
    const ids = this.watchIdsByConversation.get(watch.conversationId) ?? new Set<string>();
    ids.add(watch.watchId);
    this.watchIdsByConversation.set(watch.conversationId, ids);
  }

  private closeWatchInternal(watchId: string): void {
    const watch = this.watches.get(watchId);
    if (!watch) {
      return;
    }

    this.watches.delete(watchId);
    this.watchIdsByKey.delete(watchKey(watch.conversationId, watch.watcherNodeId, watch.watcherId));

    const ids = this.watchIdsByConversation.get(watch.conversationId);
    if (ids) {
      ids.delete(watchId);
      if (ids.size === 0) {
        this.watchIdsByConversation.delete(watch.conversationId);
      }
    }

    for (const client of watch.clients) {
      client.end();
    }
  }
}

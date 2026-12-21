import { json } from "./broker-http-helpers.js";
import type { MeshPeerFetch } from "./mesh-peer-client.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { spineResponseHeaders, pipeWebResponseToNode } from "./spine/http.js";
import { openPeerChangeStream, PEER_REPLICATED_SET_HASH } from "./spine/peer-changes.js";
import type { PeerStoreRef, SpinePeerMirror } from "./spine/peer-mirror.js";
import type { SpineReaderPool } from "./spine/reader.js";
import { parseStreamCursor } from "./spine/stream.js";
import { resolveSpineCollection, SpineError, type SpineChangeEntry } from "./spine/types.js";
import type { SpineHeadListener } from "./spine/writer.js";

/**
 * Peer links: each runtime keeps one change stream open to each trusted
 * peer and mirrors that peer's shared Spine records (fleet board, step 1).
 *
 * Serving side: `GET /v1/mesh/changes/stream` (control tier) is this node's
 * Spine change stream filtered to shared records (spine/peer-changes.ts).
 *
 * Reading side: one link per trusted peer. The link resumes from the cursor
 * it stored in Spine, backs off from 1 s to 30 s while the peer is away, and
 * falls back to a full snapshot when the peer's store changed or its log no
 * longer holds the cursor. Mirrored rows are read-only and keyed by origin
 * node (spine/peer-mirror.ts). Delivery to local agents is not done here.
 */

export const MESH_PEER_CHANGES_PATH = "/v1/mesh/changes/stream";

/** Stream errors that mean "your cursor is no good here": resync from a snapshot. */
const RESYNC_CODES = new Set(["store_mismatch", "cursor_compacted", "cursor_ahead"]);

/* ── Serving side ── */

export type MeshPeerChangesDeps = {
  reader: SpineReaderPool;
  subscribeHead: (listener: SpineHeadListener) => () => void;
  localNodeId: string;
  heartbeatMs?: number;
  onShed?: (reason: string) => void;
  /**
   * The current tier of a peer key's active grant, or undefined when it has
   * none (revoked, expired or never granted). The ingress gate checks a grant
   * once per request; an open stream asks again every `grantCheckMs`.
   */
  peerGrantTier?: (keyId: string) => "observe" | "control" | undefined;
  grantCheckMs?: number;
};

const DEFAULT_GRANT_CHECK_MS = 15_000;

export type MeshPeerLinkHttpDeps = {
  changes?: MeshPeerChangesDeps;
  links?: MeshPeerLinks;
  mirror?: SpinePeerMirror;
};

function isLocal(request: RuntimeHttpRequestLike): boolean {
  const context = request.transportContext;
  return Boolean(context) && context!.transport !== "remote" && !context!.guest && !context!.scoped;
}

/** Returns true when the route was handled. */
export async function handleBrokerMeshPeerLinkRoute(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  url: URL,
  method: string,
  deps: MeshPeerLinkHttpDeps,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/v1/mesh/changes/stream") {
    // Control tier at the gate. Message bodies ride this stream, so a remote
    // caller must also be a verified control-tier peer, even when the gate
    // only warns.
    const context = request.transportContext;
    if (!context || context.guest || context.scoped || (context.transport === "remote" && !context.peer)) {
      json(response, 403, { error: "peer_signature_required" });
      return true;
    }
    const peerKeyId = context.transport === "remote" ? context.peer!.keyId : null;
    if (context.transport === "remote" && context.peer!.tier !== "control") {
      json(response, 403, { error: "control_tier_required" });
      return true;
    }
    const changes = deps.changes;
    if (!changes) {
      json(response, 503, { error: "peer_changes_unavailable" });
      return true;
    }
    const abort = new AbortController();
    response.on("close", () => abort.abort());
    // A grant revoked or expired while the stream is open ends the stream.
    // The peer reconnects, and the gate then refuses it.
    if (peerKeyId && changes.peerGrantTier) {
      const grantTier = changes.peerGrantTier;
      const timer = setInterval(() => {
        if (grantTier(peerKeyId) !== "control") abort.abort();
      }, changes.grantCheckMs ?? DEFAULT_GRANT_CHECK_MS);
      timer.unref?.();
      abort.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    }
    let handle: ReturnType<typeof openPeerChangeStream>;
    try {
      const rawAfter = url.searchParams.get("after")?.trim();
      const rawSet = url.searchParams.get("set")?.trim();
      if ((rawAfter || rawSet) && rawSet !== PEER_REPLICATED_SET_HASH) {
        json(response, 409, {
          error: "store_mismatch",
          message: "Peer replicated collection set changed; resync from snapshot.",
        });
        return true;
      }
      handle = openPeerChangeStream({
        reader: changes.reader,
        subscribeHead: changes.subscribeHead,
        localNodeId: changes.localNodeId,
        ...(rawAfter ? { after: parseStreamCursor(rawAfter) } : {}),
        heartbeatMs: changes.heartbeatMs,
        signal: abort.signal,
        onShed: changes.onShed,
      });
    } catch (error) {
      if (error instanceof SpineError) json(response, error.status, error.toJSON());
      else json(response, 500, { error: "internal_error", message: error instanceof Error ? error.message : String(error) });
      return true;
    }
    await pipeWebResponseToNode(new Response(handle.stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        ...spineResponseHeaders(handle.head),
        "Scout-Replicated-Set": PEER_REPLICATED_SET_HASH,
      },
    }), response, { abort: () => abort.abort(), onShed: changes.onShed });
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/mesh/peer-links") {
    if (!isLocal(request)) {
      json(response, 403, { error: "local_only" });
      return true;
    }
    json(response, 200, { links: deps.links?.status() ?? [], mirror: deps.mirror?.summary() ?? [] });
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/mesh/peer-mirror/stream") {
    if (!isLocal(request)) {
      json(response, 403, { error: "local_only" });
      return true;
    }
    if (!deps.mirror) {
      json(response, 503, { error: "peer_mirror_unavailable" });
      return true;
    }
    const raw = request.headers["last-event-id"] ?? url.searchParams.get("after");
    const after = raw == null ? undefined : Number(raw);
    if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) {
      json(response, 400, { error: "invalid_cursor" });
      return true;
    }
    if (after !== undefined && after > deps.mirror.mirrorHead()) {
      json(response, 409, { error: "cursor_ahead" });
      return true;
    }
    const abort = new AbortController();
    response.on("close", () => abort.abort());
    await pipeWebResponseToNode(new Response(deps.mirror.stream(abort.signal, after), {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
    }), response, { abort: () => abort.abort() });
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/mesh/peer-mirror") {
    if (!isLocal(request)) {
      json(response, 403, { error: "local_only" });
      return true;
    }
    if (!deps.mirror) {
      json(response, 503, { error: "peer_mirror_unavailable" });
      return true;
    }
    const coll = url.searchParams.get("coll");
    const collection = coll ? resolveSpineCollection(coll) : null;
    if (coll && !collection) {
      json(response, 400, { error: "invalid_collection" });
      return true;
    }
    const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
    json(response, 200, {
      rows: deps.mirror.list({
        originNodeId: url.searchParams.get("origin") ?? undefined,
        coll: collection ?? undefined,
        id: url.searchParams.get("id") ?? undefined,
        conversationId: url.searchParams.get("conversationId") ?? undefined,
        workId: url.searchParams.get("workId") ?? undefined,
        includeDeleted: url.searchParams.get("includeDeleted") === "1",
        limit: Number.isFinite(limit) ? limit : undefined,
      }),
    });
    return true;
  }

  return false;
}

/* ── Reading side ── */

export type MeshPeerLinkPeer = { keyId: string; nodeId: string; label: string; brokerUrl?: string };

export type MeshPeerLinkState =
  | "connecting"
  | "syncing"
  | "live"
  | "backoff"
  | "unsupported"
  | "refused";

export type MeshPeerLinkStatus = {
  nodeId: string;
  label: string;
  keyId: string;
  state: MeshPeerLinkState;
  store: PeerStoreRef | null;
  seq: number | null;
  synced: boolean;
  connectedAt: number | null;
  lastFrameAt: number | null;
  lastAppliedAt: number | null;
  lastError: string | null;
  nextAttemptAt: number | null;
  connects: number;
  resyncs: number;
  applied: number;
  replayed: number;
};

export type MeshPeerLinksConfig = {
  initialBackoffMs: number;
  maxBackoffMs: number;
  /** Wait after 401/403: the peer does not trust this node (yet). */
  refusedRetryMs: number;
  /** Wait after 404: the peer runs a build without the change stream. */
  unsupportedRetryMs: number;
  /** No byte for this long (the peer sends a keepalive every 15 s): reconnect. */
  idleTimeoutMs: number;
  /** How often the trusted peer list is read again. */
  reconcileMs: number;
};

export const DEFAULT_MESH_PEER_LINKS_CONFIG: MeshPeerLinksConfig = {
  initialBackoffMs: 1_000,
  maxBackoffMs: 30_000,
  refusedRetryMs: 60_000,
  unsupportedRetryMs: 5 * 60_000,
  idleTimeoutMs: 45_000,
  reconcileMs: 30_000,
};

export type MeshPeerLinksDeps = {
  listPeers: () => MeshPeerLinkPeer[];
  peerFetch: MeshPeerFetch;
  mirror: SpinePeerMirror;
  config?: Partial<MeshPeerLinksConfig>;
  now?: () => number;
  random?: () => number;
  log?: (message: string) => void;
  /** Called after entries from a peer are written to the mirror. */
  onApplied?: (event: { peerNodeId: string; entries: SpineChangeEntry[]; snapshot: boolean }) => void;
};

export type MeshPeerLinks = {
  status: () => MeshPeerLinkStatus[];
  reconcile: () => void;
  stop: () => void;
};

type Outcome = "retry" | "resync" | "refused" | "unsupported";

type Link = {
  enrollmentToken: number;
  peer: MeshPeerLinkPeer;
  status: MeshPeerLinkStatus;
  controller: AbortController;
  retry: ReturnType<typeof setTimeout> | null;
  attempt: number;
  forceResync: boolean;
};

type SseFrame = { event: string; data: string };

function parseSseFrame(frame: string): SseFrame | undefined {
  let event = "message";
  const dataLines: string[] = [];
  for (const rawLine of frame.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("event:")) event = line.slice("event:".length).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).replace(/^\s/, ""));
  }
  if (dataLines.length === 0) return undefined;
  return { event, data: dataLines.join("\n") };
}

function parseStoreHeader(raw: string | null): PeerStoreRef | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const index = trimmed.lastIndexOf(":");
  if (index <= 0 || !/^\d+$/.test(trimmed.slice(index + 1))) return null;
  return { storeId: trimmed.slice(0, index), storeEpoch: Number.parseInt(trimmed.slice(index + 1), 10) };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createMeshPeerLinks(deps: MeshPeerLinksDeps): MeshPeerLinks {
  const config = { ...DEFAULT_MESH_PEER_LINKS_CONFIG, ...deps.config };
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const log = deps.log ?? (() => undefined);
  const links = new Map<string, Link>();
  let stopped = false;

  const current = (link: Link) => !stopped && links.get(link.peer.nodeId) === link;

  function backoffMs(attempt: number): number {
    const base = Math.min(config.maxBackoffMs, config.initialBackoffMs * 2 ** Math.max(0, attempt - 1));
    return Math.round(base * (0.8 + 0.4 * random()));
  }

  function schedule(link: Link, outcome: Outcome, progressed: boolean): void {
    if (!current(link)) return;
    let delay: number;
    if (outcome === "unsupported") {
      link.status.state = "unsupported";
      delay = config.unsupportedRetryMs;
    } else if (outcome === "refused") {
      link.status.state = "refused";
      delay = config.refusedRetryMs;
    } else if (outcome === "resync") {
      // First resync goes at once; a peer that keeps refusing cursors backs off.
      link.attempt += 1;
      link.status.state = "backoff";
      delay = link.attempt <= 1 ? 0 : backoffMs(link.attempt);
    } else {
      link.attempt = progressed ? 1 : link.attempt + 1;
      link.status.state = "backoff";
      delay = backoffMs(link.attempt);
    }
    link.status.nextAttemptAt = now() + delay;
    link.retry = setTimeout(() => {
      link.retry = null;
      void connect(link);
    }, delay);
    link.retry.unref?.();
  }

  async function connect(link: Link): Promise<void> {
    const brokerUrl = link.peer.brokerUrl;
    if (!current(link) || !brokerUrl) return;
    const { peer, status } = link;
    const controller = new AbortController();
    link.controller = controller;
    status.nextAttemptAt = null;
    const { enrollmentToken } = link;
    if (enrollmentToken !== deps.mirror.enrollmentToken(peer.nodeId)) return;
    const cursor = deps.mirror.readCursor(peer.nodeId);
    const resume = cursor?.synced
      && cursor.replicatedSetHash === PEER_REPLICATED_SET_HASH
      && !link.forceResync
      ? cursor
      : null;
    const setParam = `set=${encodeURIComponent(PEER_REPLICATED_SET_HASH)}`;
    const path = resume
      ? `${MESH_PEER_CHANGES_PATH}?after=${encodeURIComponent(`${resume.storeId}:${resume.storeEpoch}:${resume.seq}`)}&${setParam}`
      : `${MESH_PEER_CHANGES_PATH}?${setParam}`;
    status.state = resume ? "connecting" : "syncing";
    status.connects += 1;

    let outcome: Outcome = "retry";
    let progressed = false;
    let idleTimedOut = false;
    let idle: ReturnType<typeof setTimeout> | null = null;
    const armIdle = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        idleTimedOut = true;
        controller.abort();
      }, config.idleTimeoutMs);
      idle.unref?.();
    };

    try {
      armIdle();
      const response = await deps.peerFetch(brokerUrl, path, {
        headers: { accept: "text/event-stream" },
        signal: controller.signal,
      });
      if (!current(link) || controller.signal.aborted) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => null) as { error?: unknown } | null;
        const code = typeof body?.error === "string" ? body.error : "";
        status.lastError = `HTTP ${response.status}${code ? ` ${code}` : ""}`;
        if ((response.status === 409 || response.status === 410) && RESYNC_CODES.has(code)) outcome = "resync";
        else if (response.status === 404) outcome = "unsupported";
        else if (response.status === 401 || response.status === 403) outcome = "refused";
        return;
      }
      const store = parseStoreHeader(response.headers.get("scout-store"));
      if (!store) {
        status.lastError = "peer sent no Scout-Store header";
        return;
      }
      if (!current(link) || controller.signal.aborted) {
        await response.body.cancel().catch(() => undefined);
        return;
      }
      if (response.headers.get("scout-replicated-set") !== PEER_REPLICATED_SET_HASH
        || (resume && (resume.storeId !== store.storeId || resume.storeEpoch !== store.storeEpoch))) {
        outcome = resume ? "resync" : "unsupported";
        await response.body.cancel().catch(() => undefined);
        return;
      }
      let gen: number | null = null;
      const syncGen = resume
        ? resume.syncGen
        : (gen = deps.mirror.beginSnapshot(peer.nodeId, store, { enrollmentToken, previous: cursor }));
      if (syncGen === null) {
        await response.body.cancel().catch(() => undefined);
        return;
      }
      if (!resume) {
        link.forceResync = false;
        if (cursor) status.resyncs += 1;
      }
      status.store = store;
      status.connectedAt = now();
      if (resume) status.state = "live";

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let snapshotEntries: SpineChangeEntry[] = [];
      let liveEntries: SpineChangeEntry[] = [];
      let cursorSeq: number | undefined;
      let incompatible = false;

      const flushSnapshot = (): boolean => {
        if (snapshotEntries.length === 0 || !current(link) || controller.signal.aborted) return true;
        const entries = snapshotEntries;
        snapshotEntries = [];
        const result = deps.mirror.applyEntries(peer.nodeId, store, entries, { snapshot: true, syncGen, enrollmentToken });
        status.applied += result.applied;
        if (result.incompatible) {
          incompatible = true;
          outcome = "unsupported";
          status.lastError = "peer sent unsupported collection";
          return false;
        }
        if (result.applied > 0) {
          status.lastAppliedAt = now();
          deps.onApplied?.({ peerNodeId: peer.nodeId, entries, snapshot: true });
        }
        return true;
      };
      const flushLive = (): boolean => {
        if ((liveEntries.length === 0 && cursorSeq === undefined) || !current(link) || controller.signal.aborted) return true;
        const entries = liveEntries;
        liveEntries = [];
        const seq = cursorSeq;
        cursorSeq = undefined;
        const result = deps.mirror.applyEntries(peer.nodeId, store, entries, { cursorSeq: seq, syncGen, enrollmentToken });
        status.applied += result.applied;
        status.replayed += result.replayed;
        if (result.incompatible) {
          incompatible = true;
          outcome = "unsupported";
          status.lastError = "peer sent unsupported collection";
          return false;
        }
        if (result.applied > 0) {
          status.lastAppliedAt = now();
          deps.onApplied?.({ peerNodeId: peer.nodeId, entries, snapshot: false });
        }
        return true;
      };

      reading: while (true) {
        const { value, done } = await reader.read();
        if (done || !current(link) || controller.signal.aborted) break;
        armIdle();
        status.lastFrameAt = now();
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf("\n\n");
        while (index !== -1) {
          const frame = parseSseFrame(buffer.slice(0, index));
          buffer = buffer.slice(index + 2);
          index = buffer.indexOf("\n\n");
          if (!frame) continue;
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(frame.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (frame.event === "resync_required") {
            outcome = "resync";
            break reading;
          }
          if (frame.event === "snapshot") {
            snapshotEntries.push(data as unknown as SpineChangeEntry);
          } else if (frame.event === "snapshot-end") {
            if (!flushSnapshot() || incompatible) break reading;
            if (gen !== null && current(link) && !controller.signal.aborted && typeof data.seq === "number") {
              const { swept } = deps.mirror.finishSnapshot(peer.nodeId, store, data.seq, { syncGen: gen, enrollmentToken });
              gen = null;
              status.state = "live";
              progressed = true;
              link.attempt = 0;
              log(`mesh peer link: ${peer.label} snapshot done at seq ${data.seq}${swept ? `, swept ${swept}` : ""}`);
            }
          } else if (frame.event === "change") {
            const entry = data as unknown as SpineChangeEntry;
            liveEntries.push(entry);
            cursorSeq = Math.max(cursorSeq ?? 0, entry.seq);
          } else if (frame.event === "cursor") {
            if (typeof data.seq === "number") cursorSeq = Math.max(cursorSeq ?? 0, data.seq);
          } else if (frame.event === "error") {
            const code = typeof data.error === "string" ? data.error : "stream_error";
            status.lastError = `stream ${code}`;
            if (RESYNC_CODES.has(code)) outcome = "resync";
            break reading;
          }
        }
        if (!flushSnapshot() || incompatible) break reading;
        if (status.state === "live") {
          if (!flushLive() || incompatible) break reading;
          progressed = true;
          link.attempt = 0;
        }
      }
      await reader.cancel().catch(() => undefined);
    } catch (error) {
      if (!current(link)) return;
      status.lastError = idleTimedOut ? `no data for ${config.idleTimeoutMs} ms` : errorText(error);
    } finally {
      if (idle) clearTimeout(idle);
      if (current(link) && outcome === "resync") link.forceResync = true;
      if (current(link)) schedule(link, outcome, progressed);
    }
  }

  function drop(nodeId: string): void {
    const link = links.get(nodeId);
    if (!link) return;
    links.delete(nodeId);
    link.controller.abort();
    if (link.retry) clearTimeout(link.retry);
  }

  function reconcile(): void {
    if (stopped) return;
    // One link per node. A node can have several active keys while an old
    // key waits to be revoked; the first record listed for a node wins, so
    // listPeers orders records by preference.
    const trustedNodeIds = new Set<string>();
    const wanted = new Map<string, MeshPeerLinkPeer>();
    for (const peer of deps.listPeers()) {
      trustedNodeIds.add(peer.nodeId);
      if (peer.brokerUrl && !wanted.has(peer.nodeId)) wanted.set(peer.nodeId, peer);
    }
    for (const [nodeId, link] of [...links]) {
      const peer = wanted.get(nodeId);
      // A fetch may still be waiting for its first response, without a cursor.
      if (!trustedNodeIds.has(nodeId)) deps.mirror.forgetPeer(nodeId);
      if (!peer || peer.brokerUrl !== link.peer.brokerUrl || peer.keyId !== link.peer.keyId) drop(nodeId);
    }
    // Purge mirrored rows and cursors for any peer whose trust was revoked or expired.
    for (const entry of deps.mirror.summary()) {
      if (entry.cursor && !trustedNodeIds.has(entry.originNodeId)) {
        drop(entry.originNodeId);
        deps.mirror.forgetPeer(entry.originNodeId);
        log(`mesh peer link: purged mirror for untrusted peer ${entry.originNodeId}`);
      }
    }
    for (const peer of wanted.values()) {
      if (links.has(peer.nodeId)) continue;
      const link: Link = {
        enrollmentToken: deps.mirror.enrollmentToken(peer.nodeId),
        peer,
        status: {
          nodeId: peer.nodeId,
          label: peer.label,
          keyId: peer.keyId,
          state: "connecting",
          store: null,
          seq: null,
          synced: false,
          connectedAt: null,
          lastFrameAt: null,
          lastAppliedAt: null,
          lastError: null,
          nextAttemptAt: null,
          connects: 0,
          resyncs: 0,
          applied: 0,
          replayed: 0,
        },
        controller: new AbortController(),
        retry: null,
        attempt: 0,
        forceResync: false,
      };
      links.set(peer.nodeId, link);
      log(`mesh peer link: opening ${peer.label} (${peer.nodeId})`);
      void connect(link);
    }
  }

  const reconcileTimer = setInterval(reconcile, config.reconcileMs);
  reconcileTimer.unref?.();
  reconcile();

  return {
    status: () => [...links.values()].map((link) => {
      const cursor = deps.mirror.readCursor(link.peer.nodeId);
      return {
        ...link.status,
        seq: cursor?.seq ?? null,
        synced: cursor?.synced ?? false,
        store: cursor ? { storeId: cursor.storeId, storeEpoch: cursor.storeEpoch } : link.status.store,
      };
    }),
    reconcile,
    stop() {
      stopped = true;
      clearInterval(reconcileTimer);
      for (const nodeId of [...links.keys()]) drop(nodeId);
    },
  };
}

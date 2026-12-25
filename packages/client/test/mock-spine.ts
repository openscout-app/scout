import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface MockRecord {
  id: string;
  conversationId?: string;
  body?: string;
  rev: number;
  seq: number;
  [key: string]: unknown;
}

interface LogEntry {
  seq: number;
  ts: number;
  coll: string;
  id: string;
  rev: number;
  op: "upsert" | "delete";
  idem?: string;
  refOnly: boolean;
}

interface SseSubscriber {
  enqueue: (chunk: string) => void;
  close: () => void;
  error: (err: Error) => void;
  storeEpoch: string;
}

export interface MockSpineServer {
  baseUrl: string;
  socketPath: string;
  storeEpoch: string;
  readonly seq: number;
  readonly minSeq: number;
  readonly activeSubscribers: number;
  readonly lastEventIds: string[];
  readonly getCalls: Array<{ collection: string; id: string }>;
  readonly commandAttempts: Map<string, number>;
  inlineCapBytes: number;
  slowDelayMs: number;
  dropNextCommandAfterCommit: number;
  failNextCommandWith503: number;
  dropNextStreamAfterEvents: number | null;
  commit(input: {
    collection: string;
    id: string;
    op?: "upsert" | "delete";
    record?: Omit<MockRecord, "rev" | "seq">;
    idem?: string;
    forceRefOnly?: boolean;
  }): { seq: number; record: MockRecord | undefined; deduplicated: boolean };
  advanceMinSeq(nextMinSeq: number): void;
  switchStoreEpoch(nextEpoch: string, seed?: Array<{ collection: string; record: Omit<MockRecord, "rev" | "seq"> }>): void;
  disconnectAllStreams(mode?: "close" | "error"): void;
  snapshot(collection: string): MockRecord[];
  close(): Promise<void>;
}

const INDEXED_FILTERS: Record<string, Set<string>> = {
  messages: new Set(["conversationId"]),
  conversations: new Set(["kind"]),
  flights: new Set(["invocationId", "state"]),
};

export function createMockSpineServer(opts?: {
  storeEpoch?: string;
  inlineCapBytes?: number;
}): MockSpineServer {
  let storeEpoch = opts?.storeEpoch ?? "store-epoch-1";
  let seq = 0;
  let minSeq = 0;
  let inlineCapBytes = opts?.inlineCapBytes ?? 1024;
  let slowDelayMs = 0;
  let dropNextCommandAfterCommit = 0;
  let failNextCommandWith503 = 0;
  let dropNextStreamAfterEvents: number | null = null;

  const collections = new Map<string, Map<string, MockRecord>>();
  const log: LogEntry[] = [];
  const idemMap = new Map<string, { seq: number; record: MockRecord | undefined }>();
  const subscribers = new Set<SseSubscriber>();
  const lastEventIds: string[] = [];
  const getCalls: Array<{ collection: string; id: string }> = [];
  const commandAttempts = new Map<string, number>();

  const getCol = (name: string): Map<string, MockRecord> => {
    let col = collections.get(name);
    if (!col) { col = new Map(); collections.set(name, col); }
    return col;
  };

  const spineHeaders = (extra?: Record<string, string>): Record<string, string> => ({
    "Scout-Seq": String(seq),
    "Scout-Store": storeEpoch,
    ...extra,
  });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: spineHeaders({ "content-type": "application/json" }),
    });

  const formatChangePayload = (entry: LogEntry): Record<string, unknown> => {
    const rec = entry.op === "delete" || entry.refOnly ? undefined : getCol(entry.coll).get(entry.id);
    return {
      seq: entry.seq,
      ts: entry.ts,
      coll: entry.coll,
      id: entry.id,
      rev: entry.rev,
      op: entry.op,
      idem: entry.idem,
      storeEpoch,
      refOnly: entry.refOnly,
      ...(rec !== undefined ? { record: rec } : {}),
    };
  };

  const commit: MockSpineServer["commit"] = ({ collection, id, op = "upsert", record, idem, forceRefOnly }) => {
    if (idem && idemMap.has(idem)) {
      const existing = idemMap.get(idem)!;
      return { seq: existing.seq, record: existing.record, deduplicated: true };
    }
    seq += 1;
    const col = getCol(collection);
    const prev = col.get(id);
    const rev = (prev?.rev ?? 0) + 1;
    let stored: MockRecord | undefined;
    let refOnly = Boolean(forceRefOnly);
    if (op === "delete") {
      col.delete(id);
      refOnly = false;
    } else {
      stored = { ...(record ?? { id }), id, rev, seq };
      col.set(id, stored);
      if (JSON.stringify(stored).length > inlineCapBytes) refOnly = true;
    }

    const entry: LogEntry = { seq, ts: Date.now(), coll: collection, id, rev, op, idem, refOnly };
    log.push(entry);
    if (idem) idemMap.set(idem, { seq, record: stored });

    const frame = `id: ${storeEpoch}:${entry.seq}\ndata: ${JSON.stringify(formatChangePayload(entry))}\n\n`;
    for (const sub of [...subscribers]) {
      if (sub.storeEpoch === storeEpoch) sub.enqueue(frame);
    }
    return { seq, record: stored, deduplicated: false };
  };

  const parseCursor = (url: URL, req: Request): { after: number; clientStore?: string } => {
    const lastId = req.headers.get("last-event-id")?.trim();
    if (lastId) lastEventIds.push(lastId);
    const headerStore = req.headers.get("scout-store")?.trim() || undefined;
    if (lastId) {
      const sep = lastId.lastIndexOf(":");
      if (sep > 0 && /^\d+$/.test(lastId.slice(sep + 1))) {
        return { after: Number(lastId.slice(sep + 1)), clientStore: lastId.slice(0, sep) };
      }
      if (/^\d+$/.test(lastId)) {
        return { after: Number(lastId), clientStore: headerStore };
      }
    }
    const rawAfter = url.searchParams.get("after");
    return { after: rawAfter !== null ? Number(rawAfter) : 0, clientStore: headerStore };
  };

  const handleRequest = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname.replace("/v1/spine/", "/v1/");

    if (slowDelayMs > 0 && url.searchParams.get("slow") === "1") {
      await new Promise((r) => setTimeout(r, slowDelayMs));
    }

    if (req.method === "GET" && path === "/v1/head") {
      return json({ nodeId: "node-test", storeId: storeEpoch, storeEpoch, seq, minSeq, schema: 1 });
    }

    if (req.method === "GET" && path === "/v1/changes") {
      const { after, clientStore } = parseCursor(url, req);
      if (clientStore && clientStore !== storeEpoch) {
        return json({ code: "store_epoch_mismatch", expectedStore: clientStore, actualStore: storeEpoch, headSeq: seq }, 409);
      }
      if (after > seq) {
        return json({ code: "store_epoch_mismatch", after, headSeq: seq, actualStore: storeEpoch }, 409);
      }
      if (after < minSeq) {
        return json({ code: "cursor_expired", after, minSeq, storeEpoch }, 410);
      }
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const matching = log.filter((e) => e.seq > after);
      const slice = matching.slice(0, limit);
      return json({
        changes: slice.map(formatChangePayload),
        nextAfter: slice.length > 0 ? slice[slice.length - 1]!.seq : after,
        hasMore: matching.length > limit,
      });
    }

    if (req.method === "GET" && path === "/v1/changes/stream") {
      const { after, clientStore } = parseCursor(url, req);
      if (clientStore && clientStore !== storeEpoch) {
        return json({ code: "store_epoch_mismatch", expectedStore: clientStore, actualStore: storeEpoch, headSeq: seq }, 409);
      }
      if (after > seq) {
        return json({ code: "store_epoch_mismatch", after, headSeq: seq, actualStore: storeEpoch }, 409);
      }
      if (after < minSeq) {
        return json({ code: "cursor_expired", after, minSeq, storeEpoch }, 410);
      }

      const dropQuota = dropNextStreamAfterEvents;
      dropNextStreamAfterEvents = null;
      const subscribedEpoch = storeEpoch;
      let sent = 0;
      let sub: SseSubscriber | undefined;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          let closed = false;
          const safeClose = () => {
            if (closed) return;
            closed = true;
            if (sub) subscribers.delete(sub);
            try { controller.close(); } catch {}
          };
          const safeError = (err: Error) => {
            if (closed) return;
            closed = true;
            if (sub) subscribers.delete(sub);
            try { controller.error(err); } catch {}
          };
          const enqueue = (chunk: string) => {
            if (closed) return;
            controller.enqueue(encoder.encode(chunk));
            sent += 1;
            if (dropQuota !== null && sent >= dropQuota) {
              safeClose();
            }
          };

          sub = { enqueue, close: safeClose, error: safeError, storeEpoch: subscribedEpoch };
          subscribers.add(sub);
          req.signal.addEventListener("abort", safeClose, { once: true });

          controller.enqueue(encoder.encode(": connected\n\n"));
          for (const entry of log) {
            if (closed) break;
            if (entry.seq > after) {
              enqueue(`id: ${subscribedEpoch}:${entry.seq}\ndata: ${JSON.stringify(formatChangePayload(entry))}\n\n`);
            }
          }
        },
        cancel() {
          if (sub) subscribers.delete(sub);
        },
      });

      return new Response(stream, {
        status: 200,
        headers: spineHeaders({
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        }),
      });
    }

    if (req.method === "POST" && path === "/v1/commands") {
      const body = (await req.json()) as { operation?: string; payload?: Record<string, unknown>; idem?: string };
      const idem = body.idem ?? req.headers.get("idempotency-key") ?? "";
      commandAttempts.set(idem, (commandAttempts.get(idem) ?? 0) + 1);

      if (failNextCommandWith503 > 0) {
        failNextCommandWith503 -= 1;
        return json({ message: "transient overload" }, 503);
      }

      const payload = body.payload ?? {};
      const collection = String(payload.collection ?? "messages");
      const id = String(payload.id ?? `rec-${seq + 1}`);
      const op = body.operation === "delete" ? "delete" : "upsert";
      const result = commit({
        collection,
        id,
        op,
        record: op === "delete" ? undefined : (payload.record as Omit<MockRecord, "rev" | "seq"> ?? { id, body: String(payload.body ?? "") }),
        idem,
        forceRefOnly: Boolean(payload.forceRefOnly),
      });

      if (dropNextCommandAfterCommit > 0) {
        dropNextCommandAfterCommit -= 1;
        // Simulate a dropped TCP/UDS response after durable server commit.
        return new Response(
          new ReadableStream({
            start(controller) { controller.error(new Error("simulated connection reset after commit")); },
          }),
          { status: 200, headers: spineHeaders({ "content-type": "application/json" }) },
        );
      }

      return json({ seq: result.seq, record: result.record, deduplicated: result.deduplicated }, 200);
    }

    const parts = path.split("/").filter(Boolean);
    if (req.method === "GET" && parts[0] === "v1" && parts.length === 2) {
      const collection = decodeURIComponent(parts[1]!);
      const allowed = INDEXED_FILTERS[collection] ?? new Set<string>();
      const filters: Array<[string, string]> = [];
      for (const [key, val] of url.searchParams.entries()) {
        if (key === "before" || key === "limit" || key === "slow") continue;
        if (!allowed.has(key)) {
          return json({ code: "unindexed_filter", filter: key, message: `Unindexed filter '${key}' on ${collection}` }, 400);
        }
        filters.push([key, val]);
      }

      let rows = Array.from(getCol(collection).values()).sort((a, b) => b.seq - a.seq);
      for (const [k, v] of filters) rows = rows.filter((r) => String(r[k] ?? "") === v);
      const beforeParam = url.searchParams.get("before");
      if (beforeParam !== null) {
        const beforeSeq = Number(beforeParam);
        rows = rows.filter((r) => r.seq < beforeSeq);
      }
      const limit = Math.min(500, Number(url.searchParams.get("limit") ?? "50"));
      const page = rows.slice(0, limit);
      const hasMore = rows.length > limit;
      const nextBefore = hasMore && page.length > 0 ? String(page[page.length - 1]!.seq) : undefined;
      return json({ items: page, nextBefore, hasMore });
    }

    if (req.method === "GET" && parts[0] === "v1" && parts.length === 3) {
      const collection = decodeURIComponent(parts[1]!);
      const id = decodeURIComponent(parts[2]!);
      getCalls.push({ collection, id });
      const record = getCol(collection).get(id);
      if (!record) return json({ message: `Record ${collection}/${id} not found` }, 404);
      return json({ record });
    }

    return json({ message: `Not found: ${req.method} ${path}` }, 404);
  };

  const dir = mkdtempSync(join(tmpdir(), "sc-"));
  const socketPath = join(dir, "s.sock");

  const httpServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handleRequest, idleTimeout: 60 });
  const udsServer = Bun.serve({ unix: socketPath, fetch: handleRequest, idleTimeout: 60 } as unknown as Bun.Serve.Options<undefined>);

  return {
    baseUrl: `http://127.0.0.1:${httpServer.port}`,
    socketPath,
    get storeEpoch() { return storeEpoch; },
    set storeEpoch(v: string) { storeEpoch = v; },
    get seq() { return seq; },
    get minSeq() { return minSeq; },
    get activeSubscribers() { return subscribers.size; },
    lastEventIds,
    getCalls,
    commandAttempts,
    get inlineCapBytes() { return inlineCapBytes; },
    set inlineCapBytes(v: number) { inlineCapBytes = v; },
    get slowDelayMs() { return slowDelayMs; },
    set slowDelayMs(v: number) { slowDelayMs = v; },
    get dropNextCommandAfterCommit() { return dropNextCommandAfterCommit; },
    set dropNextCommandAfterCommit(v: number) { dropNextCommandAfterCommit = v; },
    get failNextCommandWith503() { return failNextCommandWith503; },
    set failNextCommandWith503(v: number) { failNextCommandWith503 = v; },
    get dropNextStreamAfterEvents() { return dropNextStreamAfterEvents; },
    set dropNextStreamAfterEvents(v: number | null) { dropNextStreamAfterEvents = v; },
    commit,
    advanceMinSeq(nextMinSeq: number) {
      minSeq = nextMinSeq;
      for (const sub of [...subscribers]) sub.close();
    },
    switchStoreEpoch(nextEpoch: string, seed = []) {
      storeEpoch = nextEpoch;
      seq = 0;
      minSeq = 0;
      collections.clear();
      log.length = 0;
      idemMap.clear();
      for (const item of seed) commit({ collection: item.collection, id: item.record.id as string, record: item.record });
      for (const sub of [...subscribers]) sub.close();
    },
    disconnectAllStreams(mode: "close" | "error" = "close") {
      for (const sub of [...subscribers]) {
        if (mode === "error") sub.error(new Error("simulated socket drop"));
        else sub.close();
      }
    },
    snapshot(collection: string) {
      return Array.from(getCol(collection).values()).sort((a, b) => a.id.localeCompare(b.id));
    },
    async close() {
      for (const sub of [...subscribers]) sub.close();
      httpServer.stop(true);
      udsServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

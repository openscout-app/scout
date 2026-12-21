import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import type { SpineReaderPool } from "./reader.js";
import { openSpineChangeStream, parseStreamCursor } from "./stream.js";
import {
  resolveSpineCollection,
  SPINE_V1_COLLECTIONS,
  SpineError,
  type SpineCommand,
  type SpineHead,
} from "./types.js";
import type { SpineHeadListener, SpineWriter } from "./writer.js";

export const SPINE_MAX_COMMAND_BYTES = 16 * 1024 * 1024;
const DEFAULT_NODE_DRAIN_TIMEOUT_MS = 5_000;

export type SpineHttpDeps = {
  writer: SpineWriter;
  reader: SpineReaderPool;
  subscribeHead?: (listener: SpineHeadListener) => () => void;
  heartbeatMs?: number;
  maxPendingFrames?: number;
  maxCommandBytes?: number;
  /** Optional broker compatibility handler. Return undefined for native Spine commands. */
  brokerCommand?: (payload: unknown) => Promise<unknown> | undefined;
  drainTimeoutMs?: number;
  onStreamShed?: (reason: string) => void;
};

export function spineResponseHeaders(head: SpineHead): Record<string, string> {
  return {
    "Scout-Seq": String(head.seq),
    "Scout-Store": `${head.storeId}:${head.storeEpoch}`,
  };
}

function jsonResponse(status: number, body: unknown, head: SpineHead): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...spineResponseHeaders(head),
    },
  });
}

function parseOptionalInt(raw: string | null, name: string): number | undefined {
  if (raw === null || raw === "") return undefined;
  if (!/^-?\d+$/.test(raw)) {
    throw new SpineError(400, "invalid_cursor", `${name} must be an integer.`);
  }
  return Number.parseInt(raw, 10);
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new SpineError(400, "invalid_path", "Malformed URL encoding in path.");
  }
}

function parseStoreHeader(raw: string | null): { storeId?: string; storeEpoch?: number } {
  if (!raw || !raw.trim()) return {};
  const trimmed = raw.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx > 0 && /^\d+$/.test(trimmed.slice(idx + 1))) {
    return {
      storeId: trimmed.slice(0, idx),
      storeEpoch: Number.parseInt(trimmed.slice(idx + 1), 10),
    };
  }
  return { storeId: trimmed };
}

async function readBoundedFetchBody(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared && /^\d+$/.test(declared.trim())) {
    if (Number.parseInt(declared.trim(), 10) > maxBytes) {
      throw new SpineError(413, "payload_too_large", `Command body exceeds ${maxBytes}-byte limit.`);
    }
  }
  if (!request.body) {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new SpineError(413, "payload_too_large", `Command body exceeds ${maxBytes}-byte limit.`);
    }
    return text;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new SpineError(413, "payload_too_large", `Command body exceeds ${maxBytes}-byte limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total).toString("utf8");
}

/**
 * Six-shape HTTP router for the Spine Hard Kernel:
 * 1. GET /v1/head
 * 2. GET /v1/<collection>?<indexed-filter>&before=&limit=
 * 3. GET /v1/<collection>/<id>
 * 4. GET /v1/changes?after=&limit=
 * 5. GET /v1/changes/stream?after=   (honors Last-Event-ID)
 * 6. POST /v1/commands               (requires idem)
 */
export function createSpineHttpHandler(deps: SpineHttpDeps): (request: Request) => Promise<Response> {
  const subscribeHead = deps.subscribeHead ?? ((listener) => deps.writer.subscribeHead(listener));
  const maxCommandBytes = deps.maxCommandBytes ?? SPINE_MAX_COMMAND_BYTES;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, "http://localhost");
    const method = request.method.toUpperCase();
    const { path, allowV2 } = spineMount(url.pathname);
    const pathname = path.replace(/\/+$/, "") || "/";

    try {
      // 1. GET /v1/head
      if (method === "GET" && pathname === "/v1/head") {
        const head = deps.reader.head();
        return jsonResponse(200, head, head);
      }

      // 4. GET /v1/changes
      if (method === "GET" && pathname === "/v1/changes") {
        const afterParam = url.searchParams.get("after");
        const after = afterParam === null ? 0 : parseOptionalInt(afterParam, "after")!;
        const limit = parseOptionalInt(url.searchParams.get("limit"), "limit");
        const maxBytes = parseOptionalInt(url.searchParams.get("maxBytes"), "maxBytes");
        const headerStore = parseStoreHeader(request.headers.get("scout-store"));
        const storeEpoch = parseOptionalInt(url.searchParams.get("storeEpoch"), "storeEpoch") ?? headerStore.storeEpoch;
        const storeId = url.searchParams.get("storeId") ?? headerStore.storeId;

        const result = deps.reader.changes({ after, limit, maxBytes, storeEpoch, storeId });
        return jsonResponse(200, {
          changes: allowV2 ? result.changes : result.changes.filter(entry => SPINE_V1_COLLECTIONS.some(c => c === entry.coll)),
          lastSeq: result.lastSeq,
          hasMore: result.hasMore,
          head: result.head,
        }, result.head);
      }

      // 5. GET /v1/changes/stream
      if (method === "GET" && pathname === "/v1/changes/stream") {
        const lastEventId = request.headers.get("last-event-id");
        const afterParam = url.searchParams.get("after");
        const headerStore = parseStoreHeader(request.headers.get("scout-store"));

        let after = 0;
        let storeEpoch = parseOptionalInt(url.searchParams.get("storeEpoch"), "storeEpoch") ?? headerStore.storeEpoch;
        let storeId = url.searchParams.get("storeId") ?? headerStore.storeId;

        if (lastEventId && lastEventId.trim()) {
          const parsed = parseStreamCursor(lastEventId);
          after = parsed.after;
          if (parsed.storeEpoch !== undefined) storeEpoch = parsed.storeEpoch;
          if (parsed.storeId !== undefined) storeId = parsed.storeId;
        } else if (afterParam !== null && afterParam.trim()) {
          const parsed = parseStreamCursor(afterParam);
          after = parsed.after;
          if (parsed.storeEpoch !== undefined) storeEpoch = parsed.storeEpoch;
          if (parsed.storeId !== undefined) storeId = parsed.storeId;
        }

        const batchLimit = parseOptionalInt(url.searchParams.get("limit"), "limit");
        const handle = openSpineChangeStream({
          reader: deps.reader,
          subscribeHead,
          after,
          storeEpoch,
          storeId,
          batchLimit,
          filter: allowV2 ? undefined : entry => SPINE_V1_COLLECTIONS.some(c => c === entry.coll) ? entry : null,
          heartbeatMs: deps.heartbeatMs,
          maxPendingFrames: deps.maxPendingFrames,
          signal: request.signal,
          onShed: deps.onStreamShed,
        });

        return new Response(handle.stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            ...spineResponseHeaders(handle.head),
          },
        });
      }

      // 6. POST /v1/commands
      if (method === "POST" && pathname === "/v1/commands") {
        const rawText = await readBoundedFetchBody(request, maxCommandBytes);
        let payload: unknown;
        try {
          payload = JSON.parse(rawText);
        } catch {
          throw new SpineError(400, "invalid_command", "Request body must be valid JSON.");
        }
        const brokerResult = deps.brokerCommand?.(payload);
        if (brokerResult) return jsonResponse(200, await brokerResult, deps.reader.head());
        const result = deps.writer.commit(normalizeIncomingCommand(payload));
        const head = deps.reader.head();
        return jsonResponse(result.replayed ? 200 : 201, result, head);
      }

      // 2 & 3. GET /v1/<collection> and GET /v1/<collection>/<id>
      // Bare GET /v1/node is reserved for the public signed node card; Spine node
      // lists live at GET /v1/nodes and point-gets live at GET /v1/node/:id or /v1/nodes/:id.
      if (method === "GET" && pathname.startsWith("/v1/")) {
        const segments = pathname.slice("/v1/".length).split("/").filter(Boolean);
        if (segments.length === 1 || segments.length === 2) {
          const collectionSegment = decodePathSegment(segments[0]!);
          const collection = (segments.length === 1 && collectionSegment === "node")
            ? null
            : resolveSpineCollection(collectionSegment);
          if (collection && (allowV2 || SPINE_V1_COLLECTIONS.some(c => c === collection))) {
            if (segments.length === 2) {
              const id = decodePathSegment(segments[1]!);
              const hydrateBlob = url.searchParams.get("hydrate") === "1"
                || url.searchParams.get("hydrate") === "true";
              const point = deps.reader.get(collection, id, { hydrateBlob });
              if (!point.record) {
                throw new SpineError(404, "not_found", `${collection}/${id} not found.`, { collection, id });
              }
              return jsonResponse(200, {
                collection: point.collection,
                id: point.id,
                record: point.record,
                head: point.head,
              }, point.head);
            }

            const filter: Record<string, unknown> = {};
            let before: string | null = null;
            let limit: number | undefined;
            let maxBytes: number | undefined;

            for (const [key, value] of url.searchParams.entries()) {
              if (key === "before") before = value;
              else if (key === "limit") limit = parseOptionalInt(value, "limit");
              else if (key === "maxBytes") maxBytes = parseOptionalInt(value, "maxBytes");
              else filter[key] = value;
            }

            const page = deps.reader.list(collection, filter, { before, limit, maxBytes });
            return jsonResponse(200, {
              collection: page.collection,
              items: page.items,
              nextCursor: page.nextCursor,
              hasMore: page.hasMore,
              head: page.head,
            }, page.head);
          }
        }
      }

      const head = deps.reader.head();
      return jsonResponse(404, { error: "not_found", message: `Unknown spine route: ${method} ${pathname}` }, head);
    } catch (error) {
      const head = safeReadHead(deps.reader);
      if (error instanceof SpineError) {
        return jsonResponse(error.status, error.toJSON(), head);
      }
      return jsonResponse(500, {
        error: "internal_error",
        message: error instanceof Error ? error.message : String(error),
      }, head);
    }
  };
}

function safeReadHead(reader: SpineReaderPool): SpineHead {
  try {
    return reader.head();
  } catch {
    return { nodeId: "unknown", storeId: "unknown", storeEpoch: 0, seq: 0, minSeq: 0, schemaVersion: 0 };
  }
}

const RESERVED_WRAPPED_ENVELOPE_KEYS = new Set([
  "op",
  "operation",
  "idem",
  "requesterId",
  "requestId",
  "ts",
  "now",
]);

function normalizeIncomingCommand(raw: unknown): SpineCommand {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw as SpineCommand;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.op === "string" || typeof obj.operation !== "string") {
    return raw as SpineCommand;
  }
  const base: Record<string, unknown> = {
    op: obj.operation,
    idem: obj.idem,
    ...(obj.requesterId !== undefined ? { requesterId: obj.requesterId } : {}),
    ...(obj.requestId !== undefined ? { requestId: obj.requestId } : {}),
    ...(obj.ts !== undefined ? { ts: obj.ts } : {}),
    ...(obj.now !== undefined ? { now: obj.now } : {}),
  };
  const payload = obj.payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const p = payload as Record<string, unknown>;
    if ("op" in p || "operation" in p) {
      throw new SpineError(
        400,
        "invalid_command",
        "Wrapped command payload must not include reserved envelope field op or operation.",
      );
    }
    const wrapsRecord = obj.operation.endsWith(".put")
      || obj.operation === "message.post"
      || obj.operation === "invocation.create"
      || obj.operation === "quota.record";
    if (wrapsRecord && !("record" in p)) {
      return { record: p, ...base } as unknown as SpineCommand;
    }
    const projected: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(p)) {
      if (!RESERVED_WRAPPED_ENVELOPE_KEYS.has(key)) {
        projected[key] = value;
      }
    }
    // Always place authoritative outer envelope fields LAST so payload can never override op/idem/requesterId/requestId/ts/now.
    return { ...projected, ...base } as unknown as SpineCommand;
  }
  return base as unknown as SpineCommand;
}

function spineMount(path: string) {
  const allowV2 = path.startsWith("/v1/spine/");
  return { allowV2, path: allowV2 ? "/v1/" + path.slice("/v1/spine/".length) : path };
}

export function isSpineRoutePath(pathname: string, allowV2 = false): boolean {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/v1/head" || clean === "/v1/changes" || clean === "/v1/changes/stream" || clean === "/v1/commands") {
    return true;
  }
  if (!clean.startsWith("/v1/")) return false;
  const segments = clean.slice("/v1/".length).split("/").filter(Boolean);
  if (segments.length < 1 || segments.length > 2) return false;
  try {
    const first = decodeURIComponent(segments[0]!);
    // Reserve bare `/v1/node` for the public signed node card in broker-http-router.ts.
    if (segments.length === 1 && first === "node") return false;
    const collection = resolveSpineCollection(first);
    return collection !== null && (allowV2 || SPINE_V1_COLLECTIONS.some(c => c === collection));
  } catch {
    return true;
  }
}

function readNodeRequestBody(req: RuntimeHttpRequestLike, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      total += buf.byteLength;
      if (total > maxBytes) {
        settled = true;
        reject(new SpineError(413, "payload_too_large", `Command body exceeds ${maxBytes}-byte limit.`));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString("utf8"));
    });
    req.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function waitForNodeDrain(
  res: RuntimeHttpResponseLike,
  timeoutMs: number,
): Promise<"drained" | "closed" | "timeout"> {
  if (res.writableEnded || res.destroyed) return Promise.resolve("closed");
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: "drained" | "closed" | "timeout") => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      res.off?.("drain", onDrain);
      res.off?.("close", onClose);
      res.off?.("error", onClose);
      resolve(result);
    };
    const onDrain = () => finish("drained");
    const onClose = () => finish("closed");
    res.on("drain", onDrain);
    res.on("close", onClose);
    res.on("error", onClose);
    timer = setTimeout(() => finish("timeout"), timeoutMs);
    timer.unref?.();
  });
}

/**
 * Thin Node IncomingMessage/ServerResponse mount adapter for Wave 2 broker HTTP/UDS integration.
 * Enforces bounded writable backpressure via drain waits and slow-consumer shedding.
 */
export async function handleSpineNodeRequest(
  deps: SpineHttpDeps,
  req: RuntimeHttpRequestLike,
  res: RuntimeHttpResponseLike,
): Promise<boolean> {
  const rawUrl = req.url ?? "/";
  const url = new URL(rawUrl, "http://localhost");
  const { path, allowV2 } = spineMount(url.pathname);
  if (!isSpineRoutePath(path, allowV2)) {
    return false;
  }

  const handler = createSpineHttpHandler(deps);
  const maxCommandBytes = deps.maxCommandBytes ?? SPINE_MAX_COMMAND_BYTES;
  const drainTimeoutMs = deps.drainTimeoutMs ?? DEFAULT_NODE_DRAIN_TIMEOUT_MS;
  const method = (req.method ?? "GET").toUpperCase();
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) headers.set(key, value.join(", "));
    else if (typeof value === "string") headers.set(key, value);
  }

  const abortController = new AbortController();
  res.on("close", () => abortController.abort());

  let body: string | undefined;
  if (method !== "GET" && method !== "HEAD") {
    try {
      body = await readNodeRequestBody(req, maxCommandBytes);
    } catch (error) {
      const head = safeReadHead(deps.reader);
      const status = error instanceof SpineError ? error.status : 400;
      const json = error instanceof SpineError
        ? error.toJSON()
        : { error: "invalid_command", message: String(error) };
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...spineResponseHeaders(head) });
      res.end(JSON.stringify(json));
      return true;
    }
  }

  const request = new Request(url.toString(), { method, headers, body, signal: abortController.signal });
  const response = await handler(request);
  await pipeWebResponseToNode(response, res, {
    drainTimeoutMs,
    onShed: deps.onStreamShed,
    abort: () => abortController.abort(),
  });
  return true;
}

/**
 * Writes a fetch `Response` (headers, then body) to a Node response with
 * bounded backpressure: a consumer that does not drain within
 * `drainTimeoutMs` is shed and its connection destroyed.
 */
export async function pipeWebResponseToNode(
  response: Response,
  res: RuntimeHttpResponseLike,
  options: { drainTimeoutMs?: number; onShed?: (reason: string) => void; abort?: () => void } = {},
): Promise<void> {
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_NODE_DRAIN_TIMEOUT_MS;
  const outHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => { outHeaders[key] = value; });
  res.writeHead(response.status, outHeaders);

  if (!response.body) {
    res.end();
    return;
  }

  const reader = response.body.getReader();
  let shed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.writableEnded || res.destroyed) {
        await reader.cancel();
        break;
      }
      const writableReady = res.write(value);
      if (writableReady === false) {
        const outcome = await waitForNodeDrain(res, drainTimeoutMs);
        if (outcome === "timeout") {
          shed = true;
          options.onShed?.("node_writable_backpressure");
          options.abort?.();
          await reader.cancel();
          res.destroy?.();
          break;
        }
        if (outcome === "closed") {
          await reader.cancel();
          break;
        }
      }
    }
  } finally {
    if (!shed && !res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import type { SpineReaderPool } from "./reader.js";
import { openSpineChangeStream, parseStreamCursor } from "./stream.js";
import {
  resolveSpineCollection,
  SpineError,
  type SpineCommand,
  type SpineHead,
} from "./types.js";
import type { SpineHeadListener, SpineWriter } from "./writer.js";

export type SpineHttpDeps = {
  writer: SpineWriter;
  reader: SpineReaderPool;
  subscribeHead?: (listener: SpineHeadListener) => () => void;
  heartbeatMs?: number;
  maxPendingFrames?: number;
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

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, "http://localhost");
    const method = request.method.toUpperCase();
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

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
          changes: result.changes,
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
        const storeId = url.searchParams.get("storeId") ?? headerStore.storeId;

        if (lastEventId && lastEventId.trim()) {
          const parsed = parseStreamCursor(lastEventId);
          after = parsed.after;
          if (parsed.storeEpoch !== undefined) {
            storeEpoch = parsed.storeEpoch;
          }
        } else if (afterParam !== null && afterParam.trim()) {
          const parsed = parseStreamCursor(afterParam);
          after = parsed.after;
          if (parsed.storeEpoch !== undefined) {
            storeEpoch = parsed.storeEpoch;
          }
        }

        const batchLimit = parseOptionalInt(url.searchParams.get("limit"), "limit");
        const handle = openSpineChangeStream({
          reader: deps.reader,
          subscribeHead,
          after,
          storeEpoch,
          storeId,
          batchLimit,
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
        let payload: unknown;
        try {
          payload = await request.json();
        } catch {
          throw new SpineError(400, "invalid_command", "Request body must be valid JSON.");
        }
        const cmd = payload as SpineCommand;
        const result = deps.writer.commit(cmd);
        const head = deps.reader.head();
        return jsonResponse(result.replayed ? 200 : 201, result, head);
      }

      // 2 & 3. GET /v1/<collection> and GET /v1/<collection>/<id>
      if (method === "GET" && pathname.startsWith("/v1/")) {
        const segments = pathname.slice("/v1/".length).split("/").filter(Boolean);
        if (segments.length === 1 || segments.length === 2) {
          const collection = resolveSpineCollection(decodeURIComponent(segments[0]!));
          if (collection) {
            if (segments.length === 2) {
              const id = decodeURIComponent(segments[1]!);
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
              if (key === "before") {
                before = value;
              } else if (key === "limit") {
                limit = parseOptionalInt(value, "limit");
              } else if (key === "maxBytes") {
                maxBytes = parseOptionalInt(value, "maxBytes");
              } else {
                filter[key] = value;
              }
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
    return {
      nodeId: "unknown",
      storeId: "unknown",
      storeEpoch: 0,
      seq: 0,
      minSeq: 0,
      schemaVersion: 0,
    };
  }
}

function isSpineRoutePath(pathname: string): boolean {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/v1/head" || clean === "/v1/changes" || clean === "/v1/changes/stream" || clean === "/v1/commands") {
    return true;
  }
  if (!clean.startsWith("/v1/")) return false;
  const segments = clean.slice("/v1/".length).split("/").filter(Boolean);
  if (segments.length < 1 || segments.length > 2) return false;
  return resolveSpineCollection(decodeURIComponent(segments[0]!)) !== null;
}

function readNodeRequestBody(req: RuntimeHttpRequestLike, maxBytes = 16 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      total += buf.byteLength;
      if (total > maxBytes) {
        reject(new SpineError(413, "payload_too_large", "Command body exceeds maximum allowed size."));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks, total).toString("utf8")));
    req.on("error", (err: Error) => reject(err));
  });
}

/**
 * Thin Node IncomingMessage/ServerResponse mount adapter for Wave 2 broker HTTP/UDS integration.
 * Returns `true` if the request matched a Spine route and was handled, `false` otherwise.
 */
export async function handleSpineNodeRequest(
  deps: SpineHttpDeps,
  req: RuntimeHttpRequestLike,
  res: RuntimeHttpResponseLike,
): Promise<boolean> {
  const rawUrl = req.url ?? "/";
  const url = new URL(rawUrl, "http://localhost");
  if (!isSpineRoutePath(url.pathname)) {
    return false;
  }

  const handler = createSpineHttpHandler(deps);
  const method = (req.method ?? "GET").toUpperCase();
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      headers.set(key, value.join(", "));
    } else if (typeof value === "string") {
      headers.set(key, value);
    }
  }

  const abortController = new AbortController();
  res.on("close", () => abortController.abort());

  let body: string | undefined;
  if (method !== "GET" && method !== "HEAD") {
    try {
      body = await readNodeRequestBody(req);
    } catch (error) {
      const head = safeReadHead(deps.reader);
      const status = error instanceof SpineError ? error.status : 400;
      const json = error instanceof SpineError
        ? error.toJSON()
        : { error: "invalid_command", message: String(error) };
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        ...spineResponseHeaders(head),
      });
      res.end(JSON.stringify(json));
      return true;
    }
  }

  const request = new Request(url.toString(), {
    method,
    headers,
    body,
    signal: abortController.signal,
  });

  const response = await handler(request);
  const outHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    outHeaders[key] = value;
  });
  res.writeHead(response.status, outHeaders);

  if (!response.body) {
    res.end();
    return true;
  }

  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.writableEnded || res.destroyed) {
        await reader.cancel();
        break;
      }
      res.write(value);
    }
  } finally {
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
  return true;
}

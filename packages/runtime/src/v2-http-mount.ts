// Seam 4 Bridge: Mounts @openscout/core's `/v2/*` HTTP + SSE change-log routes directly onto
// broker-daemon.ts's Node `http.Server` so Scout Web, Electron, Mobile, and CLI can consume
// durable `/v2/changes?since=` + `/v2/events` (`Last-Event-ID`) straight from the broker
// without needing mirror databases.

import type { IncomingMessage, ServerResponse } from "node:http";
import { createCoreFetchHandler, type RoutingPipeline } from "@openscout/core";

const MAX_MOUNT_BODY_BYTES = 1024 * 1024; // 1 MiB

export type V2MountAuthDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail?: string };

export type V2MountGateAuthDecision =
  | { readonly ok: true; readonly senderId: string }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly message?: string };

export interface V2HttpMountOptions {
  readonly pipeline: RoutingPipeline;
  readonly hostname?: string;
  readonly allowOrigins?: readonly string[];
  /** Enforces broker principal policy / transport tier BEFORE any `/v2/*` route executes. */
  readonly authorizeRequest?: (
    request: Pick<IncomingMessage, "method" | "url" | "headers"> & { readonly transportContext?: unknown },
    pathname: string,
    method: string,
  ) => V2MountAuthDecision;
  /** Enforces operator attribution on `POST /v2/gates/:id/answer`. */
  readonly authorizeGateAnswer?: (
    request: Pick<IncomingMessage, "method" | "url" | "headers"> & { readonly transportContext?: unknown },
    requestedSenderId: string | undefined,
  ) => V2MountGateAuthDecision;
}

export type NodeHttpMountHandler = (
  request: Pick<IncomingMessage, "method" | "url" | "headers" | "on" | "destroyed"> & {
    readonly transportContext?: unknown;
    readonly resume?: () => unknown;
  },
  response: Pick<ServerResponse, "writeHead" | "write" | "end" | "on" | "writableEnded">,
  unixListener?: boolean,
) => Promise<boolean>;

export function createV2HttpMount(options: V2HttpMountOptions): NodeHttpMountHandler {
  return async (request, response, unixListener = false): Promise<boolean> => {
    const rawUrl = request.url ?? "/";
    if (!rawUrl.startsWith("/v2/")) {
      return false;
    }

    const method = (request.method ?? "GET").toUpperCase();
    const pathname = new URL(rawUrl, "http://127.0.0.1").pathname;

    const auth = options.authorizeRequest?.(request, pathname, method);
    if (auth && !auth.ok) {
      request.resume?.();
      response.writeHead(auth.status, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: auth.error, ...(auth.detail ? { detail: auth.detail } : {}) }));
      return true;
    }

    const { authorizeGateAnswer } = options;
    const fetchHandler = createCoreFetchHandler({
      pipeline: options.pipeline,
      hostname: options.hostname ?? "127.0.0.1",
      allowOrigins: options.allowOrigins,
      authorizeGateAnswer: authorizeGateAnswer
        ? (_, senderId) => authorizeGateAnswer.call(options, request, senderId)
        : undefined,
    });
    const headers = new Headers();
    for (const [k, v] of Object.entries(request.headers)) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else if (typeof v === "string") {
        headers.set(k, v);
      }
    }
    if (unixListener && !headers.has("host")) {
      headers.set("host", "127.0.0.1");
    }

    const body = method === "GET" || method === "HEAD" ? undefined : await readNodeBody(request);
    if (body === null) {
      response.writeHead(413, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ ok: false, error: { code: "invalid_request", message: "Request body exceeds 1 MiB limit." } }));
      return true;
    }

    const controller = new AbortController();
    response.on("close", () => controller.abort());

    const webReq = new Request(`http://127.0.0.1${rawUrl}`, {
      method,
      headers,
      body,
      signal: controller.signal,
    });

    const webRes = await fetchHandler(webReq);
    response.writeHead(webRes.status, Object.fromEntries(webRes.headers));

    if (!webRes.body) {
      response.end();
      return true;
    }

    const reader = webRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || response.writableEnded) break;
        if (value && value.byteLength > 0) {
          response.write(value);
        }
      }
    } catch {
      // Client disconnected (normal for SSE).
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel race.
      }
      if (!response.writableEnded) {
        response.end();
      }
    }
    return true;
  };
}

// null means oversized; preserve empty-body handling for read errors.
function readNodeBody(request: Pick<IncomingMessage, "on">): Promise<Uint8Array<ArrayBuffer> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on("data", (chunk: Buffer | string) => {
      if (total > MAX_MOUNT_BODY_BYTES) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > MAX_MOUNT_BODY_BYTES) resolve(null);
      else chunks.push(buf);
    });
    request.on("end", () => {
      if (total <= MAX_MOUNT_BODY_BYTES) resolve(Buffer.concat(chunks, total));
    });
    request.on("error", () => resolve(new Uint8Array()));
  });
}

import { RunDoneRefused } from "./work-run.js";
import { AssistantClaimError } from "./broker-assistant-claims.js";
import { SenderUnverifiedError } from "./broker-attribution.js";
import { BrokerRecordCacheUnavailable } from "./broker-record-reader.js";
import { BrokerMessageBodyCacheUnavailable } from "./broker-message-body-cache.js";
import { PeerRejectedError } from "./peer-rejected-error.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";

import { A2A_JSON_RPC_CONTENT_TYPE } from "@openscout/protocol";
import type { z } from "zod";

import { ThreadWatchProtocolError } from "./thread-events.js";

const DEFAULT_JSON_BODY_LIMIT_BYTES = 1024 * 1024;

export class BrokerHttpRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BrokerHttpRequestError";
  }
}

export function readRequestBody<T>(
  request: RuntimeHttpRequestLike,
  options: { maxBytes?: number; requireJsonContentType?: boolean } = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const maxBytes = options.maxBytes ?? DEFAULT_JSON_BODY_LIMIT_BYTES;
    const contentType = request.headers?.["content-type"];
    const normalizedContentType = Array.isArray(contentType) ? contentType[0] : contentType;
    if (
      options.requireJsonContentType !== false
      && normalizedContentType
      && !/\b(json|.+\+json)\b/i.test(normalizedContentType)
    ) {
      reject(new BrokerHttpRequestError(415, "unsupported_media_type", "expected a JSON request body"));
      request.resume();
      return;
    }

    let receivedBytes = 0;
    let rejected = false;
    request.on("data", (chunk) => {
      if (rejected) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      receivedBytes += buffer.byteLength;
      if (receivedBytes > maxBytes) {
        rejected = true;
        reject(new BrokerHttpRequestError(413, "request_entity_too_large", "request body is too large"));
        request.destroy();
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      if (rejected) {
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve((raw ? JSON.parse(raw) : {}) as T);
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function formatZodPath(path: Array<PropertyKey>): string {
  return path.length > 0 ? path.map((part) => String(part)).join(".") : "body";
}

function formatZodIssues(error: z.ZodError): string {
  const issues = error.issues.slice(0, 5).map((issue) =>
    `${formatZodPath(issue.path)}: ${issue.message}`
  );
  const suffix = error.issues.length > issues.length
    ? `; ${error.issues.length - issues.length} more issue(s)`
    : "";
  return `${issues.join("; ")}${suffix}`;
}

export async function readValidatedRequestBody<T>(
  request: RuntimeHttpRequestLike,
  schema: z.ZodType<T>,
  options: { maxBytes?: number; requireJsonContentType?: boolean } = {},
): Promise<T> {
  const value = await readRequestBody<unknown>(request, options);
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new BrokerHttpRequestError(
      400,
      "invalid_request",
      formatZodIssues(result.error),
    );
  }
  return result.data;
}

export function requestAbortSignal(request: RuntimeHttpRequestLike, response: RuntimeHttpResponseLike): AbortSignal {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) {
      controller.abort(new Error("Broker request aborted by caller"));
    }
  };
  request.on("aborted", abort);
  request.on("error", abort);
  response.on("close", () => {
    if (!response.writableEnded) {
      abort();
    }
  });
  return controller.signal;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Broker request aborted");
  }
}

export function json(response: RuntimeHttpResponseLike, status: number, payload: unknown): void {
  // Encode before headers so a cold-body read failure can report unavailability.
  let encoded: string | undefined;
  try { encoded = JSON.stringify(payload); }
  catch (error) {
    if (error instanceof BrokerMessageBodyCacheUnavailable || error instanceof BrokerRecordCacheUnavailable) {
      response.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: error.code, detail: error.message }));
      return;
    }
    throw error;
  }
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(encoded);
}

export function a2aJson(
  response: RuntimeHttpResponseLike,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "cache-control": "no-cache",
    ...headers,
    "content-type": `${A2A_JSON_RPC_CONTENT_TYPE}; charset=utf-8`,
  });
  response.end(JSON.stringify(payload));
}

export function jsonWithHeaders(
  response: RuntimeHttpResponseLike,
  status: number,
  payload: unknown,
  headers: Record<string, string>,
): void {
  response.writeHead(status, {
    ...headers,
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload));
}

export type ServerTimingMetric = {
  name: string;
  dur?: number;
  desc?: string;
};

const MAX_SERVER_TIMING_HEADER_LENGTH = 2048;
const TRUNCATED_SERVER_TIMING_HEADER = 'server-timing-truncated;desc="oversize"';

function serverTimingToken(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9!#$%&'*+.^_`|~-]+/g, "-") || "metric";
}

function serverTimingDescription(value: string): string {
  return value.replace(/["\\]/g, "");
}

export function serverTimingHeader(metrics: ServerTimingMetric[]): string {
  const header = metrics
    .filter((metric) => metric.name.trim())
    .map((metric) => {
      const parts = [serverTimingToken(metric.name)];
      if (metric.dur !== undefined && Number.isFinite(metric.dur)) {
        parts.push(`dur=${Math.max(0, metric.dur).toFixed(1)}`);
      }
      if (metric.desc?.trim()) {
        parts.push(`desc="${serverTimingDescription(metric.desc.trim())}"`);
      }
      return parts.join(";");
    })
    .join(", ");
  return header.length <= MAX_SERVER_TIMING_HEADER_LENGTH
    ? header
    : TRUNCATED_SERVER_TIMING_HEADER;
}

export function notFound(response: RuntimeHttpResponseLike): void {
  json(response, 404, { error: "not_found" });
}

const STORAGE_FULL_CODES = new Set(["ENOSPC", "EDQUOT", "SQLITE_FULL"]);
const STORAGE_UNAVAILABLE_CODES = new Set(["EROFS", "EIO", "SQLITE_IOERR"]);

/**
 * A request can fail because the broker cannot write, not because the request
 * was wrong. Those are server conditions (507 when storage is full, 503 when it
 * is unusable), so callers can tell a full disk from a malformed request.
 */
export function storageFailureStatus(error: unknown): { status: 503 | 507; error: "storage_full" | "storage_unavailable" } | null {
  const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : "";
  if ((typeof code === "string" && STORAGE_FULL_CODES.has(code))
    || /no space left on device|database or disk is full/i.test(message)) {
    return { status: 507, error: "storage_full" };
  }
  if (typeof code === "string" && (STORAGE_UNAVAILABLE_CODES.has(code) || code.startsWith("SQLITE_IOERR_"))) {
    return { status: 503, error: "storage_unavailable" };
  }
  return null;
}

/** Answer 403 sender_unverified when the error is one; returns whether it answered. */
export function senderUnverified(response: RuntimeHttpResponseLike, error: unknown): boolean {
  if (!(error instanceof SenderUnverifiedError)) return false;
  json(response, error.status, { error: error.code, detail: error.detail });
  return true;
}

export function badRequest(response: RuntimeHttpResponseLike, error: unknown): void {
  if (senderUnverified(response, error)) return;
  if (error instanceof RunDoneRefused) return json(response, error.status, error.toJSON());
  if (error instanceof AssistantClaimError) {
    json(response, error.status, { error: error.code, ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}) });
    return;
  }
  if (error instanceof BrokerMessageBodyCacheUnavailable || error instanceof BrokerRecordCacheUnavailable) {
    json(response, 503, { error: error.code, detail: error.message });
    return;
  }
  const storage = storageFailureStatus(error);
  if (storage) {
    json(response, storage.status, {
      error: storage.error,
      detail: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (error instanceof BrokerHttpRequestError) {
    json(response, error.status, {
      error: error.code,
      detail: error.message,
    });
    return;
  }
  if (error instanceof PeerRejectedError) {
    // Still 400: clients take 502 for a runtime that is down, and send again.
    json(response, 400, {
      error: "peer_rejected",
      detail: [`${error.message}.`, error.rejection?.next].filter(Boolean).join(" "),
      ...(error.rejection ? { peerRejection: error.rejection } : {}),
    });
    return;
  }
  json(response, 400, {
    error: "bad_request",
    detail: error instanceof Error ? error.message : String(error),
  });
}

export function parseBooleanQueryParam(value: string | null | undefined): boolean | undefined {
  if (value === "1" || value === "true") {
    return true;
  }
  if (value === "0" || value === "false") {
    return false;
  }
  return undefined;
}

export function conflict(response: RuntimeHttpResponseLike, detail: string): void {
  json(response, 409, {
    error: "conflict",
    detail,
  });
}

export function threadWatchError(response: RuntimeHttpResponseLike, error: unknown): void {
  if (error instanceof ThreadWatchProtocolError) {
    json(response, error.status, error.body);
    return;
  }
  badRequest(response, error);
}

export function parseLimit(url: URL): number {
  const limit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
  if (!Number.isFinite(limit) || limit <= 0) return 100;
  return Math.min(limit, 500);
}

export function parseSince(url: URL): number | null {
  const since = Number.parseInt(url.searchParams.get("since") ?? "", 10);
  if (!Number.isFinite(since) || since <= 0) {
    return null;
  }
  return since;
}

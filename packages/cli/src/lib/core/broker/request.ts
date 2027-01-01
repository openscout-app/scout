import {
  requestScoutBrokerJson,
  ScoutBrokerHttpError,
  type ScoutBrokerJsonRequestOptions,
} from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";

import { ScoutCliError } from "../../shared/errors.ts";
import { showProofHeaders } from "./show-proof.ts";
import { resolveScoutBrokerUrl } from "./url.ts";

export type BrokerJsonRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

export type BrokerJsonRequestOptions = {
  env?: NodeJS.ProcessEnv;
  socketPath?: string | null;
  fallbackPrefix?: string;
  errorFormat?: "detail-or-error" | "error-with-detail";
  errorClass?: "error" | "cli";
};

const SUPPORTED_BROKER_METHODS = new Set<NonNullable<ScoutBrokerJsonRequestOptions<unknown>["method"]>>([
  "GET",
  "POST",
  "PATCH",
  "DELETE",
]);

/**
 * Resolve the explicit Unix socket path for a broker request, respecting
 * `OPENSCOUT_BROKER_SOCKET_PATH` overrides before falling back to local
 * instance discovery for loopback control URLs.
 */
export function resolveBrokerRequestSocketPath(
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = env.OPENSCOUT_BROKER_SOCKET_PATH?.trim();
  if (override) return override;
  return resolveBrokerSocketPathForBaseUrl(baseUrl);
}

function normalizeMethod(
  rawMethod: string | undefined,
  hasBody: boolean,
): NonNullable<ScoutBrokerJsonRequestOptions<unknown>["method"]> {
  const upper = (rawMethod ?? (hasBody ? "POST" : "GET")).toUpperCase();
  if (!SUPPORTED_BROKER_METHODS.has(upper as NonNullable<ScoutBrokerJsonRequestOptions<unknown>["method"]>)) {
    throw new Error(`Unsupported Scout broker HTTP method: ${upper}`);
  }
  return upper as NonNullable<ScoutBrokerJsonRequestOptions<unknown>["method"]>;
}

function normalizeHeaders(headers?: HeadersInit): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Normalize a `RequestInit["body"]` for `requestScoutBrokerJson`, which
 * serializes its `body` option with `JSON.stringify`. Parsing stringified JSON
 * once prevents double-encoding and allows operator-claim rewriting to inspect
 * structured payload fields.
 */
function normalizeRequestInitBody(body: BodyInit | null | undefined): unknown {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (!trimmed) return undefined;
    try {
      return JSON.parse(body);
    } catch {
      return body;
    }
  }
  return body;
}

export function extractBrokerHttpErrorMessage(
  error: ScoutBrokerHttpError,
  options: {
    fallbackPrefix?: string;
    format?: "detail-or-error" | "error-with-detail";
  } = {},
): string {
  let parsed: { error?: unknown; detail?: unknown } = {};
  if (error.body) {
    try {
      const candidate = JSON.parse(error.body);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as { error?: unknown; detail?: unknown };
      }
    } catch {
      // Non-JSON error response body; fall back to status message.
    }
  }
  const detail = typeof parsed.detail === "string" && parsed.detail.trim() ? parsed.detail.trim() : undefined;
  const errText = typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : undefined;
  const prefix = options.fallbackPrefix ?? "broker returned";

  if (options.format === "error-with-detail") {
    if (detail && errText) return `${errText}: ${detail}`;
    return detail ?? errText ?? `${prefix} (${error.status})`;
  }
  return detail ?? errText ?? `${prefix} HTTP ${error.status}`;
}

/**
 * Send one JSON request to the Scout broker through `@openscout/runtime/client`.
 *
 * Uses Unix-socket transport when available, respects `OPENSCOUT_BROKER_SOCKET_ONLY`,
 * preserves operator attribution and claim rewriting, and maps HTTP error bodies
 * into clear agent- and CLI-facing error messages.
 */
export async function requestBrokerJson<T>(
  baseUrl: string,
  path: string,
  init?: RequestInit,
  options: BrokerJsonRequestOptions = {},
): Promise<T> {
  const env = options.env ?? process.env;
  const body = normalizeRequestInitBody(init?.body);
  const method = normalizeMethod(init?.method, body !== undefined);
  const headers = normalizeHeaders(init?.headers);
  const socketPath = options.socketPath !== undefined
    ? options.socketPath
    : resolveBrokerRequestSocketPath(baseUrl, env);

  try {
    const result = await requestScoutBrokerJson<T>(baseUrl, path, {
      method,
      ...(body !== undefined ? { body } : {}),
      ...(method === "POST" && path === "/v1/shows"
        ? { headers: { ...headers, ...showProofHeaders(env, socketPath) } }
        : headers ? { headers } : {}),
      socketPath,
      ...(init?.signal ? { signal: init.signal } : {}),
      ...(init?.redirect ? { redirect: init.redirect } : {}),
      env,
    });
    return (result === undefined ? ({} as T) : result);
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      const message = extractBrokerHttpErrorMessage(error, {
        fallbackPrefix: options.fallbackPrefix,
        format: options.errorFormat,
      });
      if (options.errorClass === "cli") {
        throw new ScoutCliError(message, { cause: error });
      }
      throw new Error(message, { cause: error });
    }
    throw error;
  }
}

const CONFIRMED_BROKER_ABSENT_CODES = new Set([
  "ENOENT",
  "ECONNREFUSED",
]);

function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code) return code;
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === "string" && causeCode) return causeCode;
  }
  return undefined;
}

/**
 * Positively identify confirmed pre-delivery broker absence (missing local
 * Unix socket or refused TCP connection) so mutation paths with offline
 * fallbacks (`session` SQLite intake, `scope` offline preview) never swallow
 * ambiguous mid-flight failures (`ECONNRESET`, `EPIPE`, timeouts, aborts),
 * TLS certificate errors (`fetch failed`), or transport/attribution policy
 * rejections.
 */
export function isConfirmedBrokerAbsentError(error: unknown): boolean {
  if (error instanceof ScoutCliError || error instanceof ScoutBrokerHttpError) {
    return false;
  }
  const code = extractErrorCode(error);
  if (code) {
    return CONFIRMED_BROKER_ABSENT_CODES.has(code);
  }
  if (error instanceof Error) {
    const msg = error.message;
    if (
      msg.includes("ECONNREFUSED")
      || msg.includes("Scout broker socket does not exist")
      || msg.includes("Broker is not reachable")
    ) {
      return true;
    }
  }
  return false;
}

export function createBrokerJsonRequest(
  options: BrokerJsonRequestOptions & {
    resolveBrokerUrl?: () => string;
  } = {},
): BrokerJsonRequest {
  const resolveUrl = options.resolveBrokerUrl ?? (() => resolveScoutBrokerUrl(options.env));
  return <T>(path: string, init?: RequestInit): Promise<T> =>
    requestBrokerJson<T>(resolveUrl(), path, init, options);
}

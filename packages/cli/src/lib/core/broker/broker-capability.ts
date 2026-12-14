/**
 * Broker capability inspection that separates genuine runtime version skew
 * from transient broker restarts, timeouts, and misrouted / malformed responses.
 *
 * Agents must never see "upgrade the runtime" when the local broker merely
 * restarted or dropped a connection — transient errors are surfaced explicitly
 * as retryable so callers retry instead of assuming Scout is permanently broken.
 */
import { ScoutBrokerHttpError } from "@openscout/runtime/client";

export const SCOUT_ERROR_ORIGINS = [
  "target_harness",
  "caller_input",
  "scout_transport",
  "scout_version",
] as const;

export type ScoutErrorOrigin = (typeof SCOUT_ERROR_ORIGINS)[number];

export interface BrokerNodeCapabilityRecord {
  id?: string;
  nodeId?: string;
  capabilities?: unknown;
}

const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNABORTED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "ConnectionRefused",
]);

const TRANSIENT_MESSAGE_PATTERN =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|socket hang up|Unable to connect|ConnectionRefused|fetch failed|network error|temporarily unavailable|timed out|abort/i;

export class BrokerTransientError extends Error {
  readonly errorOrigin: ScoutErrorOrigin = "scout_transport";
  readonly retryable = true;
  readonly baseUrl: string;
  readonly reason: "unreachable" | "http_transient" | "malformed_node";

  constructor(
    message: string,
    options: {
      baseUrl: string;
      reason: "unreachable" | "http_transient" | "malformed_node";
      cause?: unknown;
    },
  ) {
    const tagged = message.includes("[origin=")
      ? message
      : `${message} [origin=scout_transport; retryable=true]`;
    super(tagged, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "BrokerTransientError";
    this.baseUrl = options.baseUrl;
    this.reason = options.reason;
  }
}

export class BrokerVersionSkewError extends Error {
  readonly errorOrigin: ScoutErrorOrigin = "scout_version";
  readonly retryable = false;
  readonly capability: string;

  constructor(message: string, capability: string) {
    const tagged = message.includes("[origin=")
      ? message
      : `${message} [origin=scout_version; retryable=false]`;
    super(tagged);
    this.name = "BrokerVersionSkewError";
    this.capability = capability;
  }
}

export function formatTargetHarnessError(detail: string, harness?: string): string {
  const clean = detail.trim() || "target execution failed";
  if (clean.includes("[origin=target_harness")) return clean;
  const label = harness?.trim() ? `Target harness (${harness.trim()}) failed` : "Target harness failed";
  return `${label}: ${clean} [origin=target_harness; Scout routing succeeded]`;
}

export function formatCallerInputError(detail: string): string {
  const clean = detail.trim() || "invalid request";
  if (clean.includes("[origin=caller_input")) return clean;
  return `Invalid ask request: ${clean} [origin=caller_input; Scout broker is healthy]`;
}

export function classifyAskReceiptErrorOrigin(
  code?: string,
  waitStatus?: string,
): { readonly errorOrigin: ScoutErrorOrigin; readonly retryable: boolean } {
  if (code === "flight_failed" || waitStatus === "terminal_failure") {
    return { errorOrigin: "target_harness", retryable: false };
  }
  if (
    code === "broker_unreachable"
    || code === "wait_transport_failed"
    || code === "preflight_failed"
    || waitStatus === "transport_error"
  ) {
    return { errorOrigin: "scout_transport", retryable: true };
  }
  return { errorOrigin: "caller_input", retryable: false };
}

export function classifyErrorOrigin(error: unknown): {
  readonly errorOrigin: ScoutErrorOrigin;
  readonly retryable: boolean;
} {
  if (error instanceof BrokerTransientError) {
    return { errorOrigin: "scout_transport", retryable: true };
  }
  if (error instanceof BrokerVersionSkewError) {
    return { errorOrigin: "scout_version", retryable: false };
  }
  if (error && typeof error === "object") {
    const obj = error as { errorOrigin?: unknown; retryable?: unknown };
    if (
      typeof obj.errorOrigin === "string"
      && (SCOUT_ERROR_ORIGINS as readonly string[]).includes(obj.errorOrigin)
    ) {
      return {
        errorOrigin: obj.errorOrigin as ScoutErrorOrigin,
        retryable: typeof obj.retryable === "boolean"
          ? obj.retryable
          : obj.errorOrigin === "scout_transport",
      };
    }
  }
  if (error instanceof ScoutBrokerHttpError) {
    if (TRANSIENT_HTTP_STATUSES.has(error.status)) {
      return { errorOrigin: "scout_transport", retryable: true };
    }
    if (error.status >= 400 && error.status < 500) {
      return { errorOrigin: "caller_input", retryable: false };
    }
  }
  if (isBrokerTransientFailure(error)) {
    return { errorOrigin: "scout_transport", retryable: true };
  }
  return { errorOrigin: "caller_input", retryable: false };
}

function readNestedErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const obj = error as { code?: unknown; cause?: unknown };
  if (typeof obj.code === "string" && obj.code.trim()) {
    return obj.code.trim();
  }
  if (obj.cause && obj.cause !== error) {
    return readNestedErrorCode(obj.cause);
  }
  return undefined;
}

/**
 * Return true when an error represents a transient broker/transport failure
 * (unreachable socket, timeout, 429/502/503/504, malformed/restarting `/v1/node`),
 * and strictly false for semantic broker rejections (400/401/403/404/409/422).
 */
export function isBrokerTransientFailure(error: unknown): boolean {
  if (error instanceof BrokerTransientError) {
    return true;
  }
  if (error instanceof ScoutBrokerHttpError) {
    return TRANSIENT_HTTP_STATUSES.has(error.status);
  }
  if (error && typeof error === "object" && "status" in error && typeof (error as { status?: unknown }).status === "number") {
    const status = (error as { status: number }).status;
    if (TRANSIENT_HTTP_STATUSES.has(status)) return true;
    if (status >= 400 && status < 500) return false;
  }
  const code = readNestedErrorCode(error);
  if (code && TRANSIENT_ERROR_CODES.has(code)) {
    return true;
  }
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") {
      return true;
    }
    if (TRANSIENT_MESSAGE_PATTERN.test(error.message)) {
      return true;
    }
    if (error.cause && error.cause !== error && isBrokerTransientFailure(error.cause)) {
      return true;
    }
  }
  return false;
}

export function formatBrokerErrorShortReason(error: unknown): string {
  if (error instanceof BrokerTransientError) {
    return error.reason === "malformed_node"
      ? "unexpected /v1/node response"
      : error.reason === "http_transient"
        ? "transient HTTP error"
        : "connection failed";
  }
  if (error instanceof ScoutBrokerHttpError) {
    return `HTTP ${error.status}`;
  }
  const code = readNestedErrorCode(error);
  if (code) return code;
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, 120);
  }
  return "broker unavailable";
}

function hasValidNodeId(node: BrokerNodeCapabilityRecord): boolean {
  return (
    (typeof node.id === "string" && node.id.trim().length > 0)
    || (typeof node.nodeId === "string" && node.nodeId.trim().length > 0)
  );
}

/**
 * Validate an already-fetched `/v1/node` payload against a required capability.
 *
 * - If the payload does NOT look like a valid `NodeDefinition` (missing string
 *   `id`/`nodeId` or non-array `capabilities`), throw a retryable
 *   `BrokerTransientError` instead of falsely telling the caller to upgrade.
 * - ONLY when the payload IS a valid `NodeDefinition` with an explicit
 *   `capabilities` array that omits `capability`, throw the version-skew error.
 */
export function assertNodeRecordSupportsCapability<T extends BrokerNodeCapabilityRecord>(input: {
  baseUrl: string;
  node: unknown;
  capability: string;
  actionLabel: string;
  missingMessage?: string;
}): T {
  const { baseUrl, node, capability, actionLabel, missingMessage } = input;
  if (
    !node
    || typeof node !== "object"
    || Array.isArray(node)
    || !hasValidNodeId(node as BrokerNodeCapabilityRecord)
    || !Array.isArray((node as BrokerNodeCapabilityRecord).capabilities)
  ) {
    throw new BrokerTransientError(
      `Broker temporarily unavailable at ${baseUrl} (retryable: received unexpected /v1/node response while starting or restarting — retry in a few seconds).`,
      { baseUrl, reason: "malformed_node" },
    );
  }

  const record = node as T & { capabilities: unknown[] };
  if (!record.capabilities.includes(capability)) {
    throw new BrokerVersionSkewError(
      missingMessage ?? `Broker requires ${capability}; upgrade the runtime before ${actionLabel}`,
      capability,
    );
  }
  return record;
}

/**
 * Read `/v1/node` via `readNode()` and assert `capability` with clean
 * separation between transient broker unavailability and genuine version skew.
 */
export async function assertBrokerNodeCapability<T extends BrokerNodeCapabilityRecord>(input: {
  baseUrl: string;
  readNode: () => Promise<unknown>;
  capability: string;
  actionLabel: string;
  missingMessage?: string;
}): Promise<T> {
  let node: unknown;
  try {
    node = await input.readNode();
  } catch (error) {
    if (isBrokerTransientFailure(error)) {
      const reason = error instanceof ScoutBrokerHttpError ? "http_transient" : "unreachable";
      const detail = error instanceof Error ? error.message : String(error);
      throw new BrokerTransientError(
        `Broker temporarily unavailable at ${input.baseUrl} (retryable: runtime may be starting or restarting — retry in a few seconds): ${detail}`,
        { baseUrl: input.baseUrl, reason, cause: error },
      );
    }
    throw error;
  }
  return assertNodeRecordSupportsCapability<T>({
    baseUrl: input.baseUrl,
    node,
    capability: input.capability,
    actionLabel: input.actionLabel,
    missingMessage: input.missingMessage,
  });
}

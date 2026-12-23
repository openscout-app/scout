/**
 * Keep asking the runtime for a short while before a local harness runs instead.
 *
 * A runtime that restarts or stalls drops connections for a few seconds. The
 * same command with the same requestId is safe to send again: the runtime
 * returns the original receipt when it already accepted the request.
 */
import { ScoutBrokerHttpError } from "@openscout/runtime/client";
import type { ScoutAskReceipt } from "./ask-types.ts";
import {
  BrokerTransientError,
  BrokerVersionSkewError,
  isBrokerTransientFailure,
  isCallerInputError,
  isSecurityOrPolicyError,
} from "./broker-capability.ts";

export interface AskRuntimeRetryOptions {
  /** How long to keep retrying a runtime that drops or times out. */
  readonly windowMs?: number;
  /** How long to keep retrying when nothing listens, as while it restarts. */
  readonly absentWindowMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface AskRuntimeOutcome {
  readonly receipt: ScoutAskReceipt | null;
  /** The error the last attempt threw, if it threw. */
  readonly failure: unknown;
  /** The runtime failure to fall back on, thrown or reported in the receipt. */
  readonly trigger: unknown;
  readonly attempts: number;
  /**
   * True when at least one attempt may have reached the runtime before the
   * acknowledgement was lost (e.g. mid-flight disconnect/timeout or
   * `request_outcome_unknown`), so launching a separate unbrokered run risks
   * duplicating accepted work.
   */
  readonly outcomeUncertain: boolean;
}

const RETRY_WINDOW_MS = 12_000;
const ABSENT_WINDOW_MS = 3_000;
const RETRY_DELAYS_MS = [250, 500, 1_000, 2_000];

const ABSENT_RUNTIME_PATTERN =
  /ECONNREFUSED|ConnectionRefused|connection_refused|ENOENT|Unable to connect|socket does not exist/i;

const UNCERTAIN_DISCONNECT_PATTERN =
  /request_outcome_unknown|ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET|socket hang up|timed out|abort|fetch failed|network error/i;

/** Nothing accepts connections: not installed, stopped, or between two runs. */
export function isRuntimeAbsentFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message, cause } = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (typeof code === "string" && ABSENT_RUNTIME_PATTERN.test(code)) return true;
  if (typeof message === "string" && ABSENT_RUNTIME_PATTERN.test(message)) return true;
  return cause !== error && isRuntimeAbsentFailure(cause);
}

/**
 * True when an error means the runtime may already have accepted the request
 * before the response was lost, or explicitly reports `request_outcome_unknown`.
 */
export function isUncertainTransportDisconnect(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (error instanceof BrokerVersionSkewError) return false;
  if (isRuntimeAbsentFailure(error)) return false;
  if (error instanceof ScoutBrokerHttpError) {
    return /request_outcome_unknown/i.test(error.message) || /request_outcome_unknown/i.test(error.body ?? "");
  }
  const { name, code, message, cause } = error as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (name === "AbortError" || name === "TimeoutError") return true;
  if (typeof code === "string" && UNCERTAIN_DISCONNECT_PATTERN.test(code)) return true;
  if (typeof message === "string" && UNCERTAIN_DISCONNECT_PATTERN.test(message)) return true;
  return cause !== error && isUncertainTransportDisconnect(cause);
}

function receiptTransportFailure(receipt: ScoutAskReceipt | null, baseUrl: () => string): BrokerTransientError | null {
  if (!receipt || receipt.ok) return null;
  const error = receipt.error;
  if (error?.code !== "broker_unreachable" && error?.code !== "preflight_failed") return null;
  return new BrokerTransientError(error.message, {
    baseUrl: baseUrl(),
    reason: "unreachable",
    ...(error.reason ? { cause: Object.assign(new Error(error.reason), { code: error.reason }) } : {}),
  });
}

function isDefinitiveRejection(error: unknown): boolean {
  if (!error) return false;
  if (isUncertainTransportDisconnect(error)) return false;
  if (isRuntimeAbsentFailure(error)) return false;
  if (isBrokerTransientFailure(error)) return false;
  // Version skew is a preflight failure, not proof that an earlier delivery
  // attempt was rejected — preserve uncertainty across it.
  if (error instanceof BrokerVersionSkewError) return false;
  if (error instanceof ScoutBrokerHttpError) {
    return error.status >= 400 && error.status < 500;
  }
  return isSecurityOrPolicyError(error) || isCallerInputError(error);
}

/**
 * Send one ask. `ask` must send the same command and requestId every time.
 * Only a connection-type failure that `canRetry` accepts is retried; every
 * other outcome, such as a refusal from the runtime, returns at once.
 */
export async function askRuntimeWithRetry(input: {
  readonly ask: () => Promise<ScoutAskReceipt>;
  readonly baseUrl: () => string;
  readonly canRetry: (trigger: unknown) => boolean;
  readonly reconcileReceipt?: () => Promise<ScoutAskReceipt | null>;
  readonly retry?: AskRuntimeRetryOptions;
  readonly onRetry?: () => void;
}): Promise<AskRuntimeOutcome> {
  const now = input.retry?.now ?? Date.now;
  const sleep = input.retry?.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const windowMs = input.retry?.windowMs ?? RETRY_WINDOW_MS;
  const absentWindowMs = input.retry?.absentWindowMs ?? ABSENT_WINDOW_MS;
  const startedAt = now();
  let onlyAbsent = true;
  let sawUncertainDisconnect = false;

  const finalize = async (
    receipt: ScoutAskReceipt | null,
    failure: unknown,
    trigger: unknown,
    attempts: number,
  ): Promise<AskRuntimeOutcome> => {
    // Preserve uncertainty across any non-definitive failure (for example,
    // ECONNRESET followed by ENOENT because the broker socket disappeared, or
    // HTTP 500 / request_outcome_unknown). Only a definitive broker/caller
    // rejection (such as 409 request_conflict or 400/403 refusal) or a valid
    // receipt clears uncertainty.
    const outcomeUncertain = Boolean(trigger && sawUncertainDisconnect && !isDefinitiveRejection(trigger));
    const canReconcile = outcomeUncertain && !isRuntimeAbsentFailure(trigger);
    if (canReconcile && input.reconcileReceipt) {
      const recovered = await input.reconcileReceipt().catch(() => null);
      if (recovered?.ok) {
        return { receipt: recovered, failure: null, trigger: null, attempts, outcomeUncertain: false };
      }
    }
    return {
      receipt,
      failure,
      trigger,
      attempts,
      outcomeUncertain,
    };
  };

  for (let attempts = 1; ; attempts += 1) {
    let receipt: ScoutAskReceipt | null = null;
    let failure: unknown = null;
    try {
      receipt = await input.ask();
    } catch (error) {
      failure = error;
    }
    const trigger = failure ?? receiptTransportFailure(receipt, input.baseUrl);
    if (trigger && isUncertainTransportDisconnect(trigger)) {
      sawUncertainDisconnect = true;
    }
    if (!trigger || !isBrokerTransientFailure(trigger) || !input.canRetry(trigger)) {
      return finalize(receipt, failure, trigger, attempts);
    }

    onlyAbsent &&= isRuntimeAbsentFailure(trigger);
    const delay = RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1]!;
    const deadline = startedAt + (onlyAbsent ? absentWindowMs : windowMs);
    if (now() + delay > deadline) {
      return finalize(receipt, failure, trigger, attempts);
    }
    if (attempts === 1) input.onRetry?.();
    await sleep(delay);
  }
}

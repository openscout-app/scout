/**
 * Keep asking the runtime for a short while before a local harness runs instead.
 *
 * A runtime that restarts or stalls drops connections for a few seconds. The
 * same command with the same requestId is safe to send again: the runtime
 * returns the original receipt when it already accepted the request.
 */
import type { ScoutAskReceipt } from "./ask-types.ts";
import { BrokerTransientError, isBrokerTransientFailure } from "./broker-capability.ts";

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
}

const RETRY_WINDOW_MS = 12_000;
const ABSENT_WINDOW_MS = 3_000;
const RETRY_DELAYS_MS = [250, 500, 1_000, 2_000];

const ABSENT_RUNTIME_PATTERN =
  /ECONNREFUSED|ConnectionRefused|connection_refused|ENOENT|Unable to connect|socket does not exist/i;

/** Nothing accepts connections: not installed, stopped, or between two runs. */
export function isRuntimeAbsentFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message, cause } = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (typeof code === "string" && ABSENT_RUNTIME_PATTERN.test(code)) return true;
  if (typeof message === "string" && ABSENT_RUNTIME_PATTERN.test(message)) return true;
  return cause !== error && isRuntimeAbsentFailure(cause);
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

/**
 * Send one ask. `ask` must send the same command and requestId every time.
 * Only a connection-type failure that `canFallBack` accepts is retried; every
 * other outcome, such as a refusal from the runtime, returns at once.
 */
export async function askRuntimeWithRetry(input: {
  readonly ask: () => Promise<ScoutAskReceipt>;
  readonly baseUrl: () => string;
  readonly canFallBack: (trigger: unknown) => boolean;
  readonly retry?: AskRuntimeRetryOptions;
  readonly onRetry?: () => void;
}): Promise<AskRuntimeOutcome> {
  const now = input.retry?.now ?? Date.now;
  const sleep = input.retry?.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const windowMs = input.retry?.windowMs ?? RETRY_WINDOW_MS;
  const absentWindowMs = input.retry?.absentWindowMs ?? ABSENT_WINDOW_MS;
  const startedAt = now();
  let onlyAbsent = true;

  for (let attempts = 1; ; attempts += 1) {
    let receipt: ScoutAskReceipt | null = null;
    let failure: unknown = null;
    try {
      receipt = await input.ask();
    } catch (error) {
      failure = error;
    }
    const trigger = failure ?? receiptTransportFailure(receipt, input.baseUrl);
    const outcome = { receipt, failure, trigger, attempts };
    if (!trigger || !isBrokerTransientFailure(trigger) || !input.canFallBack(trigger)) return outcome;

    onlyAbsent &&= isRuntimeAbsentFailure(trigger);
    const delay = RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1]!;
    const deadline = startedAt + (onlyAbsent ? absentWindowMs : windowMs);
    if (now() + delay > deadline) return outcome;
    if (attempts === 1) input.onRetry?.();
    await sleep(delay);
  }
}

import { SpineError } from "@openscout/client";
import { flightSettlesAsk, readPeerRejection } from "@openscout/protocol";
import { ScoutBrokerHttpError } from "@openscout/runtime/client";

import type { ScoutAskReceipt, ScoutAskWaitSummary } from "./ask-types.ts";
import { DEFAULT_INLINE_ASK_TIMEOUT_SECONDS, MAX_INLINE_ASK_TIMEOUT_SECONDS } from "./ask-types.ts";
import { classifyFailedFlightOrigin } from "./broker-capability.ts";
import {
  isScoutFlightWaitTimeoutError,
  ScoutFlightWaitError,
  type ScoutFlightHandoffEvent,
} from "@openscout/runtime/client";
import type { ScoutFlightRecord } from "./transport.ts";

export { DEFAULT_INLINE_ASK_TIMEOUT_SECONDS, MAX_INLINE_ASK_TIMEOUT_SECONDS };

export function resolveInlineAskTimeoutSeconds(timeoutSeconds?: number): number {
  if (typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) {
    return Math.min(timeoutSeconds, MAX_INLINE_ASK_TIMEOUT_SECONDS);
  }
  return DEFAULT_INLINE_ASK_TIMEOUT_SECONDS;
}

export type InlineAskWaitResult = {
  receipt: ScoutAskReceipt;
  flight: ScoutFlightRecord | null;
  wait: ScoutAskWaitSummary;
};

type InlineAskFlightWaiter = (
  baseUrl: string,
  flightId: string,
  options?: {
    timeoutSeconds?: number;
    pollIntervalMs?: number;
    signal?: AbortSignal;
    invocationId?: string;
    exactFlight?: boolean;
    waitUntil?: "acknowledged" | "completed";
    onHandoff?: (event: ScoutFlightHandoffEvent) => void;
    onUpdate?: (flight: ScoutFlightRecord, detail: string) => void;
  },
) => Promise<ScoutFlightRecord>;

type InlineAskFlightReader = (
  baseUrl: string,
  flightId: string,
) => Promise<ScoutFlightRecord | null>;

function mergeAcceptedIds(
  receipt: ScoutAskReceipt,
  flight: ScoutFlightRecord | null,
): ScoutAskReceipt["ids"] {
  if (!flight) return receipt.ids;
  return {
    ...receipt.ids,
    ...(flight.targetAgentId ? { targetAgentId: flight.targetAgentId } : {}),
    ...(flight.invocationId ? { invocationId: flight.invocationId } : {}),
    ...(flight.id ? { flightId: flight.id } : {}),
  };
}

function isLikelyTransportError(error: unknown): boolean {
  if (error instanceof ScoutBrokerHttpError || error instanceof SpineError) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "TypeError" || error.name === "AbortError") return true;
  const rawCode = (error as { code?: unknown }).code;
  const code = typeof rawCode === "string" ? rawCode : "";
  if (
    code.startsWith("UND_ERR_")
    || code === "ECONNREFUSED"
    || code === "ECONNRESET"
    || code === "ETIMEDOUT"
    || code === "ENOTFOUND"
    || code === "EHOSTUNREACH"
    || code === "EPIPE"
    || code === "EAI_AGAIN"
  ) {
    return true;
  }
  return /fetch failed|econnrefused|econnreset|etimedout|socket|network|returned 5\d\d|returned 4\d\d/i.test(error.message);
}

function buildResolvedOutcome(
  receipt: ScoutAskReceipt,
  flight: ScoutFlightRecord,
  timeoutSeconds: number,
  handedOffFromFlightId?: string,
  fallbackFailureMessage?: string,
): InlineAskWaitResult {
  const ids = mergeAcceptedIds(receipt, flight);
  const handoff = handedOffFromFlightId ? { handedOffFromFlightId } : {};

  if (flight.state === "completed") {
    const wait: ScoutAskWaitSummary = {
      status: "completed",
      timeoutSeconds,
      flightState: flight.state,
      taskOpen: false,
      ...handoff,
    };
    const reply = flight.output?.trim() ? flight.output : undefined;
    return {
      flight,
      wait,
      receipt: {
        ...receipt,
        ok: true,
        state: "completed",
        delivery: "inline",
        ...(reply ? { reply } : {}),
        ids,
        wait,
      },
    };
  }

  if (flight.state === "failed" || flight.state === "cancelled") {
    const message = flight.error || flight.summary || fallbackFailureMessage || `Flight ${flight.id} ${flight.state}.`;
    const wait: ScoutAskWaitSummary = {
      status: "terminal_failure",
      timeoutSeconds,
      flightState: flight.state,
      taskOpen: false,
      ...handoff,
      error: message,
    };
    return {
      flight,
      wait,
      receipt: {
        ...receipt,
        ok: false,
        state: "failed",
        delivery: "inline",
        ids,
        wait,
        error: {
          code: "flight_failed",
          message,
          reason: flight.state,
          ...(readPeerRejection(flight.metadata) ? classifyFailedFlightOrigin(flight) : {}),
        },
      },
    };
  }

  const wait: ScoutAskWaitSummary = {
    status: "acknowledged",
    timeoutSeconds,
    flightState: flight.state,
    taskOpen: true,
    ...handoff,
  };
  return {
    flight,
    wait,
    receipt: {
      ...receipt,
      ok: true,
      state: "queued",
      delivery: "inline",
      ids,
      wait,
    },
  };
}

function buildTimedOutOutcome(
  receipt: ScoutAskReceipt,
  flight: ScoutFlightRecord | null,
  timeoutSeconds: number,
  handedOffFromFlightId?: string,
): InlineAskWaitResult {
  const wait: ScoutAskWaitSummary = {
    status: "timed_out",
    timeoutSeconds,
    flightState: flight?.state ?? "queued",
    taskOpen: true,
    ...(handedOffFromFlightId ? { handedOffFromFlightId } : {}),
  };
  return {
    flight,
    wait,
    receipt: {
      ...receipt,
      ok: true,
      state: "queued",
      delivery: "inline",
      ids: mergeAcceptedIds(receipt, flight),
      wait,
    },
  };
}

function buildTransportErrorOutcome(
  receipt: ScoutAskReceipt,
  flight: ScoutFlightRecord | null,
  timeoutSeconds: number,
  message: string,
  options: {
    handedOffFromFlightId?: string;
    reason?: string;
  } = {},
): InlineAskWaitResult {
  const wait: ScoutAskWaitSummary = {
    status: "transport_error",
    timeoutSeconds,
    ...(flight?.state ? { flightState: flight.state } : {}),
    taskOpen: true,
    ...(options.handedOffFromFlightId ? { handedOffFromFlightId: options.handedOffFromFlightId } : {}),
    error: message,
  };
  return {
    flight,
    wait,
    receipt: {
      ...receipt,
      ok: false,
      state: "queued",
      delivery: "inline",
      ids: mergeAcceptedIds(receipt, flight),
      wait,
      error: {
        code: "wait_transport_failed",
        message,
        ...(options.reason ? { reason: options.reason } : {}),
      },
    },
  };
}

async function readLatestFlightBestEffort(
  getFlight: InlineAskFlightReader,
  brokerUrl: string,
  candidates: Array<string | undefined>,
): Promise<{ flight: ScoutFlightRecord | null; error: unknown }> {
  const seen = new Set<string>();
  let lastError: unknown = null;
  for (const id of candidates) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    try {
      const flight = await getFlight(brokerUrl, id);
      if (flight) return { flight, error: null };
    } catch (error) {
      lastError = error;
    }
  }
  return { flight: null, error: lastError };
}

/**
 * Bounded inline wait shared by CLI and MCP asks.
 * Always enforces a finite default and maximum wait budget, follows peer
 * handoffs via the invocation handle, and distinguishes timeout, terminal
 * failure, and transport failure without undoing ask acceptance.
 */
export async function waitInlineForAskReceipt(input: {
  receipt: ScoutAskReceipt;
  brokerUrl: string;
  timeoutSeconds?: number;
  waitUntil?: "acknowledged" | "completed";
  waitForFlight: InlineAskFlightWaiter;
  getFlight: InlineAskFlightReader;
  onUpdate?: (flight: ScoutFlightRecord, detail: string) => void;
}): Promise<InlineAskWaitResult> {
  const originalFlightId = input.receipt.ids.flightId;
  if (!originalFlightId) {
    throw new Error("Accepted task returned no flight id; cannot wait inline.");
  }

  const invocationId = input.receipt.ids.invocationId;
  const timeoutSeconds = resolveInlineAskTimeoutSeconds(input.timeoutSeconds);
  const waitUntil = input.waitUntil ?? "completed";
  let handedOffFromFlightId: string | undefined;

  try {
    const flight = await input.waitForFlight(
      input.brokerUrl,
      originalFlightId,
      {
        timeoutSeconds,
        ...(invocationId ? { invocationId } : {}),
        waitUntil,
        onHandoff: (event) => {
          handedOffFromFlightId ??= event.fromFlightId;
        },
        ...(input.onUpdate ? { onUpdate: input.onUpdate } : {}),
      },
    );
    const handoffFrom = handedOffFromFlightId
      ?? (flight.id && flight.id !== originalFlightId ? originalFlightId : undefined);
    return buildResolvedOutcome(input.receipt, flight, timeoutSeconds, handoffFrom);
  } catch (error) {
    if (error instanceof ScoutFlightWaitError) {
      const handoffFrom = handedOffFromFlightId
        ?? error.handedOffFromFlightId
        ?? (error.flight && error.flight.id !== originalFlightId ? originalFlightId : undefined);

      if (error.kind === "timeout") {
        let latest = error.flight;
        if (!latest) {
          latest = (await readLatestFlightBestEffort(input.getFlight, input.brokerUrl, [
            error.invocationId,
            error.flightId,
            invocationId,
            originalFlightId,
          ])).flight;
        }
        if (latest && flightSettlesAsk(latest)) {
          return buildResolvedOutcome(input.receipt, latest, timeoutSeconds, handoffFrom);
        }
        return buildTimedOutOutcome(input.receipt, latest, timeoutSeconds, handoffFrom);
      }

      if (error.kind === "terminal_failure") {
        if (error.flight) {
          return buildResolvedOutcome(input.receipt, error.flight, timeoutSeconds, handoffFrom, error.message);
        }
        const wait: ScoutAskWaitSummary = {
          status: "terminal_failure",
          timeoutSeconds,
          flightState: "failed",
          taskOpen: false,
          ...(handoffFrom ? { handedOffFromFlightId: handoffFrom } : {}),
          error: error.message,
        };
        return {
          flight: null,
          wait,
          receipt: {
            ...input.receipt,
            ok: false,
            state: "failed",
            delivery: "inline",
            wait,
            error: {
              code: "flight_failed",
              message: error.message,
              reason: "failed",
            },
          },
        };
      }

      return buildTransportErrorOutcome(input.receipt, null, timeoutSeconds, error.message, {
        handedOffFromFlightId: handoffFrom,
        reason: "flight_unavailable",
      });
    }

    if (isScoutFlightWaitTimeoutError(error)) {
      const { flight: latest } = await readLatestFlightBestEffort(input.getFlight, input.brokerUrl, [
        invocationId,
        originalFlightId,
      ]);
      const handoffFrom = handedOffFromFlightId
        ?? (latest && latest.id !== originalFlightId ? originalFlightId : undefined);
      if (latest && flightSettlesAsk(latest)) {
        return buildResolvedOutcome(input.receipt, latest, timeoutSeconds, handoffFrom);
      }
      return buildTimedOutOutcome(input.receipt, latest, timeoutSeconds, handoffFrom);
    }

    const message = error instanceof Error ? error.message : String(error);
    if (isLikelyTransportError(error)) {
      const httpStatus = error instanceof ScoutBrokerHttpError
        ? error.status
        : (error instanceof SpineError ? error.status : undefined);
      return buildTransportErrorOutcome(input.receipt, null, timeoutSeconds, message, {
        handedOffFromFlightId,
        reason: typeof httpStatus === "number" ? `http_${httpStatus}` : undefined,
      });
    }

    // Fallback for custom or mocked waiters throwing a plain Error: check the
    // broker's latest flight state before classifying as terminal vs transport.
    const { flight: latest, error: lookupError } = await readLatestFlightBestEffort(
      input.getFlight,
      input.brokerUrl,
      [invocationId, originalFlightId],
    );
    const handoffFrom = handedOffFromFlightId
      ?? (latest && latest.id !== originalFlightId ? originalFlightId : undefined);

    if (latest) {
      if (flightSettlesAsk(latest)) {
        return buildResolvedOutcome(input.receipt, latest, timeoutSeconds, handoffFrom, message);
      }
      return buildTransportErrorOutcome(input.receipt, latest, timeoutSeconds, message, {
        handedOffFromFlightId: handoffFrom,
      });
    }

    if (lookupError) {
      return buildTransportErrorOutcome(input.receipt, null, timeoutSeconds, message, {
        handedOffFromFlightId: handoffFrom,
      });
    }

    const wait: ScoutAskWaitSummary = {
      status: "terminal_failure",
      timeoutSeconds,
      flightState: "failed",
      taskOpen: false,
      ...(handoffFrom ? { handedOffFromFlightId: handoffFrom } : {}),
      error: message,
    };
    return {
      flight: null,
      wait,
      receipt: {
        ...input.receipt,
        ok: false,
        state: "failed",
        delivery: "inline",
        wait,
        error: {
          code: "flight_failed",
          message,
          reason: "failed",
        },
      },
    };
  }
}

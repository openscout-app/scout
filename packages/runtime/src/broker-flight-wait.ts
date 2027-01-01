import { setTimeout as delay } from "node:timers/promises";

import {
  scoutBrokerInvocationPath,
  scoutBrokerInvocationStreamPath,
  supersedingFlightId,
  type ControlEvent,
} from "@openscout/protocol";

import {
  ScoutBrokerHttpError,
  maybeReadJsonFromActiveScoutBrokerService,
  openScoutBrokerEventStream,
  requestScoutBrokerJson,
} from "./broker-api.js";
import { resolveBrokerSocketPathForBaseUrl } from "./broker-socket-path.js";

export type BrokerFlightWaitRecord = {
  id: string;
  invocationId: string;
  requesterId: string;
  targetAgentId: string;
  state: string;
  summary?: string;
  output?: string;
  error?: string;
  startedAt?: number;
  completedAt?: number;
  labels?: string[];
  metadata?: Record<string, unknown>;
};

export type BrokerInvocationWaitSnapshot<TFlight extends BrokerFlightWaitRecord = BrokerFlightWaitRecord> = {
  invocationId: string;
  invocation?: unknown;
  flight: TFlight | null;
  deliveries?: unknown[];
  dispatches?: unknown[];
};

export type ScoutFlightWaitErrorKind =
  | "timeout"
  | "terminal_failure"
  | "unavailable";

export type ScoutFlightHandoffEvent<TFlight extends BrokerFlightWaitRecord = BrokerFlightWaitRecord> = {
  invocationId: string;
  fromFlightId: string;
  toFlightId: string;
  flight: TFlight;
};

export class ScoutFlightWaitError<
  TFlight extends BrokerFlightWaitRecord = BrokerFlightWaitRecord,
> extends Error {
  readonly kind: ScoutFlightWaitErrorKind;
  readonly flightId: string;
  readonly originalFlightId: string;
  readonly invocationId?: string;
  readonly flight: TFlight | null;
  readonly handedOffFromFlightId?: string;

  constructor(input: {
    kind: ScoutFlightWaitErrorKind;
    message: string;
    flightId: string;
    originalFlightId: string;
    invocationId?: string;
    flight?: TFlight | null;
    handedOffFromFlightId?: string;
  }) {
    super(input.message);
    this.name = "ScoutFlightWaitError";
    this.kind = input.kind;
    this.flightId = input.flightId;
    this.originalFlightId = input.originalFlightId;
    this.invocationId = input.invocationId;
    this.flight = input.flight ?? null;
    this.handedOffFromFlightId = input.handedOffFromFlightId;
  }
}

export function isScoutFlightWaitTimeoutError(error: unknown): boolean {
  if (error instanceof ScoutFlightWaitError) {
    return error.kind === "timeout";
  }
  return error instanceof Error && error.message.includes("Timed out waiting for flight");
}

export type WaitForBrokerFlightOptions<
  TFlight extends BrokerFlightWaitRecord = BrokerFlightWaitRecord,
> = {
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  invocationId?: string;
  /**
   * When true, always poll `/v1/flights/:flightId` and require an exact
   * flight ID match instead of following invocation peer handoffs.
   * Defaults to false so task waits follow the invocation's current flight.
   */
  exactFlight?: boolean;
  waitUntil?: "acknowledged" | "waiting" | "completed";
  /**
   * When true, return immediately if the flight transitions to `state === "waiting"`
   * (e.g. blocked on a permission prompt, auth/login gate, or operator question)
   * so the caller can facilitate resolution instead of timing out.
   */
  returnOnWaiting?: boolean;
  /**
   * Prefer `/v1/invocations/:id/stream` SSE when an invocation ID is known,
   * falling back automatically to polling on 404/405/non-SSE or stream EOF.
   * Defaults to true.
   */
  useStream?: boolean;
  /**
   * Optional offline/durable fallback invoked when `/v1/flights/:flightId`
   * returns 404 (for example, local SQLite lookup for rotated flights).
   */
  fallbackLoadFlight?: (flightId: string) => Promise<TFlight | null> | TFlight | null;
  onHandoff?: (event: ScoutFlightHandoffEvent<TFlight>) => void;
  onUpdate?: (flight: TFlight, detail: string) => void;
};

export async function readBrokerJson<T>(
  baseUrl: string,
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const direct = await raceWithSignal(
    maybeReadJsonFromActiveScoutBrokerService<T>(baseUrl, path),
    signal,
  );
  signal?.throwIfAborted();
  if (direct.handled) {
    return direct.value;
  }
  return requestScoutBrokerJson<T>(baseUrl, path, {
    signal,
    socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
  });
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error("Operation aborted"), { name: "AbortError" }),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error("Operation aborted"), { name: "AbortError" }),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function loadBrokerFlightRecord<
  TFlight extends BrokerFlightWaitRecord = BrokerFlightWaitRecord,
>(
  baseUrl: string,
  flightId: string,
  options: {
    signal?: AbortSignal;
    fallbackLoadFlight?: (flightId: string) => Promise<TFlight | null> | TFlight | null;
  } = {},
): Promise<TFlight | null> {
  try {
    const result = await readBrokerJson<{ flight?: TFlight | null }>(
      baseUrl,
      `/v1/flights/${encodeURIComponent(flightId)}`,
      options.signal,
    );
    if (result?.flight && result.flight.id === flightId) {
      return result.flight;
    }
  } catch (error) {
    if (!(error instanceof ScoutBrokerHttpError && error.status === 404)) {
      throw error;
    }
  }
  if (options.fallbackLoadFlight) {
    options.signal?.throwIfAborted();
    const fallback = await raceWithSignal(
      Promise.resolve(options.fallbackLoadFlight(flightId)),
      options.signal,
    );
    options.signal?.throwIfAborted();
    if (fallback && fallback.id === flightId) {
      return fallback;
    }
  }
  return null;
}

export async function loadBrokerInvocationFlight<
  TFlight extends BrokerFlightWaitRecord = BrokerFlightWaitRecord,
>(
  baseUrl: string,
  invocationId: string,
  signal?: AbortSignal,
): Promise<TFlight | null> {
  try {
    const snapshot = await readBrokerJson<BrokerInvocationWaitSnapshot<TFlight>>(
      baseUrl,
      scoutBrokerInvocationPath(invocationId),
      signal,
    );
    return snapshot?.flight ?? null;
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

function isAcknowledgedFlightState(state: string | null | undefined): boolean {
  return state === "running" || state === "waiting" || state === "completed";
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

type ParsedSseFlightBlock<TFlight extends BrokerFlightWaitRecord> =
  | { kind: "none" }
  | { kind: "snapshot"; invocationPresent: boolean; flight: TFlight | null }
  | { kind: "flight"; flight: TFlight };

function parseFlightFromSseBlock<TFlight extends BrokerFlightWaitRecord>(
  block: string,
  expectedInvocationId: string,
): ParsedSseFlightBlock<TFlight> {
  const trimmed = block.trim();
  if (!trimmed || trimmed.startsWith(":")) {
    return { kind: "none" };
  }
  let eventName = "";
  const dataLines: string[] = [];
  for (const rawLine of trimmed.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("event:")) {
      eventName = line.slice("event:".length).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trim());
    }
  }
  if (dataLines.length === 0) {
    return { kind: "none" };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(dataLines.join("\n"));
  } catch {
    return { kind: "none" };
  }

  if (eventName === "snapshot") {
    const snapshot = payload as Partial<BrokerInvocationWaitSnapshot<TFlight>>;
    const flight = snapshot.flight ?? null;
    if (flight && (!flight.invocationId || flight.invocationId === expectedInvocationId)) {
      return { kind: "snapshot", invocationPresent: Boolean(snapshot.invocation), flight };
    }
    return { kind: "snapshot", invocationPresent: Boolean(snapshot.invocation), flight: null };
  }

  const event = payload as Partial<ControlEvent>;
  if (event.kind === "flight.updated") {
    const flight = (event as Extract<ControlEvent, { kind: "flight.updated" }>).payload?.flight as TFlight | undefined;
    if (flight && (!flight.invocationId || flight.invocationId === expectedInvocationId)) {
      return { kind: "flight", flight };
    }
  }
  return { kind: "none" };
}

async function readShortBody(stream: ReadableStream<Uint8Array> | null, maxBytes = 2048): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
  } catch {
    // Ignore body read failures while surfacing HTTP status.
  } finally {
    void reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function computeBackoffMs(
  basePollIntervalMs: number,
  explicitPollInterval: boolean,
  attempt: number,
): number {
  if (explicitPollInterval) {
    return basePollIntervalMs;
  }
  const stepped = Math.min(basePollIntervalMs, 200 * Math.pow(1.6, Math.min(attempt, 4)));
  const jitter = 0.85 + Math.random() * 0.3;
  return Math.max(25, Math.round(stepped * jitter));
}

function createLinkedSignal(
  externalSignal: AbortSignal | undefined,
  remainingMs: number | null,
): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let didTimeout = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  if (remainingMs !== null && !controller.signal.aborted) {
    timer = setTimeout(() => {
      didTimeout = true;
      controller.abort(Object.assign(new Error("Broker wait deadline exceeded"), { name: "TimeoutError" }));
    }, Math.max(remainingMs, 1));
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

export async function waitForBrokerFlight<
  TFlight extends BrokerFlightWaitRecord = BrokerFlightWaitRecord,
>(
  baseUrl: string,
  flightId: string,
  options: WaitForBrokerFlightOptions<TFlight> = {},
): Promise<TFlight> {
  const exactFlight = options.exactFlight === true;
  const explicitPollInterval =
    typeof options.pollIntervalMs === "number"
    && Number.isFinite(options.pollIntervalMs)
    && options.pollIntervalMs > 0;
  const pollIntervalMs = explicitPollInterval ? options.pollIntervalMs! : 1000;
  const deadline =
    typeof options.timeoutSeconds === "number"
    && Number.isFinite(options.timeoutSeconds)
    && options.timeoutSeconds > 0
      ? performance.now() + options.timeoutSeconds * 1000
      : null;

  const remainingMs = (): number | null => (
    deadline === null ? null : Math.max(deadline - performance.now(), 0)
  );
  const deadlineReached = (): boolean => deadline !== null && performance.now() >= deadline;

  const startedWithInvocationId = !exactFlight && flightId.startsWith("inv-");
  let invocationId = exactFlight
    ? undefined
    : (options.invocationId || (startedWithInvocationId ? flightId : undefined));
  let currentFlightId = startedWithInvocationId ? "" : flightId;
  let handedOffFromFlightId: string | undefined;
  let lastFlight: TFlight | null = null;
  let lastFlightId = "";
  let lastState = "";
  let lastSummary = "";
  let streamSupported = options.useStream !== false && !exactFlight;
  let fallbackAttempt = 0;

  const makeTimeoutError = (): ScoutFlightWaitError<TFlight> => {
    const reportedFlightId = lastFlight?.id || currentFlightId || flightId;
    return new ScoutFlightWaitError<TFlight>({
      kind: "timeout",
      message: `Timed out waiting for flight ${reportedFlightId}.`,
      flightId: reportedFlightId,
      originalFlightId: flightId,
      invocationId: lastFlight?.invocationId || invocationId,
      flight: lastFlight,
      handedOffFromFlightId,
    });
  };

  const makeUnavailableError = (): ScoutFlightWaitError<TFlight> => {
    const missingId = currentFlightId || flightId;
    return new ScoutFlightWaitError<TFlight>({
      kind: "unavailable",
      message: `Flight ${missingId} is no longer available.`,
      flightId: missingId,
      originalFlightId: flightId,
      invocationId,
      flight: null,
      handedOffFromFlightId,
    });
  };

  const evaluateFlight = (flight: TFlight): TFlight | null => {
    lastFlight = flight;
    if (!exactFlight && flight.invocationId) {
      invocationId = flight.invocationId;
    }

    let handoffFrom: string | null = null;
    if (!exactFlight) {
      if (!currentFlightId) {
        currentFlightId = flight.id;
      } else if (flight.id !== currentFlightId) {
        handoffFrom = currentFlightId;
        currentFlightId = flight.id;
        handedOffFromFlightId ??= handoffFrom;
        if (invocationId) {
          options.onHandoff?.({
            invocationId,
            fromFlightId: handoffFrom,
            toFlightId: flight.id,
            flight,
          });
        }
      }
    }

    if (
      flight.id !== lastFlightId
      || flight.state !== lastState
      || (flight.summary ?? "") !== lastSummary
    ) {
      const baseDetail = [flight.state, flight.summary].filter(Boolean).join(" - ");
      const detail = handoffFrom
        ? `handoff ${handoffFrom} -> ${flight.id}${baseDetail ? ` (${baseDetail})` : ""}`
        : baseDetail;
      if (detail) {
        options.onUpdate?.(flight, detail);
      }
      lastFlightId = flight.id;
      lastState = flight.state;
      lastSummary = flight.summary ?? "";
    }

    if (options.waitUntil === "acknowledged" && isAcknowledgedFlightState(flight.state)) {
      return flight;
    }
    if ((options.returnOnWaiting || options.waitUntil === "waiting") && flight.state === "waiting") {
      return flight;
    }
    if (flight.state === "completed") {
      return flight;
    }
    if (flight.state === "failed" || flight.state === "cancelled") {
      throw new ScoutFlightWaitError<TFlight>({
        kind: "terminal_failure",
        message: flight.error || flight.summary || `Flight ${flight.id} failed.`,
        flightId: flight.id,
        originalFlightId: flightId,
        invocationId: flight.invocationId || invocationId,
        flight,
        handedOffFromFlightId,
      });
    }
    return null;
  };

  const reconcileSupersededFlight = async (
    candidate: TFlight,
    targetInvocationId: string | undefined,
    signal: AbortSignal,
  ): Promise<TFlight | null> => {
    if (exactFlight || !supersedingFlightId(candidate)) {
      return candidate;
    }
    const resolvedInvocationId = targetInvocationId || candidate.invocationId;
    if (!resolvedInvocationId) {
      return null;
    }
    const authoritative = await loadBrokerInvocationFlight<TFlight>(
      baseUrl,
      resolvedInvocationId,
      signal,
    );
    if (
      authoritative
      && (!authoritative.invocationId || authoritative.invocationId === resolvedInvocationId)
      && authoritative.id !== candidate.id
      && !supersedingFlightId(authoritative)
    ) {
      return authoritative;
    }
    // Never terminate or hand back to a cancelled superseded placeholder;
    // keep waiting for the replacement flight to become authoritative.
    return null;
  };

  const watchInvocationStream = async (
    targetInvocationId: string,
  ): Promise<{ result: TFlight | null; supported: boolean; sawSnapshotWithoutFlight: boolean }> => {
    options.signal?.throwIfAborted();
    const budget = remainingMs();
    if (budget !== null && budget <= 0) {
      throw makeTimeoutError();
    }

    const streamPath = scoutBrokerInvocationStreamPath(targetInvocationId);
    const linked = createLinkedSignal(options.signal, budget);
    let streamResponse: Awaited<ReturnType<typeof openScoutBrokerEventStream>> | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let sawSnapshotWithoutFlight = false;

    try {
      streamResponse = await openScoutBrokerEventStream(baseUrl, streamPath, {
        signal: linked.signal,
        socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
      });

      if (
        streamResponse.status === 404
        || streamResponse.status === 405
        || streamResponse.status === 501
      ) {
        return { result: null, supported: false, sawSnapshotWithoutFlight: false };
      }

      if (!streamResponse.ok) {
        const bodyText = await readShortBody(streamResponse.body);
        let code: string | undefined;
        try {
          const parsed = JSON.parse(bodyText) as { error?: unknown };
          if (typeof parsed?.error === "string") {
            code = parsed.error;
          }
        } catch {
          // Non-JSON error body.
        }
        throw new ScoutBrokerHttpError(streamResponse.status, streamPath, bodyText, code);
      }

      if (
        !streamResponse.body
        || !streamResponse.contentType.toLowerCase().includes("text/event-stream")
      ) {
        return { result: null, supported: false, sawSnapshotWithoutFlight: false };
      }

      reader = streamResponse.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          return { result: null, supported: true, sawSnapshotWithoutFlight };
        }
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
        while (true) {
          const delimiterIndex = buffer.indexOf("\n\n");
          if (delimiterIndex === -1) break;
          const block = buffer.slice(0, delimiterIndex);
          buffer = buffer.slice(delimiterIndex + 2);
          const parsed = parseFlightFromSseBlock<TFlight>(block, targetInvocationId);
          if (parsed.kind === "none") continue;
          if (parsed.kind === "snapshot" && !parsed.flight) {
            if (!parsed.invocationPresent) {
              throw makeUnavailableError();
            }
            sawSnapshotWithoutFlight = true;
            continue;
          }
          sawSnapshotWithoutFlight = false;
          const authoritative = await reconcileSupersededFlight(
            parsed.flight!,
            targetInvocationId,
            linked.signal,
          );
          if (!authoritative) {
            continue;
          }
          options.signal?.throwIfAborted();
          if (deadlineReached()) {
            throw makeTimeoutError();
          }
          const settled = evaluateFlight(authoritative);
          options.signal?.throwIfAborted();
          if (settled) {
            return { result: settled, supported: true, sawSnapshotWithoutFlight: false };
          }
        }
      }
    } catch (error) {
      if (error instanceof ScoutFlightWaitError) {
        throw error;
      }
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : error;
      }
      if (linked.timedOut() || deadlineReached()) {
        throw makeTimeoutError();
      }
      if (error instanceof ScoutBrokerHttpError) {
        throw error;
      }
      if (isAbortError(error)) {
        throw makeTimeoutError();
      }
      // Transient drop on an established SSE stream stays stream-eligible;
      // a pre-handshake failure falls back to polling for the remainder of the wait.
      return { result: null, supported: streamResponse !== null, sawSnapshotWithoutFlight: false };
    } finally {
      if (reader) {
        void reader.cancel().catch(() => {});
        try {
          reader.releaseLock();
        } catch {
          // Reader already released.
        }
      }
      streamResponse?.close();
      linked.cleanup();
    }
  };

  const withBudgetSignal = async <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    options.signal?.throwIfAborted();
    const budget = remainingMs();
    if (budget !== null && budget <= 0) {
      throw makeTimeoutError();
    }
    const linked = createLinkedSignal(options.signal, budget);
    try {
      return await fn(linked.signal);
    } catch (error) {
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error ? options.signal.reason : error;
      }
      if (linked.timedOut() || (isAbortError(error) && deadlineReached())) {
        throw makeTimeoutError();
      }
      throw error;
    } finally {
      linked.cleanup();
    }
  };

  while (true) {
    options.signal?.throwIfAborted();

    if (streamSupported && invocationId) {
      const streamed = await watchInvocationStream(invocationId);
      if (streamed.result) {
        return streamed.result;
      }
      if (!streamed.supported) {
        streamSupported = false;
      } else {
        // Stream ended with EOF or dropped before terminal state — reconcile via
        // authoritative JSON fetch before deciding whether to retry.
        options.signal?.throwIfAborted();
        if (deadlineReached()) {
          throw makeTimeoutError();
        }
        const reconciled = await withBudgetSignal((signal) =>
          loadBrokerInvocationFlight<TFlight>(baseUrl, invocationId!, signal),
        );
        if (!reconciled || (reconciled.invocationId && reconciled.invocationId !== invocationId)) {
          throw makeUnavailableError();
        }
        options.signal?.throwIfAborted();
        if (deadlineReached()) {
          throw makeTimeoutError();
        }
        const authoritative = await withBudgetSignal((signal) =>
          reconcileSupersededFlight(reconciled, invocationId, signal),
        );
        if (authoritative) {
          const settled = evaluateFlight(authoritative);
          options.signal?.throwIfAborted();
          if (settled) {
            return settled;
          }
        }
        if (deadlineReached()) {
          throw makeTimeoutError();
        }
        const sleepMs = computeBackoffMs(pollIntervalMs, explicitPollInterval, fallbackAttempt);
        fallbackAttempt += 1;
        const budget = remainingMs();
        const waitMs = budget === null ? sleepMs : Math.min(sleepMs, Math.max(budget, 1));
        await delay(waitMs, undefined, { signal: options.signal });
        continue;
      }
    }

    let flight: TFlight | null;
    if (exactFlight) {
      flight = await withBudgetSignal((signal) =>
        loadBrokerFlightRecord<TFlight>(baseUrl, flightId, {
          signal,
          fallbackLoadFlight: options.fallbackLoadFlight,
        }),
      );
      if (!flight || flight.id !== flightId) {
        throw makeUnavailableError();
      }
    } else if (invocationId) {
      flight = await withBudgetSignal((signal) =>
        loadBrokerInvocationFlight<TFlight>(baseUrl, invocationId!, signal),
      );
      if (!flight || (flight.invocationId && flight.invocationId !== invocationId)) {
        throw makeUnavailableError();
      }
    } else {
      // Resolve the invocation once; subsequent waits follow `/v1/invocations/:id(/stream)`
      // so we neither pull the full registry nor reject peer handoffs.
      flight = await withBudgetSignal((signal) =>
        loadBrokerFlightRecord<TFlight>(baseUrl, flightId, {
          signal,
          fallbackLoadFlight: options.fallbackLoadFlight,
        }),
      );
      if (!flight || flight.id !== flightId) {
        throw makeUnavailableError();
      }
      if (flight.invocationId) {
        invocationId = flight.invocationId;
        if (supersedingFlightId(flight)) {
          const current = await withBudgetSignal((signal) =>
            loadBrokerInvocationFlight<TFlight>(baseUrl, invocationId!, signal),
          );
          if (current && (!current.invocationId || current.invocationId === invocationId)) {
            flight = current;
          }
        }
      }
    }

    options.signal?.throwIfAborted();
    if (deadlineReached()) {
      throw makeTimeoutError();
    }
    const authoritativeFlight = !exactFlight && supersedingFlightId(flight)
      ? await withBudgetSignal((signal) => reconcileSupersededFlight(flight!, invocationId, signal))
      : flight;
    if (authoritativeFlight) {
      const settled = evaluateFlight(authoritativeFlight);
      options.signal?.throwIfAborted();
      if (settled) {
        return settled;
      }
    }
    if (deadlineReached()) {
      throw makeTimeoutError();
    }

    // If we just resolved `invocationId` from an initial `/v1/flights/:id` read
    // and SSE streaming is still eligible, attach to the invocation stream
    // immediately without burning a full poll interval first.
    if (streamSupported && invocationId) {
      continue;
    }

    const sleepMs = computeBackoffMs(pollIntervalMs, explicitPollInterval, fallbackAttempt);
    fallbackAttempt += 1;
    const budget = remainingMs();
    const waitMs = budget === null ? sleepMs : Math.min(sleepMs, Math.max(budget, 1));
    await delay(waitMs, undefined, { signal: options.signal });
  }
}

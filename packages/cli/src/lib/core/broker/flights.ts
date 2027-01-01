import {
  flightSessionTrace,
  flightSettlesAsk,
  supersedingFlightId,
  type ControlEvent,
  type MessageRecord,
  type ScoutDispatchRecord,
} from "@openscout/protocol";
import {
  isScoutFlightWaitTimeoutError,
  openScoutBrokerEventStream,
  ScoutBrokerHttpError,
  ScoutFlightWaitError,
  type ScoutFlightHandoffEvent,
  type ScoutFlightWaitErrorKind,
} from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";

import {
  scoutBrokerInvocationLifecyclePath,
  scoutBrokerInvocationStreamPath,
} from "./paths.ts";
import {
  createCliSpineClient,
  loadSpineScopedContext,
  loadSpineTargetedWorkSnapshot,
  waitForSpineFlight,
} from "./spine-client.ts";
import {
  brokerPostJson,
  brokerReadJson,
  loadScoutInvocationSnapshot,
  type ScoutBrokerInvocationRecord,
  type ScoutFlightRecord,
  type ScoutInvocationSnapshot,
} from "./transport.ts";

export {
  isScoutFlightWaitTimeoutError,
  ScoutFlightWaitError,
  type ScoutFlightHandoffEvent,
  type ScoutFlightWaitErrorKind,
};

export type ScoutInvocationLifecycleRecord = {
  invocationId: string;
  flightId?: string;
  targetAgentId?: string;
  state?: string;
  startedAt?: number;
  completedAt?: number;
};

export type ScoutWaitResolution =
  | {
      found: true;
      input: string;
      kind: "invocation" | "flight" | "message" | "ref" | "session";
      invocationId: string;
      flightId: string | null;
      messageId: string | null;
      bindingRef: string | null;
    }
  | {
      found: false;
      input: string;
      candidates: string[];
    };

export type CancelScoutFlightResult =
  | {
      ok: true;
      flightId: string;
      state: "cancelled" | "completed" | "failed";
      interrupted?: boolean;
      method?: string | null;
      transport?: string | null;
      detail?: string;
      remoteForwarded?: boolean;
    }
  | {
      ok: false;
      flightId: string;
      code: "already_started" | "not_found" | "remote_unreachable" | "unconfirmed";
      detail: string;
    };

export type SteerScoutFlightResult =
  | {
      ok: true;
      steered: true;
      flightId: string;
      method: string | null;
      transport: string | null;
      detail?: string;
      remoteForwarded?: boolean;
    }
  | {
      ok: false;
      steered: false;
      flightId: string;
      code: string;
      method: string | null;
      transport: string | null;
      reason?: string;
      detail: string;
      /** When the turn takes no input: the prompt that holds it, and the commands that queue or replace it. */
      recovery?: Record<string, unknown>;
    };

export type InterruptScoutSessionResult =
  | {
      ok: true;
      interrupted: boolean;
      sessionId: string;
      nodeId?: string;
      method: string | null;
      transport: string | null;
      cancelledFlightId?: string;
      reason?: string;
      detail?: string;
      remoteForwarded?: boolean;
    }
  | {
      ok: false;
      interrupted: false;
      sessionId: string;
      nodeId?: string;
      code: string;
      method: string | null;
      transport: string | null;
      reason?: string;
      detail: string;
    };

export type SteerScoutSessionResult =
  | {
      ok: true;
      steered: true;
      sessionId: string;
      nodeId?: string;
      method: string | null;
      transport: string | null;
      detail?: string;
      remoteForwarded?: boolean;
    }
  | {
      ok: false;
      steered: false;
      sessionId: string;
      nodeId?: string;
      code: string;
      method: string | null;
      transport: string | null;
      reason?: string;
      detail: string;
    };

const TERMINAL_FLIGHT_STATES = new Set(["completed", "failed", "cancelled"]);

function metadataString(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

async function loadBrokerFlight(
  baseUrl: string,
  flightId: string,
  signal?: AbortSignal,
): Promise<ScoutFlightRecord | null> {
  // A flight lookup must not materialize unrelated message bodies and outputs.
  // This exact canonical read also survives eviction from the runtime hot set.
  try {
    const result = await brokerReadJson<{ flight: ScoutFlightRecord }>(
      baseUrl, `/v1/flights/${encodeURIComponent(flightId)}`, signal,
    );
    return result.flight?.id === flightId ? result.flight : null;
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError && error.status === 404) return null;
    throw error;
  }
}

export async function loadScoutFlight(
  baseUrl: string,
  flightId: string,
): Promise<ScoutFlightRecord | null> {
  const flight = await loadBrokerFlight(baseUrl, flightId);
  if (flight || !flightId.startsWith("inv-")) return flight;
  // Receipts and journals name a task by its invocation id as often as by its
  // flight id. Answering "not found" for a live task's invocation id reads as
  // a lost task, so resolve the invocation to its flight.
  try {
    const snapshot = await loadScoutInvocationSnapshot(baseUrl, flightId);
    return snapshot?.flight?.invocationId === flightId ? snapshot.flight : null;
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError && error.status === 404) return null;
    throw error;
  }
}

export async function loadScoutInvocationLifecycle(
  baseUrl: string,
  invocationId: string,
): Promise<ScoutInvocationLifecycleRecord | null> {
  try {
    return await brokerReadJson<ScoutInvocationLifecycleRecord | null>(
      baseUrl,
      scoutBrokerInvocationLifecyclePath(invocationId),
    );
  } catch (error) {
    if (
      error instanceof Error
      && error.message.includes(`${scoutBrokerInvocationLifecyclePath(invocationId)} returned 404`)
    ) {
      return null;
    }
    throw error;
  }
}

export async function resolveScoutWaitReference(
  baseUrl: string,
  input: string,
): Promise<ScoutWaitResolution> {
  const original = input.trim();
  const normalized = normalizeScoutWaitRef(original);
  if (!normalized) {
    return { found: false, input: original, candidates: [] };
  }

  const client = createCliSpineClient(baseUrl);
  const targeted = await loadSpineTargetedWorkSnapshot(client, original);
  const snapshot = targeted.found
    ? targeted.snapshot
    : (await loadSpineScopedContext(client, undefined, { baseUrl })).snapshot;
  const invocations = Object.values(snapshot.invocations ?? {});
  const flights = Object.values(snapshot.flights ?? {}) as ScoutFlightRecord[];
  const messages = Object.values(snapshot.messages ?? {});

  const exactInvocation = invocations.find((invocation) => invocation.id === normalized);
  if (exactInvocation) {
    const flight = flights.find((candidate) => candidate.invocationId === exactInvocation.id);
    return buildWaitResolution({
      input: original,
      kind: "invocation",
      invocationId: exactInvocation.id,
      flightId: flight?.id ?? null,
      messageId: exactInvocation.messageId ?? null,
      bindingRef: metadataString(flight?.metadata, "bindingRef") ?? flight?.id.slice(-8) ?? null,
    });
  }

  const exactFlight = flights.find((flight) => flight.id === normalized);
  if (exactFlight) {
    return buildWaitResolution({
      input: original,
      kind: "flight",
      invocationId: exactFlight.invocationId,
      flightId: exactFlight.id,
      messageId: invocationMessageId(invocations, exactFlight.invocationId),
      bindingRef: metadataString(exactFlight.metadata, "bindingRef") ?? exactFlight.id.slice(-8),
    });
  }

  const exactMessage = messages.find((message) => message.id === normalized);
  if (exactMessage) {
    const invocationId = messageInvocationId(exactMessage)
      ?? invocations.find((invocation) => invocation.messageId === exactMessage.id)?.id
      ?? null;
    if (invocationId) {
      const flight = flights.find((candidate) => candidate.invocationId === invocationId);
      return buildWaitResolution({
        input: original,
        kind: "message",
        invocationId,
        flightId: flight?.id ?? null,
        messageId: exactMessage.id,
        bindingRef: metadataString(flight?.metadata, "bindingRef") ?? flight?.id.slice(-8) ?? null,
      });
    }
  }

  const flightMatches = flights.filter((flight) => flightReferenceMatches(flight, normalized));
  if (flightMatches.length === 1) {
    const flight = flightMatches[0]!;
    return buildWaitResolution({
      input: original,
      kind: original.trim().startsWith("ref:") ? "ref" : "flight",
      invocationId: flight.invocationId,
      flightId: flight.id,
      messageId: invocationMessageId(invocations, flight.invocationId),
      bindingRef: metadataString(flight.metadata, "bindingRef") ?? flight.id.slice(-8),
    });
  }

  const invocationMatches = invocations.filter((invocation) => invocation.id.endsWith(normalized));
  if (invocationMatches.length === 1) {
    const invocation = invocationMatches[0]!;
    const flight = flights.find((candidate) => candidate.invocationId === invocation.id);
    return buildWaitResolution({
      input: original,
      kind: "invocation",
      invocationId: invocation.id,
      flightId: flight?.id ?? null,
      messageId: invocation.messageId ?? null,
      bindingRef: metadataString(flight?.metadata, "bindingRef") ?? flight?.id.slice(-8) ?? null,
    });
  }

  const messageMatches = messages.filter((message) => message.id.endsWith(normalized));
  if (messageMatches.length === 1) {
    const message = messageMatches[0]!;
    const invocationId = messageInvocationId(message)
      ?? invocations.find((invocation) => invocation.messageId === message.id)?.id
      ?? null;
    if (invocationId) {
      const flight = flights.find((candidate) => candidate.invocationId === invocationId);
      return buildWaitResolution({
        input: original,
        kind: "message",
        invocationId,
        flightId: flight?.id ?? null,
        messageId: message.id,
        bindingRef: metadataString(flight?.metadata, "bindingRef") ?? flight?.id.slice(-8) ?? null,
      });
    }
  }

  // A harness session handle (`ask --to session-…` targets one): wait on the
  // task that session is running now, else the last one it ran.
  const sessionFlight = latestFlightForSession(flights, invocations, normalized);
  if (sessionFlight) {
    return buildWaitResolution({
      input: original,
      kind: "session",
      invocationId: sessionFlight.invocationId,
      flightId: sessionFlight.id,
      messageId: invocationMessageId(invocations, sessionFlight.invocationId),
      bindingRef: metadataString(sessionFlight.metadata, "bindingRef") ?? sessionFlight.id.slice(-8),
    });
  }

  const candidates = [
    ...flightMatches.map((flight) => flight.id),
    ...invocationMatches.map((invocation) => invocation.id),
    ...messageMatches.map((message) => message.id),
  ];
  return { found: false, input: original, candidates };
}

/** The flight a harness session is running now, else the newest one it ran. */
export function latestFlightForSession(
  flights: readonly ScoutFlightRecord[],
  invocations: readonly { id: string; execution?: { targetSessionId?: string | null } | null }[],
  sessionId: string,
): ScoutFlightRecord | null {
  if (!sessionId.startsWith("session-")) return null;
  const targetedInvocations = new Set(
    invocations.filter((invocation) => invocation.execution?.targetSessionId === sessionId).map((invocation) => invocation.id),
  );
  const ran = flights.filter((flight) => flight.targetAgentId === sessionId
    || targetedInvocations.has(flight.invocationId)
    || flightSessionTrace(flight.metadata as Parameters<typeof flightSessionTrace>[0]).some((entry) => entry.sessionId === sessionId));
  if (ran.length === 0) return null;
  const newest = (a: ScoutFlightRecord, b: ScoutFlightRecord) => flightStartedAt(b) - flightStartedAt(a);
  const open = ran.filter((flight) => !TERMINAL_FLIGHT_STATES.has(flight.state)).sort(newest);
  return open[0] ?? ran.sort(newest)[0]!;
}

function flightStartedAt(flight: ScoutFlightRecord): number {
  return flight.startedAt ?? flight.completedAt ?? 0;
}

/** More links than this is a broken record, not an ask that moved. */
const MAX_FLIGHT_REPLACEMENTS = 16;
/** How long a wait allows for the record of a named replacement to arrive. */
const REPLACEMENT_GRACE_MS = 10_000;

/**
 * Follow the recorded replacements of `flight` to the flight that carries the
 * ask. Returns `flight` itself when a link is missing, circular, or leads to
 * another ask, so the caller never reads another task's answer.
 */
async function followFlightReplacements(
  baseUrl: string,
  flight: ScoutFlightRecord,
  signal?: AbortSignal,
): Promise<ScoutFlightRecord> {
  const seen = new Set([flight.id]);
  let current = flight;
  while (true) {
    const nextId = supersedingFlightId(current);
    if (!nextId) return current;
    if (seen.has(nextId) || seen.size > MAX_FLIGHT_REPLACEMENTS) return flight;
    seen.add(nextId);
    const next = await loadBrokerFlight(baseUrl, nextId, signal);
    if (!next || next.invocationId !== flight.invocationId) return flight;
    current = next;
  }
}

/**
 * The invocation as the runtime records it now, with the flight that carries
 * the ask. The flight keeps a replacement link only when that replacement
 * can't be read.
 */
export async function loadFollowedScoutInvocation(
  baseUrl: string,
  invocationId: string,
  signal?: AbortSignal,
): Promise<ScoutInvocationSnapshot | null> {
  const snapshot = await loadScoutInvocationSnapshot(baseUrl, invocationId, signal);
  if (!snapshot?.flight) return snapshot;
  return { ...snapshot, flight: await followFlightReplacements(baseUrl, snapshot.flight, signal) };
}

/**
 * Wait for the ask, not for one flight record. An ask can move to another
 * flight while it runs. The placeholder it leaves behind is then cancelled,
 * and that cancellation is not the ask's outcome.
 */
export async function waitForScoutInvocation(
  baseUrl: string,
  invocationId: string,
  options: {
    timeoutSeconds?: number;
    replacementGraceMs?: number;
    /** When true, return immediately if the active flight transitions to `waiting` so callers can unblock it. */
    returnOnWaiting?: boolean;
    onUpdate?: (snapshot: ScoutInvocationSnapshot, detail: string) => void;
  } = {},
): Promise<ScoutInvocationSnapshot> {
  const deadline =
    typeof options.timeoutSeconds === "number" && options.timeoutSeconds > 0
      ? Date.now() + options.timeoutSeconds * 1000
      : null;
  const replacementGraceMs = options.replacementGraceMs ?? REPLACEMENT_GRACE_MS;
  const doneWaiting = (snap: ScoutInvocationSnapshot) =>
    isSettled(snap) || Boolean(options.returnOnWaiting && snap.flight?.state === "waiting");
  let latest = await loadFollowedScoutInvocation(baseUrl, invocationId);
  if (!latest) {
    throw new Error(`Invocation ${invocationId} is not available.`);
  }

  let lastDetail = "";
  let unresolvedSince: number | null = null;
  while (true) {
    if (doneWaiting(latest)) {
      return latest;
    }
    if (deadline !== null && Date.now() > deadline) {
      throw new Error(`Timed out waiting for invocation ${invocationId}.`);
    }
    const replacementId = latest.flight && supersedingFlightId(latest.flight);
    if (latest.flight && replacementId) {
      unresolvedSince ??= Date.now();
      const graceLeft = unresolvedSince + replacementGraceMs - Date.now();
      if (graceLeft <= 0) {
        throw unreadableReplacementError(latest.flight, replacementId);
      }
      const budget = deadline === null ? graceLeft : Math.min(graceLeft, deadline - Date.now() + 1);
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(1000, budget))));
      latest = await loadFollowedScoutInvocation(baseUrl, invocationId) ?? latest;
      continue;
    }
    unresolvedSince = null;
    try {
      latest = await readScoutInvocationStream(baseUrl, invocationId, latest, {
        deadline,
        returnOnWaiting: options.returnOnWaiting,
        onSnapshot(snapshot) {
          const detail = renderInvocationWaitDetail(snapshot);
          if (detail && detail !== lastDetail) {
            options.onUpdate?.(snapshot, detail);
            lastDetail = detail;
          }
        },
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`Timed out waiting for invocation ${invocationId}.`);
      }
      if (deadline !== null && Date.now() > deadline) {
        throw new Error(`Timed out waiting for invocation ${invocationId}.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      latest = await loadFollowedScoutInvocation(baseUrl, invocationId) ?? latest;
    }
  }
}

function isSettled(snapshot: ScoutInvocationSnapshot): boolean {
  return snapshot.flight !== null && flightSettlesAsk(snapshot.flight);
}

function unreadableReplacementError(
  flight: ScoutFlightRecord,
  replacementId: string,
): ScoutFlightWaitError<ScoutFlightRecord> {
  return new ScoutFlightWaitError<ScoutFlightRecord>({
    kind: "unavailable",
    message: `Flight ${flight.id} was replaced by ${replacementId}, but this runtime can't follow that record for this ask. `
      + `The outcome is unknown. Read \`scout flight get ${replacementId}\` before you send the ask again.`,
    flightId: replacementId,
    originalFlightId: flight.id,
    invocationId: flight.invocationId,
    flight,
  });
}

export async function waitForScoutFlight(
  baseUrl: string,
  flightId: string,
  options: {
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
    returnOnWaiting?: boolean;
    useStream?: boolean;
    onHandoff?: (event: ScoutFlightHandoffEvent<ScoutFlightRecord>) => void;
    onUpdate?: (flight: ScoutFlightRecord, detail: string) => void;
  } = {},
): Promise<ScoutFlightRecord> {
  const client = createCliSpineClient(baseUrl);
  return waitForSpineFlight(client, flightId, options);
}

async function readScoutInvocationStream(
  baseUrl: string,
  invocationId: string,
  initial: ScoutInvocationSnapshot,
  options: {
    deadline: number | null;
    returnOnWaiting?: boolean;
    onSnapshot: (snapshot: ScoutInvocationSnapshot) => void;
  },
): Promise<ScoutInvocationSnapshot> {
  const controller = new AbortController();
  const timeout = options.deadline === null
    ? null
    : setTimeout(() => controller.abort(), Math.max(options.deadline - Date.now(), 1));
  let latest = initial;
  let streamResponse: Awaited<ReturnType<typeof openScoutBrokerEventStream>> | null = null;

  try {
    const streamPath = scoutBrokerInvocationStreamPath(invocationId);
    streamResponse = await openScoutBrokerEventStream(baseUrl, streamPath, {
      signal: controller.signal,
      socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
    });
    if (!streamResponse.ok || !streamResponse.body) {
      throw new Error(`${streamPath} returned ${streamResponse.status}`);
    }

    const reader = streamResponse.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return latest;
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
        while (true) {
          const delimiterIndex = buffer.indexOf("\n\n");
          if (delimiterIndex === -1) break;
          const block = buffer.slice(0, delimiterIndex);
          buffer = buffer.slice(delimiterIndex + 2);
          const update = applyInvocationStreamBlock(block, latest);
          // The update is about a flight other than the one this wait follows.
          // The runtime decides which of them carries the ask now.
          latest = update === "moved"
            ? await loadFollowedScoutInvocation(baseUrl, invocationId, controller.signal) ?? latest
            : update;
          options.onSnapshot(latest);
          if (
            isSettled(latest)
            || Boolean(options.returnOnWaiting && latest.flight?.state === "waiting")
            || (latest.flight && supersedingFlightId(latest.flight))
          ) {
            controller.abort();
            return latest;
          }
        }
      }
    } finally {
      void reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // Reader already released.
      }
    }
  } finally {
    streamResponse?.close();
    if (timeout) clearTimeout(timeout);
  }
}

function applyInvocationStreamBlock(
  block: string,
  current: ScoutInvocationSnapshot,
): ScoutInvocationSnapshot | "moved" {
  const trimmed = block.trim();
  if (!trimmed || trimmed.startsWith(":")) return current;
  let eventName = "";
  const dataLines: string[] = [];
  for (const rawLine of trimmed.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("event:")) eventName = line.slice("event:".length).trim();
    if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trim());
  }
  if (dataLines.length === 0) return current;

  let payload: unknown;
  try {
    payload = JSON.parse(dataLines.join("\n"));
  } catch {
    return current;
  }

  if (eventName === "snapshot") {
    const snapshot = payload as Partial<ScoutInvocationSnapshot>;
    if (snapshot.flight && supersedingFlightId(snapshot.flight)) return "moved";
    return {
      invocationId: typeof snapshot.invocationId === "string" ? snapshot.invocationId : current.invocationId,
      invocation: snapshot.invocation ?? current.invocation,
      flight: snapshot.flight ?? current.flight,
      deliveries: Array.isArray(snapshot.deliveries) ? snapshot.deliveries : current.deliveries,
      dispatches: Array.isArray(snapshot.dispatches)
        ? snapshot.dispatches as ScoutDispatchRecord[]
        : current.dispatches,
    };
  }

  const event = payload as Partial<ControlEvent>;
  if (event.kind === "flight.updated") {
    const flight = (event as Extract<ControlEvent, { kind: "flight.updated" }>).payload?.flight;
    if (flight?.invocationId === current.invocationId) {
      const sameFlight = !current.flight || current.flight.id === flight.id;
      return sameFlight && !supersedingFlightId(flight) ? { ...current, flight } : "moved";
    }
  }
  if (event.kind === "invocation.requested") {
    const invocation = (event as Extract<ControlEvent, { kind: "invocation.requested" }>).payload?.invocation;
    if (invocation?.id === current.invocationId) {
      return { ...current, invocation };
    }
  }

  return current;
}

function renderInvocationWaitDetail(snapshot: ScoutInvocationSnapshot): string {
  const state = snapshot.flight?.state;
  const summary = snapshot.flight?.summary;
  return [state, summary].filter(Boolean).join(" - ");
}

function normalizeScoutWaitRef(value: string): string {
  return value
    .trim()
    .replace(/^ref:/, "")
    .replace(/^flight:/, "")
    .replace(/^invocation:/, "")
    .replace(/^message:/, "");
}

function buildWaitResolution(input: {
  input: string;
  kind: "invocation" | "flight" | "message" | "ref" | "session";
  invocationId: string;
  flightId: string | null;
  messageId: string | null;
  bindingRef: string | null;
}): ScoutWaitResolution {
  return { found: true, ...input };
}

function invocationMessageId(
  invocations: ScoutBrokerInvocationRecord[],
  invocationId: string,
): string | null {
  return invocations.find((invocation) => invocation.id === invocationId)?.messageId ?? null;
}

function messageInvocationId(message: MessageRecord): string | null {
  const metadata = message.metadata;
  const dispatch = metadata?.["scoutDispatch"];
  if (dispatch && typeof dispatch === "object" && !Array.isArray(dispatch)) {
    const value = (dispatch as Record<string, unknown>)["invocationId"];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const invocationId = metadata?.["invocationId"];
  return typeof invocationId === "string" && invocationId.trim() ? invocationId.trim() : null;
}

function flightReferenceMatches(flight: ScoutFlightRecord, ref: string): boolean {
  const lowerRef = ref.toLowerCase();
  const lowerId = flight.id.toLowerCase();
  const bindingRef = metadataString(flight.metadata, "bindingRef")?.toLowerCase();
  return lowerId.endsWith(lowerRef) || bindingRef === lowerRef;
}

function parseFlightCancelResult(raw: unknown, fallbackFlightId: string): CancelScoutFlightResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.flightId === "string" && record.flightId.trim() ? record.flightId : fallbackFlightId;
  if (record.ok === true && (record.state === "cancelled" || record.state === "completed" || record.state === "failed")) {
    return {
      ok: true,
      flightId: id,
      state: record.state,
      ...(typeof record.interrupted === "boolean" ? { interrupted: record.interrupted } : {}),
      ...(record.method !== undefined ? { method: typeof record.method === "string" ? record.method : null } : {}),
      ...(record.transport !== undefined ? { transport: typeof record.transport === "string" ? record.transport : null } : {}),
      ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
      ...(typeof record.remoteForwarded === "boolean" ? { remoteForwarded: record.remoteForwarded } : {}),
    };
  }
  if (
    record.ok === false
    && (record.code === "already_started"
      || record.code === "not_found"
      || record.code === "remote_unreachable"
      || record.code === "unconfirmed")
    && typeof record.detail === "string"
  ) {
    return { ok: false, flightId: id, code: record.code, detail: record.detail };
  }
  return null;
}

/**
 * Broker lifecycle guard owns cancellation; never patch the flight row locally.
 * Uses `POST /v1/flights/:id/cancel` (which cancels queued/running local flights
 * and forwards remote-owned flights to their peer broker), falling back to A2A
 * `CancelTask` on older brokers that do not implement the cancel route.
 */
export async function cancelScoutFlight(
  baseUrl: string,
  flightId: string,
  options: { reason?: string; force?: boolean } = {},
): Promise<CancelScoutFlightResult> {
  try {
    const raw = await brokerPostJson<unknown>(
      baseUrl,
      `/v1/flights/${encodeURIComponent(flightId)}/cancel`,
      {
        ...(options.reason ? { reason: options.reason } : {}),
        ...(options.force ? { force: true } : {}),
      },
    );
    const parsed = parseFlightCancelResult(raw, flightId);
    if (parsed) return parsed;
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      let body: unknown = null;
      try {
        body = JSON.parse(error.body);
      } catch {
        body = null;
      }
      const parsed = parseFlightCancelResult(body, flightId);
      if (parsed) return parsed;
      if (error.status !== 404 && error.status !== 405 && error.status !== 501) {
        throw error;
      }
    } else {
      throw error;
    }
  }

  const response = await brokerPostJson<{ result?: { status?: { state?: string } }; error?: { code?: number; message?: string } }>(baseUrl, "/a2a", {
    jsonrpc: "2.0", id: `scout-cancel:${flightId}`, method: "CancelTask", params: { id: flightId },
  });
  if (response.error?.code === -32004) return { ok: false, flightId, code: "already_started", detail: "This flight has started or is being submitted; nothing was cancelled. Wait for its result; do not send a duplicate." };
  if (response.error?.code === -32001) return { ok: false, flightId, code: "not_found", detail: "Flight not found on this broker. Check the receipt's flight id and machine." };
  const state = response.result?.status?.state;
  if (state === "TASK_STATE_CANCELED") return { ok: true, flightId, state: "cancelled" };
  if (state === "TASK_STATE_COMPLETED") return { ok: true, flightId, state: "completed" };
  if (state === "TASK_STATE_FAILED") return { ok: true, flightId, state: "failed" };
  return { ok: false, flightId, code: "unconfirmed", detail: "Cancellation was not confirmed. Read flight get before retrying; do not dispatch a duplicate." };
}

function parseBrokerErrorBody(error: ScoutBrokerHttpError): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(error.body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function steerRecoveryField(body: Record<string, unknown> | null): { recovery?: Record<string, unknown> } {
  const recovery = body?.recovery;
  return recovery && typeof recovery === "object" && !Array.isArray(recovery) ? { recovery: recovery as Record<string, unknown> } : {};
}

export async function steerScoutFlight(
  baseUrl: string,
  flightId: string,
  options: { prompt: string; requesterId?: string },
): Promise<SteerScoutFlightResult> {
  try {
    const raw = await brokerPostJson<Record<string, unknown>>(
      baseUrl,
      `/v1/flights/${encodeURIComponent(flightId)}/steer`,
      {
        prompt: options.prompt,
        ...(options.requesterId ? { requesterId: options.requesterId } : {}),
      },
    );
    if (raw?.ok === true && raw?.steered === true) {
      return {
        ok: true,
        steered: true,
        flightId: typeof raw.flightId === "string" ? raw.flightId : flightId,
        method: typeof raw.method === "string" ? raw.method : null,
        transport: typeof raw.transport === "string" ? raw.transport : null,
        ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
        ...(typeof raw.remoteForwarded === "boolean" ? { remoteForwarded: raw.remoteForwarded } : {}),
      };
    }
    return {
      ok: false,
      steered: false,
      flightId: typeof raw?.flightId === "string" ? raw.flightId : flightId,
      code: typeof raw?.code === "string" ? raw.code : "steer_failed",
      method: typeof raw?.method === "string" ? raw.method : null,
      transport: typeof raw?.transport === "string" ? raw.transport : null,
      ...(typeof raw?.reason === "string" ? { reason: raw.reason } : {}),
      detail: typeof raw?.detail === "string" ? raw.detail : "Flight steer was not accepted.",
      ...steerRecoveryField(raw),
    };
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      const body = parseBrokerErrorBody(error);
      return {
        ok: false,
        steered: false,
        flightId: typeof body?.flightId === "string" ? body.flightId : flightId,
        code: typeof body?.code === "string" ? body.code : `http_${error.status}`,
        method: typeof body?.method === "string" ? body.method : null,
        transport: typeof body?.transport === "string" ? body.transport : null,
        ...(typeof body?.reason === "string" ? { reason: body.reason } : {}),
        detail: typeof body?.detail === "string" ? body.detail : error.message,
        ...steerRecoveryField(body),
      };
    }
    throw error;
  }
}

export async function interruptScoutSession(
  baseUrl: string,
  sessionId: string,
  options: { force?: boolean; reason?: string; host?: string } = {},
): Promise<InterruptScoutSessionResult> {
  try {
    const raw = await brokerPostJson<Record<string, unknown>>(
      baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/interrupt`,
      {
        ...(options.force ? { force: true } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
        ...(options.host ? { host: options.host } : {}),
      },
    );
    if (raw?.ok === true) {
      return {
        ok: true,
        interrupted: raw.interrupted === true,
        sessionId: typeof raw.sessionId === "string" ? raw.sessionId : sessionId,
        ...(typeof raw.nodeId === "string" ? { nodeId: raw.nodeId } : {}),
        method: typeof raw.method === "string" ? raw.method : null,
        transport: typeof raw.transport === "string" ? raw.transport : null,
        ...(typeof raw.cancelledFlightId === "string" ? { cancelledFlightId: raw.cancelledFlightId } : {}),
        ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
        ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
        ...(typeof raw.remoteForwarded === "boolean" ? { remoteForwarded: raw.remoteForwarded } : {}),
      };
    }
    return {
      ok: false,
      interrupted: false,
      sessionId: typeof raw?.sessionId === "string" ? raw.sessionId : sessionId,
      ...(typeof raw?.nodeId === "string" ? { nodeId: raw.nodeId } : {}),
      code: typeof raw?.code === "string" ? raw.code : "unconfirmed",
      method: typeof raw?.method === "string" ? raw.method : null,
      transport: typeof raw?.transport === "string" ? raw.transport : null,
      ...(typeof raw?.reason === "string" ? { reason: raw.reason } : {}),
      detail: typeof raw?.detail === "string" ? raw.detail : "Session interrupt was not confirmed.",
    };
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      const body = parseBrokerErrorBody(error);
      return {
        ok: false,
        interrupted: false,
        sessionId: typeof body?.sessionId === "string" ? body.sessionId : sessionId,
        ...(typeof body?.nodeId === "string" ? { nodeId: body.nodeId } : {}),
        code: typeof body?.code === "string" ? body.code : `http_${error.status}`,
        method: typeof body?.method === "string" ? body.method : null,
        transport: typeof body?.transport === "string" ? body.transport : null,
        ...(typeof body?.reason === "string" ? { reason: body.reason } : {}),
        detail: typeof body?.detail === "string" ? body.detail : error.message,
      };
    }
    throw error;
  }
}

export async function steerScoutSession(
  baseUrl: string,
  sessionId: string,
  options: { prompt: string; host?: string },
): Promise<SteerScoutSessionResult> {
  try {
    const raw = await brokerPostJson<Record<string, unknown>>(
      baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/steer`,
      {
        prompt: options.prompt,
        ...(options.host ? { host: options.host } : {}),
      },
    );
    if (raw?.ok === true && raw?.steered === true) {
      return {
        ok: true,
        steered: true,
        sessionId: typeof raw.sessionId === "string" ? raw.sessionId : sessionId,
        ...(typeof raw.nodeId === "string" ? { nodeId: raw.nodeId } : {}),
        method: typeof raw.method === "string" ? raw.method : null,
        transport: typeof raw.transport === "string" ? raw.transport : null,
        ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
        ...(typeof raw.remoteForwarded === "boolean" ? { remoteForwarded: raw.remoteForwarded } : {}),
      };
    }
    return {
      ok: false,
      steered: false,
      sessionId: typeof raw?.sessionId === "string" ? raw.sessionId : sessionId,
      ...(typeof raw?.nodeId === "string" ? { nodeId: raw.nodeId } : {}),
      code: typeof raw?.code === "string" ? raw.code : "steer_failed",
      method: typeof raw?.method === "string" ? raw.method : null,
      transport: typeof raw?.transport === "string" ? raw.transport : null,
      ...(typeof raw?.reason === "string" ? { reason: raw.reason } : {}),
      detail: typeof raw?.detail === "string" ? raw.detail : "Session steer was not accepted.",
    };
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      const body = parseBrokerErrorBody(error);
      return {
        ok: false,
        steered: false,
        sessionId: typeof body?.sessionId === "string" ? body.sessionId : sessionId,
        ...(typeof body?.nodeId === "string" ? { nodeId: body.nodeId } : {}),
        code: typeof body?.code === "string" ? body.code : `http_${error.status}`,
        method: typeof body?.method === "string" ? body.method : null,
        transport: typeof body?.transport === "string" ? body.transport : null,
        ...(typeof body?.reason === "string" ? { reason: body.reason } : {}),
        detail: typeof body?.detail === "string" ? body.detail : error.message,
      };
    }
    throw error;
  }
}

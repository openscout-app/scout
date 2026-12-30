import { flightSettlesAsk, flightWaitingOn, supersedingFlightId, type flightFriction } from "@openscout/protocol";
import { requestScoutBrokerJson } from "@openscout/runtime/broker-api";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/broker-process-manager";
import { resolveHost, resolveWebPort } from "@openscout/runtime/config";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import {
  cancelScoutFlight,
  loadScoutFlight,
  steerScoutFlight,
  waitForScoutFlight,
} from "../../lib/core/broker/flights.ts";
import { isScoutFlightWaitTimeoutError, ScoutFlightWaitError } from "@openscout/runtime/client";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import type { ScoutFlightRecord } from "../../lib/core/broker/transport.ts";

const HELP_FLAGS = new Set(["--help", "-h"]);
const DEFAULT_FLIGHT_WAIT_TIMEOUT_SECONDS = 30;
const MAX_FLIGHT_WAIT_TIMEOUT_SECONDS = 3600;

type FlightSubcommand = "get" | "wait" | "cancel" | "steer";

type ScoutFlightCommandOptions =
  | { command: "help" }
  | {
      command: FlightSubcommand;
      flightId: string;
      timeoutSeconds?: number;
      reason?: string;
      force?: boolean;
      prompt?: string;
    };

type ScoutFlightLinks = {
  follow: string | null;
  work: string | null;
  tail: string | null;
  session: string | null;
  agent: string | null;
};

type ScoutFlightFollowHandles = {
  invocationId: string;
  requesterId: string;
  targetAgentId: string;
  bindingRef: string;
  conversationId: string | null;
  messageId: string | null;
  workId: string | null;
  sessionId: string | null;
  links: ScoutFlightLinks;
};

type ScoutFlightCommandResult = {
  flightId: string;
  found: boolean;
  timedOut: boolean;
  terminal: boolean;
  /** The flight that replaced this one for the same ask. `flight` stays as recorded. */
  supersededByFlightId?: string;
  flight: ScoutFlightRecord | null;
  output: string | null;
  summary: string | null;
  error: string | null;
  follow: ScoutFlightFollowHandles | null;
  nextAction: string | null;
};

export function renderFlightCommandHelp(): string {
  return [
    "Usage: scout flight <command> [options]",
    "",
    "Follow an existing Scout ask flight.",
    "",
    "Commands:",
    "  audit [--hours 24] [--json]        Recent outcomes and current blockers on this runtime (1–720 hours)",
    "  cancel <flightId> [--reason <text>] [--force]",
    "                                     Cancel or interrupt a queued/running flight (alias: interrupt)",
    "  steer <flightId> <prompt>          Send mid-turn steering input to an active flight",
    "  get <flightId>                     Show current state without waiting",
    `  wait <flightId> [--timeout <sec>]  Wait for completion, failed, or cancelled (default ${DEFAULT_FLIGHT_WAIT_TIMEOUT_SECONDS}s)`,
    "",
    "Examples:",
    "  scout flight get flt-123",
    "  scout flight wait flt-123 --timeout 60",
    "  scout flight cancel flt-123 --reason \"Switching approach\"",
    "  scout flight steer flt-123 \"Focus on the unit tests first\"",
  ].join("\n");
}

export function renderFlightGetCommandHelp(): string {
  return [
    "Usage: scout flight get <flightId>",
    "",
    "Show the current state for an existing Scout ask flight without blocking.",
  ].join("\n");
}

export function renderFlightWaitCommandHelp(): string {
  return [
    "Usage: scout flight wait <flightId> [--timeout <seconds>]",
    "",
    "Wait for a Scout ask flight to complete, fail, or be cancelled.",
    `The wait is bounded. Default timeout is ${DEFAULT_FLIGHT_WAIT_TIMEOUT_SECONDS}s; maximum is ${MAX_FLIGHT_WAIT_TIMEOUT_SECONDS}s.`,
    "On timeout, Scout prints the latest known state and follow-up handles.",
  ].join("\n");
}

export function parseFlightCommandOptions(args: string[]): ScoutFlightCommandOptions {
  if (args.length === 0 || args.some((arg) => HELP_FLAGS.has(arg))) {
    const rawSub = args.find((arg) => arg === "get" || arg === "wait" || arg === "cancel" || arg === "interrupt" || arg === "steer");
    const subcommand: FlightSubcommand | undefined = rawSub === "interrupt" ? "cancel" : rawSub;
    if (subcommand === "get" || subcommand === "wait" || subcommand === "cancel" || subcommand === "steer") {
      return { command: subcommand, flightId: "" };
    }
    return { command: "help" };
  }

  const [rawCommand, ...rest] = args;
  const command: FlightSubcommand | undefined = rawCommand === "interrupt"
    ? "cancel"
    : (rawCommand === "get" || rawCommand === "wait" || rawCommand === "cancel" || rawCommand === "steer")
      ? rawCommand
      : undefined;
  if (!command) {
    throw new ScoutCliError(`unknown flight command: ${rawCommand ?? ""}`);
  }

  let flightId: string | undefined;
  let timeoutSeconds: number | undefined;
  let reason: string | undefined;
  let force: boolean | undefined;
  const promptParts: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--timeout") {
      const rawValue = rest[index + 1];
      if (!rawValue) {
        throw new ScoutCliError("--timeout requires a number of seconds");
      }
      timeoutSeconds = parseFlightTimeout(rawValue);
      index += 1;
      continue;
    }
    if (arg?.startsWith("--timeout=")) {
      timeoutSeconds = parseFlightTimeout(arg.slice("--timeout=".length));
      continue;
    }
    if (command === "cancel" && arg === "--reason") {
      const rawValue = rest[index + 1];
      if (!rawValue?.trim()) {
        throw new ScoutCliError("--reason requires text");
      }
      reason = rawValue.trim();
      index += 1;
      continue;
    }
    if (command === "cancel" && arg?.startsWith("--reason=")) {
      const rawValue = arg.slice("--reason=".length).trim();
      if (!rawValue) throw new ScoutCliError("--reason requires text");
      reason = rawValue;
      continue;
    }
    if (command === "cancel" && arg === "--force") {
      force = true;
      continue;
    }
    if (arg?.startsWith("-")) {
      throw new ScoutCliError(`unknown flight ${command} option: ${arg}`);
    }
    if (!flightId) {
      flightId = arg;
      continue;
    }
    if (command === "steer") {
      promptParts.push(arg!);
      continue;
    }
    throw new ScoutCliError(`unexpected extra argument: ${arg}`);
  }

  if (!flightId?.trim()) {
    throw new ScoutCliError(`flight ${command} requires <flightId>`);
  }
  if (command !== "wait" && timeoutSeconds !== undefined) {
    throw new ScoutCliError(`flight ${command} does not accept --timeout`);
  }
  const prompt = command === "steer" ? promptParts.join(" ").trim() : undefined;
  if (command === "steer" && !prompt) {
    throw new ScoutCliError("flight steer requires <prompt>");
  }

  return {
    command,
    flightId: flightId.trim(),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(force ? { force: true } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

export async function runFlightCommand(
  context: ScoutCommandContext,
  args: string[],
): Promise<void> {
  if (args[0] === "audit" && !args.some(arg => HELP_FLAGS.has(arg))) {
    const hours = args.length === 1 ? 24 : args.length === 3 && args[1] === "--hours" ? Number(args[2]) : NaN;
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw new ScoutCliError("Usage: scout flight audit [--hours 1..720]");
    const url = resolveScoutBrokerUrl();
    const report = await requestScoutBrokerJson<ReturnType<typeof flightFriction>>(url, `/v1/flights?frictionHours=${hours}`, {
      socketPath: resolveBrokerSocketPathForBaseUrl(url) ?? undefined, signal: AbortSignal.timeout(10_000),
    });
    context.output.writeValue(report, r => [
      `Retained outcomes in ${hours}h · ${Object.entries(r.outcomes).map(([k,v]) => v + " " + k).join(", ")} · ${r.undated} undated excluded`,
      `Now · ${r.active} active · ${r.blocked} waiting or stalled · showing ${r.oldest.length}`,
      ...Object.entries(r.reasons).map(([reason, count]) => `  ${reason} × ${count}`),
      ...r.oldest.map(f => `  ${f.id}  ${f.target}  ${f.reason}  ${f.silentMs === null ? "unknown" : Math.floor(f.silentMs / 60000) + "m"} since last evidence`),
    ].join("\n"));
    return;
  }
  const options = parseFlightCommandOptions(args);
  if (options.command === "help") {
    context.output.writeText(renderFlightCommandHelp());
    return;
  }
  if (!options.flightId) {
    context.output.writeText(
      options.command === "cancel"
        ? "Usage: scout flight cancel <flightId> [--reason <text>] [--force]"
        : options.command === "steer"
          ? "Usage: scout flight steer <flightId> <prompt>"
          : options.command === "get"
            ? renderFlightGetCommandHelp()
            : renderFlightWaitCommandHelp(),
    );
    return;
  }

  const brokerUrl = resolveScoutBrokerUrl();
  if (options.command === "cancel") {
    const result = await cancelScoutFlight(brokerUrl, options.flightId, {
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.force ? { force: true } : {}),
    });
    context.output.writeValue(result, (value) => {
      if (!value.ok) return value.detail;
      const via = value.method ? ` via ${value.method}` : "";
      const remote = value.remoteForwarded ? " (remote)" : "";
      return `Flight ${value.flightId}: ${value.state}${via}${remote}`;
    });
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (options.command === "steer") {
    const result = await steerScoutFlight(brokerUrl, options.flightId, { prompt: options.prompt! });
    context.output.writeValue(result, (value) => {
      if (!value.ok) return value.detail;
      const via = value.method ? ` via ${value.method}` : "";
      const remote = value.remoteForwarded ? " (remote)" : "";
      return `Flight ${value.flightId}: steered${via}${remote}`;
    });
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (options.command === "get") {
    const flight = await loadScoutFlight(brokerUrl, options.flightId);
    context.output.writeValue(
      buildFlightCommandResult(flight, context.env, { requestedFlightId: options.flightId }),
      renderFlightCommandResult,
    );
    return;
  }

  let timedOut = false;
  let flight: ScoutFlightRecord | null = null;
  try {
    flight = await waitForScoutFlight(brokerUrl, options.flightId, {
      timeoutSeconds: options.timeoutSeconds ?? DEFAULT_FLIGHT_WAIT_TIMEOUT_SECONDS,
      waitUntil: "completed",
      returnOnWaiting: true,
      onUpdate: (_flight, detail) => context.stderr(detail),
    });
  } catch (error) {
    if (error instanceof ScoutFlightWaitError && error.flight) {
      flight = error.flight;
    } else {
      const lookupId = error instanceof ScoutFlightWaitError
        ? (error.invocationId ?? error.flightId ?? options.flightId)
        : options.flightId;
      flight = await loadScoutFlight(brokerUrl, lookupId);
    }
    if (isFlightWaitTimeout(error)) {
      timedOut = true;
    } else if (!flight || !isTerminalFlightState(flight.state)) {
      throw error;
    }
  }

  context.output.writeValue(
    buildFlightCommandResult(flight, context.env, { timedOut, requestedFlightId: options.flightId }),
    renderFlightCommandResult,
  );
}

export function renderFlightCommandResult(result: ScoutFlightCommandResult): string {
  if (!result.found || !result.flight || !result.follow) {
    return `Flight ${result.flightId} was not found.`;
  }

  const lines = [
    `Flight: ${result.flight.id}`,
    `State: ${result.flight.state}`,
    `Target: ${result.flight.targetAgentId}`,
    `Requester: ${result.flight.requesterId}`,
    `Invocation: ${result.flight.invocationId}`,
    `Ref: ref:${result.follow.bindingRef}`,
  ];

  if (result.follow.conversationId) lines.push(`Conversation: ${result.follow.conversationId}`);
  if (result.follow.messageId) lines.push(`Message: ${result.follow.messageId}`);
  if (result.follow.workId) lines.push(`Work: ${result.follow.workId}`);
  if (result.follow.sessionId) lines.push(`Session: ${result.follow.sessionId}`);
  const waitingOn = result.flight.state === "waiting"
    ? (result.flight.waitingOn ?? flightWaitingOn(result.flight))
    : undefined;
  if (waitingOn) {
    const refPart = waitingOn.requestRef ? ` (${waitingOn.requestRef})` : "";
    lines.push(`Waiting on: ${waitingOn.kind}${refPart} — ${waitingOn.summary}`);
    if (waitingOn.actionUrl) lines.push(`Action URL: ${waitingOn.actionUrl}`);
  }
  if (result.summary) lines.push(`Summary: ${result.summary}`);
  if (result.output) lines.push(`Output:\n${result.output}`);
  if (result.error) lines.push(`Error: ${result.error}`);
  if (result.follow.links.follow) lines.push(`Follow the task: ${result.follow.links.follow}`);
  if (result.nextAction) lines.push(`Next: ${result.nextAction}`);

  return lines.join("\n");
}

function buildFlightCommandResult(
  flight: ScoutFlightRecord | null,
  env: NodeJS.ProcessEnv,
  options: { timedOut?: boolean; requestedFlightId?: string } = {},
): ScoutFlightCommandResult {
  const flightId = flight?.id ?? options.requestedFlightId ?? "";
  const terminal = isTerminalFlightState(flight?.state);
  const follow = flight ? buildFlightFollowHandles(flight, env) : null;
  const timedOut = options.timedOut ?? false;
  const supersededByFlightId = flight ? supersedingFlightId(flight) : null;
  return {
    flightId,
    found: Boolean(flight),
    timedOut,
    terminal,
    ...(supersededByFlightId ? { supersededByFlightId } : {}),
    flight,
    output: flight?.output ?? null,
    summary: flight?.summary ?? null,
    error: flight?.error ?? null,
    follow,
    nextAction: flight ? renderNextAction(flight, follow, timedOut) : null,
  };
}

function buildFlightFollowHandles(
  flight: ScoutFlightRecord,
  env: NodeJS.ProcessEnv,
): ScoutFlightFollowHandles {
  const conversationId = metadataStringValue(flight.metadata, "conversationId")
    ?? metadataReturnAddressStringValue(flight.metadata, "conversationId");
  const messageId = metadataStringValue(flight.metadata, "messageId")
    ?? metadataReturnAddressStringValue(flight.metadata, "replyToMessageId");
  const workId = metadataStringValue(flight.metadata, "workId")
    ?? metadataStringValue(flight.metadata, "collaborationRecordId");
  const sessionId = metadataStringValue(flight.metadata, "sessionId")
    ?? metadataDispatchAckStringValue(flight.metadata, "sessionId");
  const bindingRef = metadataStringValue(flight.metadata, "bindingRef")
    ?? flight.id.slice(-8);
  const links = buildFlightLinks({
    flightId: flight.id,
    invocationId: flight.invocationId,
    conversationId,
    workId,
    sessionId,
    targetAgentId: flight.targetAgentId,
    targetSessionId: metadataStringValue(flight.metadata, "targetSessionId"),
  }, env);

  return {
    invocationId: flight.invocationId,
    requesterId: flight.requesterId,
    targetAgentId: flight.targetAgentId,
    bindingRef,
    conversationId,
    messageId,
    workId,
    sessionId,
    links,
  };
}

export function buildFlightLinks(
  ids: {
    flightId?: string | null;
    invocationId?: string | null;
    conversationId?: string | null;
    workId?: string | null;
    sessionId?: string | null;
    targetAgentId?: string | null;
    targetSessionId?: string | null;
  },
  env: NodeJS.ProcessEnv,
): ScoutFlightLinks {
  const origin = resolveScoutWebOrigin(env);
  const tailPath = buildFollowPath(ids, "tail");
  const sessionPath = buildFollowPath(ids, "session");
  const work = ids.workId ? buildScoutPath(origin, `/work/${encodeURIComponent(ids.workId)}`) : null;
  // A session-kind actor owns its own session ID, not an agent card.
  // The flight's observed native session ID can differ from that actor ID.
  const sessionActor = ids.targetAgentId === (ids.targetSessionId ?? ids.sessionId);
  return {
    follow: work ?? (sessionPath ? buildScoutPath(origin, sessionPath) : null),
    work,
    tail: tailPath ? buildScoutPath(origin, tailPath) : null,
    session: sessionPath ? buildScoutPath(origin, sessionPath) : null,
    agent: ids.targetAgentId && !sessionActor ? buildScoutPath(origin, `/agents/${encodeURIComponent(ids.targetAgentId)}?tab=message`) : null,
  };
}

function buildFollowPath(
  ids: Parameters<typeof buildFlightLinks>[0],
  preferredView: "tail" | "session",
): string | null {
  const params = new URLSearchParams();
  params.set("view", preferredView);
  if (ids.flightId) params.set("flightId", ids.flightId);
  if (ids.invocationId) params.set("invocationId", ids.invocationId);
  if (ids.conversationId) params.set("conversationId", ids.conversationId);
  if (ids.workId) params.set("workId", ids.workId);
  if (ids.sessionId) params.set("sessionId", ids.sessionId);
  if (ids.targetAgentId) params.set("targetAgentId", ids.targetAgentId);
  return params.size > 1 ? `/follow?${params.toString()}` : null;
}

function buildScoutPath(origin: string, path: string): string {
  return `${origin}${path.startsWith("/") ? path : `/${path}`}`;
}

function resolveScoutWebOrigin(env: NodeJS.ProcessEnv): string {
  const publicOrigin = env.OPENSCOUT_WEB_PUBLIC_ORIGIN?.trim();
  if (publicOrigin) return trimTrailingSlash(publicOrigin);

  const configuredPort = Number.parseInt(
    env.OPENSCOUT_WEB_PORT?.trim() || env.SCOUT_WEB_PORT?.trim() || "",
    10,
  );
  const port = Number.isFinite(configuredPort)
    ? configuredPort
    : resolveWebPort();
  const rawHost =
    env.OPENSCOUT_WEB_HOST?.trim() ||
    env.SCOUT_WEB_HOST?.trim() ||
    resolveHost();
  const host = rawHost === "0.0.0.0" || rawHost === "::"
    ? "127.0.0.1"
    : rawHost;
  return `http://${host}:${port}`;
}

function renderNextAction(
  flight: ScoutFlightRecord,
  follow: ScoutFlightFollowHandles | null,
  timedOut: boolean,
): string | null {
  if (flight.state === "completed") return null;
  const replacementId = supersedingFlightId(flight);
  if (replacementId && !flightSettlesAsk(flight)) {
    return `Replaced by ${replacementId} for the same ask. Run \`scout wait ${flight.id}\` to follow it to the reply. Do not send the ask again.`;
  }
  if (flight.state === "failed" || flight.state === "cancelled") {
    return "Inspect the error above, then retry or follow up in the conversation.";
  }
  if (flight.state === "waiting") {
    const waitingOn = flight.waitingOn ?? flightWaitingOn(flight);
    const waitCommand = `scout flight wait ${flight.id}`;
    const followText = follow?.links.follow ? ` or open ${follow.links.follow}` : "";
    if (waitingOn?.kind === "auth") {
      const urlHint = waitingOn.actionUrl ? ` at ${waitingOn.actionUrl}` : "";
      return `Blocked on sign-in/auth (${waitingOn.summary})${urlHint}. Facilitate sign-in with the operator, then run \`${waitCommand}\`${followText}.`;
    }
    if (waitingOn?.kind === "permission") {
      const refHint = waitingOn.requestRef ? ` request ${waitingOn.requestRef}` : "";
      return `Blocked on permission${refHint} (${waitingOn.summary}). Approve/deny with the operator or steer/cancel the flight, then run \`${waitCommand}\`${followText}.`;
    }
    return `Flight is waiting${waitingOn ? ` on ${waitingOn.kind} (${waitingOn.summary})` : ""}. Unblock it, then run \`${waitCommand}\`${followText}.`;
  }
  const waitCommand = `scout flight wait ${flight.id}`;
  const followText = follow?.links.follow ? ` or open ${follow.links.follow}` : "";
  if (timedOut) {
    return `Still ${flight.state}; run \`${waitCommand} --timeout ${DEFAULT_FLIGHT_WAIT_TIMEOUT_SECONDS}\` again${followText}.`;
  }
  return `Run \`${waitCommand} --timeout ${DEFAULT_FLIGHT_WAIT_TIMEOUT_SECONDS}\` to wait for terminal completion${followText}.`;
}

function parseFlightTimeout(value: string): number {
  const timeoutSeconds = Number(value);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new ScoutCliError("--timeout must be a positive number of seconds");
  }
  if (timeoutSeconds > MAX_FLIGHT_WAIT_TIMEOUT_SECONDS) {
    throw new ScoutCliError(`--timeout must be ${MAX_FLIGHT_WAIT_TIMEOUT_SECONDS} seconds or less`);
  }
  return timeoutSeconds;
}

function isFlightWaitTimeout(error: unknown): boolean {
  return isScoutFlightWaitTimeoutError(error);
}

function isTerminalFlightState(state: string | null | undefined): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

function metadataStringValue(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function metadataReturnAddressStringValue(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | null {
  const value = metadata?.["returnAddress"];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return metadataStringValue(value as Record<string, unknown>, key);
}

function metadataDispatchAckStringValue(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | null {
  const value = metadata?.["dispatchAck"];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return metadataStringValue(value as Record<string, unknown>, key);
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/g, "");
}

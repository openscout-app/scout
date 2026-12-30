import { formatWorkCoverage } from "../../lib/work-coverage.ts";
import { tryRemoteTask } from "../../lib/core/a2a/receipts.ts";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { flightSettlesAsk, flightWaitingOn, supersedingFlightId, type WorkRunSummary } from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import {
  lookupScoutAskRequestReceipt,
  resolveWaitReceiptRequesterCandidates,
} from "../../lib/core/broker/request-receipt.ts";
import { resolveHumanAskSenderName, resolveScoutSenderId } from "../../lib/core/broker/sender.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import type {
  ScoutFlightRecord,
  ScoutInvocationSnapshot,
} from "../../lib/core/broker/transport.ts";
import {
  loadFollowedScoutInvocation,
  resolveScoutWaitReference,
  waitForScoutInvocation,
  type ScoutWaitResolution,
} from "../../lib/core/broker/flights.ts";
import {
  formatTargetHarnessError,
  type ScoutErrorOrigin,
} from "../../lib/core/broker/broker-capability.ts";
import { waitForWorkRun } from "./work.ts";

const HELP_FLAGS = new Set(["--help", "-h"]);
const DEFAULT_WAIT_TIMEOUT_SECONDS = 600;
const MAX_WAIT_TIMEOUT_SECONDS = 86_400;

type ScoutWaitCommandOptions =
  | { command: "help" }
  | { command: "wait"; ref: string; timeoutSeconds?: number };

type ScoutWaitCommandResult = {
  input: string;
  found: boolean;
  timedOut: boolean;
  resolution: Extract<ScoutWaitResolution, { found: true }> | null;
  invocationId: string | null;
  flight: ScoutFlightRecord | null;
  output: string | null;
  summary: string | null;
  error: string | null;
  errorOrigin?: ScoutErrorOrigin | null;
  retryable?: boolean;
  nextAction: string | null;
};

export function renderWaitCommandHelp(): string {
  return [
    "Usage: scout wait <ref> [--timeout <seconds>]",
    "",
    "Wait for a Scout ask to finish from an invocation id, flight id, message id, ref:<short-id>, or the session-… id it was sent to (its current task, else its last).",
    "The ref stays good for the whole ask. If the ask moves to another flight, the wait follows it there.",
    "The timeout is only your wait budget. It does not cancel or fail the underlying work.",
    "If still pending, wait on the same ref again or run scout status <ref> --json; do not submit a duplicate ask.",
    "Inspect the returned terminal state, output, and error before reporting completion.",
    "",
    "Remote A2A: use <taskId> or a2a:<taskId> with OPENSCOUT_A2A_TOKEN + OPENSCOUT_A2A_TOKEN_ORIGIN or OPENSCOUT_A2A_ISSUER.",
    "Examples:",
    "  scout wait inv-123",
    "  scout wait flt-123 --timeout 1800",
    "  scout wait flt-123 --timeout 0   # wait until terminal over Spine SSE (no short timeout)",
    "  scout wait ref:7f3a9c21",
  ].join("\n");
}

export function parseWaitCommandOptions(args: string[]): ScoutWaitCommandOptions {
  if (args.length === 0 || args.some((arg) => HELP_FLAGS.has(arg))) {
    return { command: "help" };
  }

  let ref: string | undefined;
  let timeoutSeconds: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--timeout") {
      const rawValue = args[index + 1];
      if (!rawValue) {
        throw new ScoutCliError("--timeout requires a number of seconds");
      }
      timeoutSeconds = parseWaitTimeout(rawValue);
      index += 1;
      continue;
    }
    if (arg.startsWith("--timeout=")) {
      timeoutSeconds = parseWaitTimeout(arg.slice("--timeout=".length));
      continue;
    }
    if (arg.startsWith("-")) {
      throw new ScoutCliError(`unknown wait option: ${arg}`);
    }
    if (ref) {
      throw new ScoutCliError(`unexpected extra argument: ${arg}`);
    }
    ref = arg;
  }

  if (!ref?.trim()) {
    throw new ScoutCliError("wait requires <ref>");
  }
  return { command: "wait", ref: ref.trim(), ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}) };
}

export async function runWaitCommand(
  context: ScoutCommandContext,
  args: string[],
): Promise<void> {
  const options = parseWaitCommandOptions(args);
  if (options.command === "help") {
    context.output.writeText(renderWaitCommandHelp());
    return;
  }

  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS;
  if (options.ref.startsWith("a2a:")) {
    await tryRemoteTask(context, options.ref, timeoutSeconds);
    return;
  }
  const brokerUrl = resolveScoutBrokerUrl();
  let resolution = await resolveScoutWaitReference(brokerUrl, options.ref);
  if (!resolution.found) {
    // Check if the ref is an orchestrated multi-agent work run (workId or runId).
    // Only treat an explicit 404 as a confirmed local miss; propagate broker errors and malformed 200s fail-closed.
    let existingRun: WorkRunSummary | null = null;
    let confirmedWorkRunMiss = false;
    try {
      const candidate = await requestScoutBrokerJson<WorkRunSummary | undefined>(
        brokerUrl,
        `/v1/work/runs/${encodeURIComponent(options.ref)}`,
        { signal: AbortSignal.timeout(5_000) },
      );
      if (!candidate || typeof candidate !== "object" || typeof candidate.workId !== "string") {
        throw new ScoutCliError(`malformed work-run response from local broker for ${options.ref}`);
      }
      existingRun = candidate;
    } catch (error) {
      if (error instanceof ScoutBrokerHttpError && error.status === 404) {
        confirmedWorkRunMiss = true;
      } else {
        throw error;
      }
    }
    if (existingRun) {
      const { run, timedOut: runTimedOut } = await waitForWorkRun(brokerUrl, options.ref, {
        timeoutSeconds,
        onUpdate: (snap) => {
          context.stderr(`[work ${snap.workId}] ${snap.state} (${snap.coverage?.completed ?? snap.topology.completedCount}/${snap.coverage?.total ?? snap.topology.memberCount} done)`);
        },
      });
      context.output.writeValue(
        { input: options.ref, found: true, timedOut: runTimedOut, ...run },
        () => {
          const lines = [
            `Work: ${run.workId} (${run.mode} · ${run.state})`,
            `Follow: ${run.followUrl}`,
            ...(run.coverage ? [formatWorkCoverage(run)] : []),
            ...run.workers.map((w, i) => `  ${i + 1}. ${w.label}: ${w.state}${w.summary ? ` — ${w.summary}` : ""}`),
          ];
          if (run.synthesizer) {
            lines.push(`  -> ${run.synthesizer.label}: ${run.synthesizer.state}${run.synthesizer.summary ? ` — ${run.synthesizer.summary}` : ""}`);
            if (run.synthesizer.output?.trim()) {
              lines.push("", run.synthesizer.output.trim());
            }
          }
          if (runTimedOut) {
            lines.push("", `Wait timed out; work continues running. Re-run: scout wait ${run.workId}`);
          }
          return lines.join("\n");
        },
      );
      return;
    }

    if (confirmedWorkRunMiss && resolution.candidates.length === 0) {
      const cwd = defaultScoutContextDirectory(context);
      const rawAskSenderId = await resolveScoutSenderId(
        resolveHumanAskSenderName(null, context.env),
        cwd,
        context.env,
      );
      const requesterCandidates = resolveWaitReceiptRequesterCandidates(
        brokerUrl,
        rawAskSenderId,
        cwd,
        context.env,
      );
      let receiptLookup = await lookupScoutAskRequestReceipt(brokerUrl, {
        requestId: options.ref,
        requesterId: requesterCandidates[0]!,
        operation: "deliver",
      });
      for (const candidate of requesterCandidates.slice(1)) {
        if (receiptLookup.state !== "absent") break;
        receiptLookup = await lookupScoutAskRequestReceipt(brokerUrl, {
          requestId: options.ref,
          requesterId: candidate,
          operation: "deliver",
        });
      }
      if (receiptLookup.state === "done") {
        const resolvedHandle = receiptLookup.invocationId ?? receiptLookup.flightId ?? receiptLookup.messageId;
        if (resolvedHandle) {
          const reResolved = await resolveScoutWaitReference(brokerUrl, resolvedHandle);
          if (reResolved.found) {
            resolution = reResolved;
          } else if (receiptLookup.invocationId) {
            resolution = {
              found: true,
              input: options.ref,
              kind: "invocation",
              invocationId: receiptLookup.invocationId,
              flightId: receiptLookup.flightId ?? null,
              messageId: receiptLookup.messageId ?? null,
              bindingRef: null,
            };
          }
        }
      } else if (receiptLookup.state === "unknown") {
        throw new ScoutCliError(
          `request ${options.ref} outcome is still unknown on the runtime; wait for reconciliation or retry with --request-id ${options.ref} instead of launching a replacement ask.`,
        );
      }
    }

    if (!resolution.found && confirmedWorkRunMiss && resolution.candidates.length === 0 && await tryRemoteTask(context, options.ref, timeoutSeconds)) return;

    if (!resolution.found) {
      const candidates = resolution.candidates.length > 0
        ? ` Candidates: ${resolution.candidates.join(", ")}.`
        : "";
      throw new ScoutCliError(
        `could not resolve wait ref: ${options.ref}.${candidates} Use a handle from the ask receipt (invocation, flight, message, requestId, or ref:<id>), or list what this runtime knows with scout status --all.`,
      );
    }
  }

  let timedOut = false;
  let snapshot: ScoutInvocationSnapshot | null = null;
  try {
    snapshot = await waitForScoutInvocation(brokerUrl, resolution.invocationId, {
      timeoutSeconds: options.timeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS,
      returnOnWaiting: true,
      onUpdate: (_snapshot, detail) => context.stderr(detail),
    });
  } catch (error) {
    if (isInvocationWaitTimeout(error)) {
      timedOut = true;
      snapshot = await loadFollowedScoutInvocation(brokerUrl, resolution.invocationId);
    } else {
      throw error;
    }
  }

  context.output.writeValue(
    buildWaitCommandResult({
      input: options.ref,
      resolution,
      snapshot,
      timedOut,
    }),
    renderWaitCommandResult,
  );
}

export function renderWaitCommandResult(result: ScoutWaitCommandResult): string {
  if (!result.found || !result.resolution) {
    return `Wait ref ${result.input} was not found.`;
  }

  const waitingOn = result.flight?.state === "waiting"
    ? (result.flight.waitingOn ?? flightWaitingOn(result.flight))
    : undefined;
  const waitingOnLine = waitingOn
    ? `Waiting on: ${waitingOn.kind}${waitingOn.requestRef ? ` (${waitingOn.requestRef})` : ""} — ${waitingOn.summary}`
    : null;
  const actionUrlLine = waitingOn?.actionUrl ? `Action URL: ${waitingOn.actionUrl}` : null;

  const lines = [
    `Invocation: ${result.invocationId}`,
    result.flight ? `Flight: ${result.flight.id}` : null,
    result.flight ? `State: ${result.flight.state}` : null,
    waitingOnLine,
    actionUrlLine,
    `Resolved: ${result.resolution.kind}`,
    result.resolution.messageId ? `Message: ${result.resolution.messageId}` : null,
    result.resolution.bindingRef ? `Ref: ref:${result.resolution.bindingRef}` : null,
    result.summary ? `Summary: ${result.summary}` : null,
    result.output ? `Output:\n${result.output}` : null,
    result.error ? `Error: ${result.error}` : null,
    result.nextAction ? `Next: ${result.nextAction}` : null,
  ].filter((line): line is string => Boolean(line));

  return lines.join("\n");
}

function buildWaitCommandResult(input: {
  input: string;
  resolution: Extract<ScoutWaitResolution, { found: true }>;
  snapshot: ScoutInvocationSnapshot | null;
  timedOut: boolean;
}): ScoutWaitCommandResult {
  const flight = input.snapshot?.flight ?? null;
  const isTargetFailure = flight !== null && flight.state !== "completed" && flightSettlesAsk(flight);
  const rawError = flight?.error ?? null;
  const attributedError = isTargetFailure && rawError
    ? formatTargetHarnessError(rawError)
    : rawError;
  return {
    input: input.input,
    found: true,
    timedOut: input.timedOut,
    resolution: input.resolution,
    invocationId: input.resolution.invocationId,
    flight,
    output: flight?.output ?? null,
    summary: flight?.summary ?? null,
    error: attributedError,
    ...(isTargetFailure ? { errorOrigin: "target_harness" as const, retryable: false } : {}),
    nextAction: renderWaitNextAction(input.resolution.invocationId, flight, input.timedOut),
  };
}

function renderWaitNextAction(
  invocationId: string,
  flight: ScoutFlightRecord | null,
  timedOut: boolean,
): string | null {
  if (flight?.state === "completed") return null;
  const command = `scout wait ${invocationId} --timeout ${DEFAULT_WAIT_TIMEOUT_SECONDS}`;
  if (flight && !flightSettlesAsk(flight) && supersedingFlightId(flight)) {
    return `Replaced by ${supersedingFlightId(flight)} for the same ask; run \`${command}\` again. Do not send the ask again.`;
  }
  if (flight?.state === "failed" || flight?.state === "cancelled") {
    return "Inspect the error above, then retry or follow up in the conversation.";
  }
  if (flight?.state === "waiting") {
    const waitingOn = flight.waitingOn ?? flightWaitingOn(flight);
    if (waitingOn?.kind === "auth") {
      const urlHint = waitingOn.actionUrl ? ` at ${waitingOn.actionUrl}` : "";
      return `Blocked on sign-in/auth (${waitingOn.summary})${urlHint}. Facilitate sign-in with the operator, then run \`${command}\`.`;
    }
    if (waitingOn?.kind === "permission") {
      const refHint = waitingOn.requestRef ? ` request ${waitingOn.requestRef}` : "";
      return `Blocked on permission${refHint} (${waitingOn.summary}). Approve/deny with the operator or steer/cancel the flight, then run \`${command}\`.`;
    }
    return `Flight is waiting${waitingOn ? ` on ${waitingOn.kind} (${waitingOn.summary})` : ""}. Unblock it, then run \`${command}\`.`;
  }
  if (timedOut) {
    return `Still ${flight?.state ?? "pending"}; run \`${command}\` again.`;
  }
  return `Run \`${command}\` to keep waiting.`;
}

function parseWaitTimeout(value: string): number {
  const timeoutSeconds = Number(value);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
    throw new ScoutCliError("--timeout must be a non-negative number of seconds (0 waits until terminal)");
  }
  if (timeoutSeconds > MAX_WAIT_TIMEOUT_SECONDS) {
    throw new ScoutCliError(`--timeout must be ${MAX_WAIT_TIMEOUT_SECONDS} seconds or less`);
  }
  return timeoutSeconds;
}

function isInvocationWaitTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.includes("Timed out waiting for invocation");
}

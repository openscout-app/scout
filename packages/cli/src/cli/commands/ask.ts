import { renderAskCommandHelp } from "./ask-help.ts";
export { renderAskCommandHelp };
import { formatAskMachineNote } from "../../lib/machine-context.ts";
import { remoteReceipt, renderRemoteReceipt, saveRemoteTask } from "../../lib/core/a2a/receipts.ts";
import { claimedSessionHarness, claimedSessionId } from "../../lib/core/broker/sender.js";
import { resolveExplicitSessionId } from "../../lib/session-env.ts";
import { readRunContract } from "../run-contract.ts";
import { flightSessionTrace, parseRunContractInput } from "@openscout/protocol";
import { createHash, randomUUID } from "node:crypto";
import { buildFlightLinks } from "./flight.ts";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { hasHelpFlagBeforeSeparator } from "../help-flag.ts";
import {
  parseAskCommandOptions,
  type ScoutAskCommandOptions,
} from "../options.ts";
import { readTaskCallbackFile, resolvePromptBody } from "../../lib/core/input-file.ts";
import { askRuntimeWithRetry, type AskRuntimeRetryOptions } from "../../lib/core/broker/ask-runtime-retry.ts";
import {
  recoverScoutAskRequestReceipt,
  resolveEffectiveAskRequesterId,
} from "../../lib/core/broker/request-receipt.ts";
import {
  executeDirectHarnessFallback,
  canRetryLocalAsk,
  resolveDirectHarnessFallbackPlan,
  type DirectHarnessRunner,
  type FallbackRunReporter,
} from "../../lib/core/broker/direct-fallback.ts";
import { scoutAskHandler, type ScoutAskHandler } from "../../lib/core/broker/ask.ts";
import {
  appendContextSpliceToBody,
  buildCallerContextSplice,
  ContextSpliceError,
} from "../../lib/core/broker/context-splice.ts";
import { isRemoteA2AUrl, runOutboundA2AAsk } from "../../lib/core/a2a/outbound.ts";
import { resolveCliCrewRoleForAsk } from "../../lib/core/crew.ts";
import type {
  ScoutAskCommand,
  ScoutAskReceipt,
  ScoutAskWaitSummary,
} from "../../lib/core/broker/ask-types.ts";
import {
  DEFAULT_INLINE_ASK_TIMEOUT_SECONDS,
  MAX_INLINE_ASK_TIMEOUT_SECONDS,
  waitInlineForAskReceipt,
} from "../../lib/core/broker/ask-inline.ts";
import { loadScoutFlight, waitForScoutFlight } from "../../lib/core/broker/flights.ts";
import { parseScoutHarness } from "../../lib/core/broker/harnesses.ts";
import type { ScoutAskResult } from "../../lib/core/broker/service.ts";
import { resolveHumanAskSenderName, resolveScoutSenderId } from "../../lib/core/broker/sender.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { type ScoutFlightRecord, reportFallbackRun } from "../../lib/core/broker/transport.ts";

const HELP_FLAGS = new Set(["--help", "-h"]);
const DEFAULT_ASK_DISPATCH_SETTLE_MS = 4_000;

function buildAskLinks(receipt: ScoutAskReceipt, env: NodeJS.ProcessEnv) {
  return buildFlightLinks({ ...receipt.ids, workId: receipt.workPageUnavailable ? undefined : receipt.ids.workId }, env);
}

export function renderScoutAskReceipt(value: {
  receipt: ScoutAskReceipt;
  replyMode: NonNullable<ScoutAskCommandOptions["replyMode"]>;
  flight?: ScoutFlightRecord | null;
  links?: ReturnType<typeof buildFlightLinks>;
  /** The machine named with `--on`, said first so the asker sees where the work landed. */
  onHost?: string;
  followUrl?: string;
}): string {
  const { ids } = value.receipt;
  const bindingRef = renderBindingRef(ids.bindingRef);
  const pieces = [
    value.onHost ? `On ${value.onHost}` : null,
    ids.targetAgentId ? `${value.onHost ? "routed" : "Routed"} to ${ids.targetAgentId}` : value.onHost ? "ask queued" : "Ask queued",
    renderScoutAskHarness(value.receipt, value.flight),
    bindingRef,
    ids.flightId ? `task ${ids.invocationId ?? ids.flightId}` : null,
    ids.conversationId ? renderConversationRoute(ids.conversationId) : null,
    ids.sessionAlias ? `alias ${ids.sessionAlias}` : null,
  ].filter((piece): piece is string => Boolean(piece));
  const waitRef = bindingRef ?? ids.invocationId ?? ids.flightId;
  const delivery = renderScoutAskDeliveryStatus(value.flight);
  const terminal = value.flight && ["completed", "failed", "cancelled"].includes(value.flight.state);
  return [
    `${pieces.join(" · ")}.`,
    delivery,
    value.replyMode === "notify" && !terminal ? "Scout will surface the completion when it arrives." : null,
    value.receipt.workPageUnavailable ? "Work was recorded, but its page is unavailable on this broker." : null,
    value.receipt.machine ? formatAskMachineNote(value.receipt.machine) : null,
    (value.followUrl || value.links?.work) ? `Follow the task: ${value.followUrl || value.links?.work}` : null,
    waitRef ? `Follow: scout wait ${quoteWaitReference(waitRef)} --timeout 600` : "No wait reference returned; inspect the ask receipt.",
  ].filter((line): line is string => Boolean(line)).join("\n");
}

function renderScoutAskHarness(receipt: ScoutAskReceipt, flight?: ScoutFlightRecord | null): string {
  const trace = flightSessionTrace(flight).at(-1);
  // A receipt may describe an earlier session. Do not carry its observed
  // harness across a newer dispatch without matching session identity.
  const receiptResolution = receipt.executionResolution;
  const resolution = trace
    ? trace.executionResolution ?? (receiptResolution?.sessionId === trace.sessionId ? receiptResolution : undefined)
    : receiptResolution;
  const harness = resolution?.harness;
  const metadataHarness = typeof flight?.metadata?.harness === "string" && flight.metadata.harness.trim()
    ? flight.metadata.harness.trim()
    : undefined;
  const name = harness?.observed ?? trace?.harness ?? metadataHarness ?? harness?.resolved ?? harness?.requested;
  if (!name) {
    const terminal = flight && ["completed", "failed", "cancelled"].includes(flight.state);
    if (!terminal) return "harness pending";
    return "harness unconfirmed";
  }
  const evidence = harness?.observed ? "observed" : (trace?.harness || metadataHarness) ? "dispatched" : harness?.resolved ? "selected" : "requested; unconfirmed";
  const differences = [
    harness?.requested && harness.requested !== name ? `requested ${harness.requested}` : null,
    harness?.resolved && harness.resolved !== name && harness.resolved !== harness.requested ? `selected ${harness.resolved}` : null,
  ].filter(Boolean);
  return `harness ${name} (${[evidence, ...differences].join("; ")})`;
}

function quoteWaitReference(ref: string): string {
  return /^[a-zA-Z0-9_.:-]+$/.test(ref) ? ref : "'" + ref.replace(/'/g, "'\\''") + "'";
}

function renderScoutAskDeliveryStatus(
  flight?: ScoutFlightRecord | null,
): string | null {
  if (!flight) {
    return null;
  }

  const detail = flight.error ?? flight.summary ?? flight.output;
  const renderedDetail = detail ? ` ${detail}` : "";
  if (flight.state === "running" || flight.state === "waiting") {
    return `Dispatch acknowledged:${renderedDetail}`;
  }
  if (flight.state === "completed") {
    return `Completed:${renderedDetail}`;
  }
  if (flight.state === "failed" || flight.state === "cancelled") {
    return `Dispatch ${flight.state}:${renderedDetail}`;
  }
  if (flight.state === "queued" && isStoredUntilOnlineFlight(flight)) {
    return `Queued until target is online:${renderedDetail}`;
  }
  if (flight.state === "queued" || flight.state === "waking") {
    return `Dispatch ${flight.state}:${renderedDetail}`;
  }
  return `Dispatch state ${flight.state}:${renderedDetail}`;
}

function renderScoutTargetLabel(targetLabel: string): string {
  const trimmed = targetLabel.trim();
  if (
    trimmed.startsWith("@")
    || /^(?:ref|session|target|target-handle|target_handle|channel):/i.test(trimmed)
    || /^broadcast$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return `@${trimmed}`;
}

function renderScoutUpCommand(projectRoot: string): string {
  return `scout up "${projectRoot}"`;
}

function renderAmbiguousCandidate(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

function renderConversationRoute(conversationId?: string): string {
  if (!conversationId) {
    return "conversation";
  }
  return conversationId.startsWith("dm.")
    ? `DM ${conversationId}`
    : `conversation ${conversationId}`;
}

function waitReferenceForFlight(flight: ScoutFlightRecord): string {
  return flight.invocationId || flight.id;
}

function isStoredUntilOnlineFlight(flight: ScoutFlightRecord): boolean {
  const dispatchOutcome = flight.metadata?.dispatchOutcome;
  if (
    dispatchOutcome
    && typeof dispatchOutcome === "object"
    && !Array.isArray(dispatchOutcome)
    && (dispatchOutcome as { status?: unknown }).status === "queued_until_online"
  ) {
    return true;
  }
  return /will deliver when online|message stored/i.test(flight.summary ?? "");
}

function isSettledInitialDispatchFlight(flight: ScoutFlightRecord): boolean {
  if (flight.state === "running"
    || flight.state === "waiting"
    || flight.state === "completed"
    || flight.state === "failed"
    || flight.state === "cancelled") {
    return true;
  }
  return flight.state === "queued";
}

export async function loadInitialScoutAskFlight(
  brokerUrl: string,
  flightId: string,
  timeoutMs = DEFAULT_ASK_DISPATCH_SETTLE_MS,
  loadFlight: typeof loadScoutFlight = loadScoutFlight,
): Promise<ScoutFlightRecord | null> {
  const deadline = Date.now() + timeoutMs;
  let latest: ScoutFlightRecord | null = null;
  while (Date.now() < deadline) {
    latest = await loadFlight(brokerUrl, flightId);
    if (!latest || isSettledInitialDispatchFlight(latest)) {
      return latest;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return latest ?? await loadFlight(brokerUrl, flightId);
}

function renderBindingRef(bindingRef?: string | null): string | null {
  if (!bindingRef) {
    return null;
  }
  return bindingRef.startsWith("ref:") ? bindingRef : `ref:${bindingRef}`;
}

export function formatScoutAskReceiptError(
  receipt: ScoutAskReceipt,
  targetLabel: string | undefined,
): string {
  const renderedTarget = targetLabel
    ? renderScoutTargetLabel(targetLabel)
    : "the requested project";
  if (receipt.state === "ambiguous") {
    const selectors = (receipt.candidates ?? [])
      .slice(0, 3)
      .map((candidate) => candidate.selector)
      .filter((selector) => selector.length > 0);
    if (selectors.length > 0) {
      const example = selectors[0]!;
      return `target ${renderedTarget} matches multiple agents; nothing was sent. Retry with one of: ${selectors.join(", ")} (e.g. \`scout ask --to ${example} ...\`).`;
    }
    return receipt.next?.reason
      ? `${receipt.next.reason} Nothing was sent.`
      : `target ${renderedTarget} matches multiple agents; nothing was sent. Re-run with a fully qualified @handle or exact session:<id> to disambiguate.`;
  }
  if (receipt.error && receipt.error.code !== "target_unroutable") {
    return receipt.error.message;
  }
  if (receipt.next) {
    return `target ${renderedTarget} is not currently routable; nothing was sent. ${receipt.next.reason}`;
  }
  if (receipt.error) {
    const why = receipt.error.message.trim();
    return `target ${renderedTarget} is not currently routable; nothing was sent. ${why.charAt(0).toUpperCase()}${why.slice(1).replace(/\.?$/u, ".")}`;
  }
  return `target ${renderedTarget} is not currently routable; nothing was sent.`;
}

export function formatScoutAskRoutingError(
  result: Pick<ScoutAskResult, "targetDiagnostic">,
  targetLabel: string,
): string {
  const renderedTarget = renderScoutTargetLabel(targetLabel);
  const diagnostic = result.targetDiagnostic;

  if (diagnostic?.state === "ambiguous") {
    const rendered = diagnostic.candidates
      .slice(0, 3)
      .map((candidate) =>
        renderAmbiguousCandidate(candidate.label || candidate.agentId),
      )
      .filter((label) => label.length > 0);
    if (rendered.length > 0) {
      return `target ${renderedTarget} matches multiple agents: ${rendered.join(", ")}. Re-run with the fully qualified form (e.g. \`scout ask --to ${rendered[0]!.replace(/^@/, "")} ...\`).`;
    }
    if (diagnostic.detail) {
      return `${diagnostic.detail} Nothing was sent.`;
    }
    return `target ${renderedTarget} matches multiple agents; nothing was sent. Re-run with a fully qualified @handle to disambiguate.`;
  }

  if (diagnostic?.state === "discovered") {
    if (diagnostic.projectRoot) {
      return `target ${renderedTarget} is discovered but not online yet; nothing was sent. Start it with \`${renderScoutUpCommand(diagnostic.projectRoot)}\` or wait for it to come online.`;
    }
    return `target ${renderedTarget} is discovered but not online yet; nothing was sent. Run \`scout who\` to inspect the target, then start its project before retrying.`;
  }

  if (diagnostic?.state === "offline") {
    if (diagnostic.projectRoot) {
      return `target ${renderedTarget} is offline; nothing was sent. Start it with \`${renderScoutUpCommand(diagnostic.projectRoot)}\` or bring it back online before retrying.`;
    }
    return `target ${renderedTarget} is offline; nothing was sent. Run \`scout who\` to inspect the target before retrying.`;
  }

  if (diagnostic?.state === "unavailable") {
    const runtime = diagnostic.transport ? ` (${diagnostic.transport})` : "";
    const wakePolicy = diagnostic.wakePolicy ? ` [wake:${diagnostic.wakePolicy}]` : "";
    return `target ${renderedTarget} is known but currently unavailable${runtime}${wakePolicy}; nothing was sent. ${diagnostic.detail}`;
  }

  if (diagnostic?.state === "unknown") {
    return `there is no ${renderedTarget}; nothing was sent.`;
  }

  if (diagnostic?.state === "invalid" || diagnostic?.state === "missing") {
    return `${diagnostic.detail}; nothing was sent.`;
  }

  return `target ${renderedTarget} is not currently routable; nothing was sent.`;
}

export async function runAskCommand(
  context: ScoutCommandContext,
  args: string[],
): Promise<void> {
  if (hasHelpFlagBeforeSeparator(args)) {
    context.output.writeText(renderAskCommandHelp());
    return;
  }

  const options = parseAskCommandOptions(
    args,
    defaultScoutContextDirectory(context),
  );
  await runAskWithOptions(context, options);
}

export async function resolveCrewRoleForAskOptions(
  options: ScoutAskCommandOptions,
  context: ScoutCommandContext,
  resolveRole: typeof resolveCliCrewRoleForAsk = resolveCliCrewRoleForAsk,
): Promise<ScoutAskCommandOptions> {
  if (!options.role) {
    return options;
  }
  // Explicit runtime/harness/profile or explicit target (--to / existing handle) always takes precedence.
  if (
    options.targetLabel
    || options.existingTargetHandle
    || options.runtimeLiteral
    || options.harness
    || options.runtimeProfile
  ) {
    return { ...options, role: undefined };
  }

  const currentDirectory = options.currentDirectory ?? defaultScoutContextDirectory(context);
  const resolved = await resolveRole(options.role, {
    currentDirectory,
    env: context.env,
  });
  if (!resolved.ok) {
    throw new ScoutCliError(resolved.error);
  }

  return {
    ...options,
    harness: resolved.selectedSpec.harness,
    model: options.model ?? resolved.selectedSpec.model,
    reasoningEffort: options.reasoningEffort ?? resolved.selectedSpec.reasoningEffort,
    runtimeLiteral: resolved.selectedRuntime,
    ...(resolved.selectedHost && !options.onHost ? { onHost: resolved.selectedHost } : {}),
    projectPath: options.projectPath ?? currentDirectory,
    session: options.session ?? "new",
    executionSource: {
      ...(options.executionSource ?? {}),
      harness: options.executionSource?.harness ?? "literal",
      ...(options.model ?? resolved.selectedSpec.model
        ? { model: options.executionSource?.model ?? "literal" }
        : {}),
      ...(options.reasoningEffort ?? resolved.selectedSpec.reasoningEffort
        ? { reasoningEffort: options.executionSource?.reasoningEffort ?? "literal" }
        : {}),
    },
  };
}

export async function runAskWithOptions(
  context: ScoutCommandContext,
  rawOptions: ScoutAskCommandOptions,
  deps: {
    askHandler?: ScoutAskHandler;
    outboundA2AAsk?: typeof runOutboundA2AAsk;
    resolveCrewRole?: typeof resolveCliCrewRoleForAsk;
    brokerUrl?: string;
    waitForFlight?: typeof waitForScoutFlight;
    loadFlight?: typeof loadScoutFlight;
    directFallbackRunner?: DirectHarnessRunner;
    runtimeRetry?: AskRuntimeRetryOptions;
    reportFallbackRun?: FallbackRunReporter;
    reconcileRequestReceipt?: (requestId: string, requesterId: string) => Promise<ScoutAskReceipt | null>;
  } = {},
): Promise<void> {
  const options = await resolveCrewRoleForAskOptions(
    rawOptions,
    context,
    deps.resolveCrewRole ?? resolveCliCrewRoleForAsk,
  );
  const askHandler = deps.askHandler ?? scoutAskHandler;
  if ((options.targets?.length ?? 0) > 1) {
    if (options.runContract !== undefined) throw new ScoutCliError("--run-contract requires one recipient");
    const uniqueTargets = [...new Set(options.targets)];
    const remoteTargets = uniqueTargets.filter((target) => isRemoteA2AUrl(target));
    if (options.a2aToken && remoteTargets.length > 1) {
      const origins = new Set(remoteTargets.map((target) => new URL(target).origin));
      if (origins.size > 1) {
        throw new ScoutCliError("Explicit --a2a-token cannot be reused across multiple distinct remote A2A origins.");
      }
    }
    const requestId = options.requestId ?? `ask-${randomUUID()}`;
    const results: Array<{ target: string; accepted: boolean; receipt?: unknown; error?: string }> = [];
    for (const target of uniqueTargets) {
      let receipt: unknown;
      try {
        await runAskWithOptions({ ...context, output: { ...context.output,
          writeValue: (value: unknown) => { receipt = value; }, writeText: () => {} } }, {
          ...options, targets: undefined, targetLabel: target,
          requestId: `ask-${createHash("sha256").update(JSON.stringify([requestId, target])).digest("hex")}`,
        }, deps);
        const accepted = !(receipt && typeof receipt === "object" && "ok" in receipt && receipt.ok === false);
        results.push({ target, accepted, receipt });
      } catch (error) { results.push({ target, accepted: false, error: error instanceof Error ? error.message : String(error) }); }
    }
    context.output.writeValue({ requestId, results }, value => value.results.map(result =>
      result.receipt && typeof result.receipt === "object" && "transport" in result.receipt && result.receipt.transport === "a2a"
        ? renderRemoteReceipt(result.receipt as ReturnType<typeof remoteReceipt>)
        : `${result.target}: ${result.accepted ? "task accepted" : result.error}`).join("\n"));
    if (results.some(result => !result.accepted)) throw new Error("Some targets rejected the ask; inspect per-target receipts. Do not resubmit accepted targets.");
    return;
  }
  const currentDirectory =
    options.currentDirectory ?? defaultScoutContextDirectory(context);
  const senderId = await resolveScoutSenderId(
    resolveHumanAskSenderName(options.agentName, context.env),
    currentDirectory,
    context.env,
  );
  const runContract = options.runContract === undefined ? undefined
    : parseRunContractInput(readRunContract(context.cwd, options.runContract), { ask: true, executionMode: options.executionMode, workload: options.workload });
  if (runContract && (options.task?.operator || options.task?.ref || options.task?.continue || options.task?.fyi
    || (options.targetLabel && isRemoteA2AUrl(options.targetLabel)))) {
    throw new ScoutCliError("--run-contract requires a new Scout agent ask");
  }
  const rawBody = await resolvePromptBody(options);
  let contextSplice: Awaited<ReturnType<typeof buildCallerContextSplice>> = null;
  if (options.attachDiff !== undefined || (options.attachFiles?.length ?? 0) > 0) {
    try {
      contextSplice = await buildCallerContextSplice({
        currentDirectory,
        attachDiff: options.attachDiff,
        attachFiles: options.attachFiles,
      });
    } catch (error) {
      if (error instanceof ContextSpliceError) {
        throw new ScoutCliError(error.message);
      }
      throw error;
    }
  }
  const body = appendContextSpliceToBody(rawBody, contextSplice);
  const callback = options.callbackFile ? await readTaskCallbackFile(options.callbackFile) : undefined;
  const decision = options.decisionFile ? await (await import("../../lib/core/decision-file.ts")).readDecisionFile(options.decisionFile) : undefined;
  const to = options.targetLabel;
  const replyMode = options.replyMode ?? "notify";
  const requestId = options.requestId ?? `ask-${randomUUID()}`;
  if (to && isRemoteA2AUrl(to)) {
    const outbound = deps.outboundA2AAsk ?? runOutboundA2AAsk;
    let effectiveToken: string | undefined;
    const persist = (result: Awaited<ReturnType<typeof outbound>>) => {
      try {
        saveRemoteTask(context.env, result, senderId, [options.a2aToken, effectiveToken]);
      } catch (error) {
        throw new ScoutCliError(`A2A state=${result.state}: receipt not saved; do not resubmit. ${String(error)}`);
      }
    };
    const remoteResult = await outbound({
      onTask: replyMode === "inline" ? persist : undefined,
      onEffectiveToken: token => { effectiveToken = token; },
      targetUrl: to,
      body,
      senderId,
      requestId,
      replyMode,
      timeoutSeconds: options.timeoutSeconds,
      bearerToken: options.a2aToken,
      issuerUrl: options.a2aIssuer,
      env: context.env,
    });
    persist(remoteResult);
    context.output.writeValue({ requestId, senderId, ...remoteReceipt(remoteResult) }, renderRemoteReceipt);
    if (!remoteResult.ok) process.exitCode = 1;
    return;
  }
  const target:
    | { to: string; projectPath?: never; runtimeProfile?: never; existingHandle?: never }
    | { to?: never; projectPath: string; runtimeProfile?: never; existingHandle?: never }
    | { to?: never; projectPath?: string; runtimeProfile: string; existingHandle?: never }
    | { to?: never; projectPath?: never; runtimeProfile?: never; existingHandle: string } =
    options.runtimeProfile
      ? {
          runtimeProfile: options.runtimeProfile,
          ...(options.projectPath ? { projectPath: options.projectPath } : {}),
        }
      : options.existingTargetHandle
      ? { existingHandle: options.existingTargetHandle }
      : options.projectPath && !to
      ? { projectPath: options.projectPath }
      : options.onHost?.trim().toLowerCase() === "cloud" && !to
      ? { projectPath: "cloud" }
      : { to: to ?? "" };
  context.stderr(`request ${requestId} (reuse with --request-id after an uncertain receipt)`);
  const callerSessionId = claimedSessionId(context.env);
  const askContextFor = (error: unknown, outcomeUncertain = false) => ({
    error,
    to,
    host: options.onHost,
    task: options.task,
    channel: options.channel,
    completion: options.completion,
    relation: options.relation,
    noDirectFallback: options.noDirectFallback,
    env: context.env,
    harness: options.harness,
    model: options.model,
    runtimeProfile: options.runtimeProfile,
    projectPath: options.projectPath,
    currentDirectory,
    placement: options.placement,
    executionMode: options.executionMode,
    workload: options.workload,
    sandbox: options.sandbox,
    outcomeUncertain,
    explicitRequestId: Boolean(options.requestId?.trim()),
  });
  const askCommand: ScoutAskCommand = {
    ...(runContract ? { runContract } : {}),
    requestId,
    task: { ...(options.task ?? { version: 1 }), ...(callback ? { callback } : {}), ...(decision ? { decision: decision.decision } : {}) },
    ...(decision?.images.length ? { decisionImages: decision.images } : {}),
    ...(options.image ? { image: await (await import("../../lib/core/task-image.ts")).readTaskImage(options.image) } : {}),
    completion: options.completion,
    relation: options.relation,
    senderId,
    senderResolution: options.agentName?.trim() && options.agentName.trim() !== "operator" ? "legacy" : "exact",
    ...target,
    ...(to && options.projectPath ? { sessionProjectPath: options.projectPath } : {}),
    body,
    channel: options.channel,
    harness: parseScoutHarness(options.harness),
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    placement: options.placement,
    ...(options.executionMode ? { executionMode: options.executionMode } : {}),
    ...(options.workload ? { workload: options.workload } : {}),
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    runtimeLiteral: options.runtimeLiteral,
    ...(options.role ? { crewRole: options.role } : {}),
    executionSource: options.executionSource,
    session: options.session,
    labels: options.labels,
    // The project agent's home endpoint can belong to a different harness.
    // Preserve the calling session instead of letting that endpoint answer for it.
    ...(resolveExplicitSessionId(context.env) ? { requesterSessionId: resolveExplicitSessionId(context.env)! } : {}),
    replyToSessionId: callerSessionId,
    ...(claimedSessionHarness(callerSessionId, context.env) ? { replyToSessionHarness: claimedSessionHarness(callerSessionId, context.env) } : {}),
    ...(context.env.TRACEPARENT ? { traceparent: context.env.TRACEPARENT } : {}),
    replyMode,
    currentDirectory,
    source: "scout-cli",
    ...(options.onHost ? { host: options.onHost } : {}),
    aliasScope: options.aliasProject || options.aliasHost ? {
      ...(options.aliasProject ? { projectRoot: options.aliasProject } : {}),
      ...(options.aliasHost ? { nodeId: options.aliasHost } : {}),
    } : undefined,
  };
  const effectiveBrokerUrl = deps.brokerUrl ?? resolveScoutBrokerUrl();
  const resolveReconcileRequesterId = () => resolveEffectiveAskRequesterId(effectiveBrokerUrl, askCommand);
  const reconcileReceipt = deps.reconcileRequestReceipt
    ? () => deps.reconcileRequestReceipt!(requestId, resolveReconcileRequesterId())
    : deps.askHandler
      ? undefined
      : () => recoverScoutAskRequestReceipt(effectiveBrokerUrl, {
          requestId,
          requesterId: resolveReconcileRequesterId(),
        });
  const {
    receipt: rawReceipt,
    failure: askFailure,
    trigger: brokerFallbackTrigger,
    outcomeUncertain,
  } = await askRuntimeWithRetry({
    ask: () => askHandler(askCommand),
    baseUrl: () => deps.brokerUrl ?? resolveScoutBrokerUrl(),
    canRetry: (error) => canRetryLocalAsk(askContextFor(error)),
    reconcileReceipt,
    retry: deps.runtimeRetry,
    onRetry: () => context.stderr("runtime did not answer; retrying the same request"),
  });
  if (brokerFallbackTrigger) {
    const fallbackPlan = runContract ? null : resolveDirectHarnessFallbackPlan(askContextFor(brokerFallbackTrigger, outcomeUncertain));
    if (fallbackPlan) {
      const fallback = await executeDirectHarnessFallback({
        plan: fallbackPlan,
        prompt: body,
        requestId,
        requesterId: senderId,
        env: context.env,
        logStderr: context.stderr,
        runner: deps.directFallbackRunner,
        // An ask that never went to the real runtime must not be recorded there.
        report: deps.reportFallbackRun ?? (deps.askHandler ? undefined
          : (run) => reportFallbackRun(deps.brokerUrl ?? resolveScoutBrokerUrl(), run)),
      });
      context.output.writeValue(
        { requestId, senderId, ...fallback },
        (value) => value.reply || value.error || value.stderr.trim() || `Direct ${value.harness} fallback exited with code ${value.exitCode}.`,
      );
      if (!fallback.ok) {
        process.exitCode = 1;
      }
      return;
    }
    if (askFailure) {
      if (outcomeUncertain) {
        const detail = askFailure instanceof Error ? askFailure.message : String(askFailure);
        throw new Error(
          `Ask outcome is uncertain for requestId ${requestId} after transport disconnect; do not launch a duplicate ask — retry with --request-id ${requestId} or run \`scout wait ${requestId}\` once the runtime is back. (${detail})`,
          { cause: askFailure },
        );
      }
      throw askFailure;
    }
  }

  const receipt = contextSplice ? { ...rawReceipt!, contextSplice: contextSplice.summary } : rawReceipt!;

  if (!receipt.ok) {
    throw new Error(formatScoutAskReceiptError(
      receipt,
      options.targetLabel
        ?? options.existingTargetHandle
        ?? renderBindingRef(options.task?.continue ?? options.task?.ref)
        ?? (options.runtimeProfile ? `profile:${options.runtimeProfile}` : undefined),
    ));
  }

  if (options.task?.fyi) {
    context.output.writeValue({ requestId, senderId, receipt }, value => `FYI recorded: ${value.receipt.ids.messageId}. No task was created.`);
    return;
  }

  if (options.task?.ref) {
    context.output.writeValue({ requestId, senderId, receipt }, value => options.task?.cancel
      ? `Task cancelled. Worker interrupted: ${value.receipt.workerInterrupted === true ? "yes" : "no"}.`
      : `Follow-up accepted for task ${value.receipt.ids.invocationId ?? options.task?.ref}.`);
    return;
  }
  context.stderr(
    `asking ${receipt.ids.targetAgentId ?? options.targetLabel ?? options.existingTargetHandle ?? options.runtimeProfile ?? (options.onHost && options.projectPath ? `${options.projectPath} on ${options.onHost}` : options.projectPath) ?? "target"} as ${senderId} via ${renderConversationRoute(receipt.ids.conversationId)}... (flight ${receipt.ids.flightId})`,
  );

  if (replyMode !== "inline") {
    // Notify returns the canonical durable receipt. Native startup and its
    // first status transition are observed through the returned handle.
    const flight = replyMode !== "notify" && receipt.ids.flightId && (deps.loadFlight || deps.brokerUrl || !deps.askHandler)
      ? await loadInitialScoutAskFlight(
          deps.brokerUrl ?? resolveScoutBrokerUrl(),
          receipt.ids.flightId,
          DEFAULT_ASK_DISPATCH_SETTLE_MS,
          deps.loadFlight,
        ).catch(() => null)
      : null;
    context.output.writeValue(
      {
        requestId,
        senderId,
        conversationId: receipt.ids.conversationId ?? null,
        messageId: receipt.ids.messageId ?? null,
        bindingRef: renderBindingRef(receipt.ids.bindingRef),
        receipt,
        replyMode,
        flight,
        links: buildAskLinks(receipt, context.env),
        ...(options.onHost ? { onHost: options.onHost } : {}),
      },
      renderScoutAskReceipt,
    );
    return;
  }

  if (!receipt.ids.flightId) throw new Error("Accepted task returned no task handle; inspect the receipt before retrying.");
  const brokerUrl = deps.brokerUrl ?? resolveScoutBrokerUrl();
  const inlineResult = await waitInlineForAskReceipt({
    receipt,
    brokerUrl,
    timeoutSeconds: options.timeoutSeconds,
    waitForFlight: deps.waitForFlight ?? waitForScoutFlight,
    getFlight: deps.loadFlight ?? loadScoutFlight,
    onUpdate: (_flight, detail) => context.stderr(detail),
  });
  const finalReceipt = inlineResult.receipt;
  const fallbackTarget = finalReceipt.ids.targetAgentId
    ?? options.targetLabel
    ?? options.existingTargetHandle
    ?? options.runtimeProfile
    ?? (options.onHost && options.projectPath ? `${options.projectPath} on ${options.onHost}` : options.projectPath)
    ?? "target";
  const completed: ScoutFlightRecord = inlineResult.flight ?? {
    id: finalReceipt.ids.flightId ?? receipt.ids.flightId,
    invocationId: finalReceipt.ids.invocationId ?? finalReceipt.ids.flightId ?? receipt.ids.flightId,
    requesterId: senderId,
    targetAgentId: fallbackTarget,
    state: inlineResult.wait.status === "terminal_failure" ? "failed" : "queued",
    ...(inlineResult.wait.error ? { error: inlineResult.wait.error } : {}),
  };
  const timedOut = inlineResult.wait.status === "timed_out";

  context.output.writeValue(
    {
      requestId,
      senderId,
      conversationId: finalReceipt.ids.conversationId ?? null,
      messageId: finalReceipt.ids.messageId ?? null,
      bindingRef: renderBindingRef(finalReceipt.ids.bindingRef),
      receipt: finalReceipt,
      flight: completed,
      timedOut,
      wait: inlineResult.wait,
      links: buildAskLinks(finalReceipt, context.env),
      output: renderScoutAskInlineResult({
        conversationId: finalReceipt.ids.conversationId ?? null,
        messageId: finalReceipt.ids.messageId ?? null,
        bindingRef: renderBindingRef(finalReceipt.ids.bindingRef),
        sessionAlias: finalReceipt.ids.sessionAlias ?? null,
        flight: completed,
        timedOut,
        wait: inlineResult.wait,
      }),
    },
    (value) => {
      if (value.receipt.ok && value.wait.status === "completed" && value.output.trim() && !value.receipt.workPageUnavailable) {
        return value.output;
      }
      return [
        value.output,
        value.receipt.workPageUnavailable ? "Work was recorded, but its page is unavailable on this broker." : null,
        value.links.work ? `Follow the task: ${value.links.work}` : null,
      ].filter(Boolean).join("\n");
    },
  );
  if (!finalReceipt.ok) {
    process.exitCode = 1;
  }
}

function renderScoutAskInlineResult(value: {
  conversationId?: string | null;
  messageId?: string | null;
  bindingRef?: string | null;
  sessionAlias?: string | null;
  flight: ScoutFlightRecord;
  timedOut?: boolean;
  wait?: ScoutAskWaitSummary;
}): string {
  if (value.flight.state === "completed") {
    return value.flight.output ?? value.flight.summary ?? "";
  }

  const handoff = value.wait?.handedOffFromFlightId
    ? `handed off from ${value.wait.handedOffFromFlightId}`
    : null;

  if (value.wait?.status === "terminal_failure") {
    const pieces = [
      `failed ${value.flight.targetAgentId}`,
      `state ${value.wait.flightState ?? value.flight.state}`,
      `flight ${value.flight.id}`,
      handoff,
      value.conversationId ? renderConversationRoute(value.conversationId) : null,
      value.sessionAlias ? `alias ${value.sessionAlias}` : null,
      value.bindingRef,
    ].filter((piece): piece is string => Boolean(piece));
    return `${pieces.join(" · ")}: ${value.wait.error ?? value.flight.error ?? value.flight.summary ?? "flight failed"}.`;
  }

  if (value.wait?.status === "transport_error") {
    const pieces = [
      `accepted ${value.flight.targetAgentId}`,
      `flight ${value.flight.id}`,
      handoff,
      value.conversationId ? renderConversationRoute(value.conversationId) : null,
      value.sessionAlias ? `alias ${value.sessionAlias}` : null,
      value.bindingRef,
    ].filter((piece): piece is string => Boolean(piece));
    return `${pieces.join(" · ")}. Wait failed due to transport error: ${value.wait.error ?? "wait failed"}. Task may still be open. Next: scout wait ${waitReferenceForFlight(value.flight)} --timeout 600.`;
  }

  const timedOut = value.wait?.status === "timed_out" || value.timedOut === true;
  const acknowledgedState = value.flight.state === "running" || value.flight.state === "waiting";
  const pieces = [
    timedOut
      ? `${acknowledgedState ? `still ${value.flight.state}` : "not yet acknowledged"} ${value.flight.targetAgentId} (timed out after ${value.wait?.timeoutSeconds ?? DEFAULT_INLINE_ASK_TIMEOUT_SECONDS}s; task remains open)`
      : `acknowledged ${value.flight.targetAgentId}`,
    `state ${value.flight.state}`,
    `flight ${value.flight.id}`,
    handoff,
    value.conversationId ? renderConversationRoute(value.conversationId) : null,
    value.sessionAlias ? `alias ${value.sessionAlias}` : null,
    value.bindingRef,
  ].filter((piece): piece is string => Boolean(piece));
  return `${pieces.join(" · ")}. Next: scout wait ${waitReferenceForFlight(value.flight)} --timeout 600.`;
}

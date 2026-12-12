import { remoteReceipt, renderRemoteReceipt, saveRemoteTask } from "../../lib/core/a2a/receipts.ts";
import { claimedSessionHarness, claimedSessionId } from "../../lib/core/broker/sender.js";
import { resolveExplicitSessionId } from "../../mcp/providers-service.ts";
import { flightSessionTrace } from "@openscout/protocol";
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
import { readTaskCallbackFile, resolvePromptBody } from "../input-file.ts";
import { scoutAskHandler, type ScoutAskHandler } from "../../lib/core/broker/ask.ts";
import {
  appendContextSpliceToBody,
  buildCallerContextSplice,
  ContextSpliceError,
} from "../../lib/core/broker/context-splice.ts";
import { isRemoteA2AUrl, runOutboundA2AAsk } from "../../lib/core/a2a/outbound.ts";
import { resolveCliCrewRoleForAsk } from "../../lib/core/crew/service.ts";
import type {
  ScoutAskReceipt,
  ScoutAskWaitSummary,
} from "../../lib/core/broker/ask-types.ts";
import {
  DEFAULT_INLINE_ASK_TIMEOUT_SECONDS,
  MAX_INLINE_ASK_TIMEOUT_SECONDS,
  waitInlineForAskReceipt,
} from "../../lib/core/broker/ask-inline.ts";
import {
  loadScoutFlight,
  parseScoutHarness,
  resolveHumanAskSenderName,
  resolveScoutBrokerUrl,
  resolveScoutSenderId,
  type ScoutAskResult,
  type ScoutFlightRecord,
  waitForScoutFlight,
} from "../../lib/core/broker/service.ts";

const HELP_FLAGS = new Set(["--help", "-h"]);
const DEFAULT_ASK_DISPATCH_SETTLE_MS = 4_000;

export function renderAskCommandHelp(): string {
  return [
    'Usage: scout ask (<https://a2a-url> | --to <agent|https://...> | --operator | --channel <name> --fyi | --project <path> | --ref <task> | --continue <task>) [flags] "message"',
    "", "Ask creates a task and returns on acceptance, not completion. Use scout wait <handle> to wait.",
    "  --to <agent>          recipient; repeat for one independent task/receipt per target",
    "  --project <path>      capability route; add --harness, --model, --effort, or --on <host>",
    "  --ref <task>          add context before agent dispatch; an active turn refuses --ref",
    "  --ref <task> --cancel explicitly cancel; receipt reports worker interruption",
    "  --continue <task>     successor to a completed, failed, or cancelled task",
    "  --fyi                 deliberate no-answer message; no task/work record",
    "  --operator            human-owned task; notification always requested",
    "  --option <choice>     operator answer choices; repeatable",
    "  --default-action <X>  proceed with X at the answer deadline unless answered",
    "  --window <seconds>    default-action answer window (default 1800 seconds)",
    "  --permission          blocking operator permission request (needs --operator)",
    "  --skill <name>        ask the agent to use this skill on its machine",
    "  --because <reason>    why you ask; rides on any ask (operator: the blocked reason)",
    "  --notify              operator FYI: push. Agent task: tell the operator when it is done",
    "                        (Ready, with Continue or Hold). Use it only for work the operator",
    "                        is waiting on, not to make an ask asynchronous",
    "  --image <path>        attach PNG, JPEG, GIF, or WebP evidence",
    "  --subject show:<itemId>:<showId>  operator ask about one shown render; use the",
    "                        itemId and id that scout show returned",
    "  --decision <file>     operator decision card: our JSON shape or one decision-pack",
    "                        pack.json decision (<file>#<id> picks one). Pictures upload as",
    "                        attachments; labels become --option. See docs/agent/decision-cards.agent.md",
    "  --prompt-file <path>  read the message from a UTF-8 file (--body-file also accepted)",
    "  --attach-diff[=<rev>] splice caller-side git diff (HEAD or rev range) with SHA-256 seal",
    "  --attach-file <path>  splice caller-side repo-contained file into the ask; repeatable",
    "  --label <label>      attach a searchable task label; repeatable",
    `  --reply-mode <notify|inline|none>  notify means acceptance, NOT operator push; inline waits briefly (default ${DEFAULT_INLINE_ASK_TIMEOUT_SECONDS}s, max ${MAX_INLINE_ASK_TIMEOUT_SECONDS}s)`,
    "  --callback <file>     a JavaScript module the worker's runtime runs when the task",
    "                        ends; its default export gets { result, scout }. result has",
    "                        taskId, state, reply and files; scout.open(path) opens an",
    "                        html, pdf or image file. Sandboxed: no file, process, network",
    "                        or imports. The file is read and sent with the ask",
    "  --request-id <id>     local retries only; remote sends always use a fresh message ID",
    "",
    "Remote A2A: use an HTTPS URL first or --to <url>. Use -- before a URL used as local prompt text.",
    "  Allowed: --as, --request-id, --prompt-file/--body-file, --reply-mode, --no-wait,",
    "  --timeout (inline only), and one credential option. No local routes, execution flags,",
    "  labels, attachments, callbacks, operator options or --notify. URLs must be credential-free.",
    "  --a2a-token <bearer>  explicit token (prefer OPENSCOUT_A2A_TOKEN + OPENSCOUT_A2A_TOKEN_ORIGIN;",
    "                        without an origin, the environment token is only for https://a2a.openscout.app)",
    "  --a2a-issuer <url>    exchange a workload grant (or set OPENSCOUT_A2A_ISSUER)",
    "  Resume via scout status <taskId> or scout wait <taskId> with environment credentials.",
    "  Do not retry a remote ask to resume it: even the same request ID can duplicate work.",
    "",
    "  --completion explicit require an explicit final reply on an exact local recipient",
    "  --join-to <task>      child of an active explicit-completion task",
    "  --continue-for <task> continuation obligation on an active parent, NOT --continue",
    "  --placement <background|foreground|attached|sandboxed>  new-session placement",
    "  --execution-mode <work|workload>  ad-hoc operator work (default) vs systematic workload",
    "  --workload <slug>     logical workload slug (implies --execution-mode workload; scopes WAG wl_...)",
    "  --sandbox <profile|none>  run inside a configured sandbox profile (or none to opt out)",
    "  --runtime <harness[/model[/effort]]> or --profile <name>  runtime selection",
    "  --role <role>         crew role slot from crew.json (walks fallback; explicit --runtime or --to wins)",
    "Unknown flags are errors. Routing modes cannot be combined. Message text never cancels work.",
    "An automatic final turn still answers the task; do not also call reply.",
    "", "Examples:",
    '  scout ask --to reviewer "review the parser"',
    '  scout ask https://a2a.openscout.app/@alice/reviewer "review PR #42"',
    '  scout ask --project ../app --harness codex "run the suite"',
    '  scout ask --runtime antigravity/gemini-4-neon/high "review the diff"',
    '  scout ask --to researcher --callback ./open-page.js "write the study as an html page"',
    "    where open-page.js is: export default ({ result, scout }) => scout.open(result.files[0]);",
    '  scout ask --ref inv-123 "scope change: skip the tests"',
    '  scout ask --continue inv-123 "port the fix"',
    '  scout ask --operator --option yes --option no "Ship to production?"',
    '  scout ask --operator --fyi --notify "Production is down" --image ./graph.png',
    '  scout ask --operator --decision ./card.json "Which pricing table ships?"',
    '  scout ask --channel shared --fyi "Deploy done"',
    '  scout reply --ref inv-123 "Two findings, one blocking"',
  ].join("\n");
}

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
): Promise<ScoutFlightRecord | null> {
  const deadline = Date.now() + timeoutMs;
  let latest: ScoutFlightRecord | null = null;
  while (Date.now() < deadline) {
    latest = await loadScoutFlight(brokerUrl, flightId);
    if (!latest || isSettledInitialDispatchFlight(latest)) {
      return latest;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return latest ?? await loadScoutFlight(brokerUrl, flightId);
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
  } = {},
): Promise<void> {
  const options = await resolveCrewRoleForAskOptions(
    rawOptions,
    context,
    deps.resolveCrewRole ?? resolveCliCrewRoleForAsk,
  );
  const askHandler = deps.askHandler ?? scoutAskHandler;
  if ((options.targets?.length ?? 0) > 1) {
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
  const decision = options.decisionFile ? await (await import("../decision-file.ts")).readDecisionFile(options.decisionFile) : undefined;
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
      : options.projectPath
      ? { projectPath: options.projectPath }
      : { to: to ?? "" };
  context.stderr(`request ${requestId} (reuse with --request-id after an uncertain receipt)`);
  const callerSessionId = claimedSessionId(context.env);
  const rawReceipt = await askHandler({
    requestId,
    task: { ...(options.task ?? { version: 1 }), ...(callback ? { callback } : {}), ...(decision ? { decision: decision.decision } : {}) },
    ...(decision?.images.length ? { decisionImages: decision.images } : {}),
    ...(options.image ? { image: await (await import("../task-image.ts")).readTaskImage(options.image) } : {}),
    completion: options.completion,
    relation: options.relation,
    senderId,
    senderResolution: options.agentName?.trim() && options.agentName.trim() !== "operator" ? "legacy" : "exact",
    ...target,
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
  });
  const receipt = contextSplice ? { ...rawReceipt, contextSplice: contextSplice.summary } : rawReceipt;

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
    const flight = replyMode !== "notify" && receipt.ids.flightId
      ? await loadInitialScoutAskFlight(resolveScoutBrokerUrl(), receipt.ids.flightId)
        .catch(() => null)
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
    (value) => [value.output,
      value.receipt.workPageUnavailable ? "Work was recorded, but its page is unavailable on this broker." : null,
      value.links.work ? `Follow the task: ${value.links.work}` : null].filter(Boolean).join("\n"),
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
  const pieces = [
    timedOut
      ? `not yet acknowledged ${value.flight.targetAgentId} (timed out after ${value.wait?.timeoutSeconds ?? DEFAULT_INLINE_ASK_TIMEOUT_SECONDS}s; task remains open)`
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

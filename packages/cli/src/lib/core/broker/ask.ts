import { validateTaskAsk } from "@openscout/protocol";
import { basename, resolve } from "node:path";

import {
  normalizeScoutSessionHost,
  parseScoutComposerRouteTarget,
  flightCompletion,
  resolveRuntimeProfileFromTo,
  type ScoutRouteTarget,
} from "@openscout/protocol";
import { ScoutBrokerHttpError } from "@openscout/runtime/client";
import { findNearestProjectRoot } from "@openscout/runtime/setup";

import { deliverScoutAsk, type ScoutAskResult } from "./service.ts";
import type { ScoutFlightRecord } from "./transport.ts";
import { nativeSessionUuid } from "./ask-types.ts";
import type {
  ScoutAskCommand,
  ScoutAskError,
  ScoutAskNextCall,
  ScoutAskReceipt,
  ScoutAskReceiptCandidate,
  ScoutAskSenderContext,
} from "./ask-types.ts";

const MAX_AMBIGUOUS_RECEIPT_CANDIDATES = 3;

function buildAmbiguousReceiptCandidates(
  diagnostic: ScoutAskDeliveryResult["targetDiagnostic"],
): ScoutAskReceiptCandidate[] {
  if (!diagnostic || diagnostic.state !== "ambiguous" || !Array.isArray(diagnostic.candidates)) {
    return [];
  }
  const normalizedLabelCounts = new Map<string, number>();
  for (const candidate of diagnostic.candidates) {
    const cleanLabel = candidate.label?.trim().replace(/^@+/u, "") ?? "";
    if (cleanLabel) {
      normalizedLabelCounts.set(cleanLabel.toLowerCase(), (normalizedLabelCounts.get(cleanLabel.toLowerCase()) ?? 0) + 1);
    }
  }
  const seenAgentIds = new Set<string>();
  const out: ScoutAskReceiptCandidate[] = [];
  for (const candidate of diagnostic.candidates) {
    const agentId = candidate.agentId?.trim();
    if (!agentId || seenAgentIds.has(agentId)) continue;
    seenAgentIds.add(agentId);
    const rawLabel = candidate.label?.trim();
    const cleanLabel = rawLabel?.replace(/^@+/u, "") ?? "";
    const labelIsUnique = Boolean(cleanLabel)
      && (normalizedLabelCounts.get(cleanLabel.toLowerCase()) ?? 0) === 1;
    // Prove route equivalence through the canonical protocol parser: only emit
    // a bare label when it does NOT promote to a runtime profile and parses back
    // as an exact `agent_label` for the same label (never `agent_id`, `session_id`,
    // `binding_ref`, `route_alias`, `project_path`, etc.). Otherwise emit `id:<agentId>`.
    const parsedLabel = cleanLabel ? parseScoutComposerRouteTarget(cleanLabel) : null;
    const safeForDirectTo = labelIsUnique
      && resolveRuntimeProfileFromTo(cleanLabel) === null
      && !/^https?:\/\//iu.test(cleanLabel)
      && parsedLabel?.kind === "agent_label"
      && parsedLabel.label.replace(/^@+/u, "").toLowerCase() === cleanLabel.toLowerCase();
    const selector = safeForDirectTo ? cleanLabel : `id:${agentId}`;
    out.push({
      selector,
      agentId,
      ...(rawLabel ? { label: rawLabel } : {}),
    });
    if (out.length >= MAX_AMBIGUOUS_RECEIPT_CANDIDATES) break;
  }
  return out;
}

export type ScoutAskHandler = (
  command: ScoutAskCommand,
  /** Set by the serving transport, never by tool input. */
  brokerUrl?: string,
) => Promise<ScoutAskReceipt>;

function compactSenderContext(
  input: ScoutAskSenderContext,
): ScoutAskSenderContext {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined && value !== ""),
  ) as ScoutAskSenderContext;
}

export async function buildScoutAskSenderContext(input: {
  senderId: string;
  currentDirectory: string;
  lastTargetId?: string;
}): Promise<ScoutAskSenderContext> {
  const projectRoot = await findNearestProjectRoot(input.currentDirectory);
  return compactSenderContext({
    agentId: input.senderId,
    project: projectRoot ? basename(projectRoot) : undefined,
    cwd: input.currentDirectory,
    worktree: "unknown",
    lastTargetId: input.lastTargetId,
  });
}

function receiptStateFromFlight(
  flight: ScoutFlightRecord | undefined,
): ScoutAskReceipt["state"] {
  if (!flight) {
    return "failed";
  }
  if (flight.state === "completed") {
    return "completed";
  }
  if (flight.state === "failed" || flight.state === "cancelled") {
    return "failed";
  }
  return "queued";
}

function compactAskIds(ids: ScoutAskReceipt["ids"]): ScoutAskReceipt["ids"] {
  return Object.fromEntries(
    Object.entries(ids).filter(([, value]) => value !== undefined && value !== ""),
  ) as ScoutAskReceipt["ids"];
}

type ScoutAskDeliveryResult = {
  usedBroker: boolean;
  accepted?: boolean;
  deliveryMessage?: import("@openscout/protocol").MessageRecord;
  targetAgentId?: string;
  targetSessionId?: string;
  flight?: ScoutFlightRecord;
  conversationId?: string;
  messageId?: string;
  bindingRef?: string;
  sessionAlias?: string;
  executionResolution?: ScoutAskReceipt["executionResolution"];
  workItem?: ScoutAskResult["workItem"];
  workPageUnavailable?: true;
  targetDiagnostic?: ScoutAskResult["targetDiagnostic"];
  preflightFailure?: ScoutAskResult["preflightFailure"];
};

type ScoutAskResolvedTarget = {
  target: ScoutRouteTarget;
  display: string;
};

function nextCallForAskFailure(input: {
  target: ScoutAskResolvedTarget;
  result: ScoutAskDeliveryResult;
  currentDirectory: string;
}): ScoutAskNextCall | undefined {
  if (!input.result.usedBroker) {
    return undefined;
  }

  if (input.result.targetDiagnostic?.state === "ambiguous") {
    const candidates = buildAmbiguousReceiptCandidates(input.result.targetDiagnostic);
    const selectorList = candidates.map((candidate) => candidate.selector);
    const selectorHint = selectorList.length > 0
      ? `Retry with one of: ${selectorList.join(", ")}.`
      : "Choose one concrete target, then retry the ask.";
    if (input.target.target.kind === "project_path") {
      return {
        tool: "agent_search",
        arguments: {
          query: input.target.display,
          currentDirectory: input.currentDirectory,
        },
        reason: selectorList.length > 0
          ? `${input.target.display} matches multiple project agents. ${selectorHint}`
          : "Choose one concrete project agent, then retry the ask.",
      };
    }
    return {
      tool: "agent_resolve",
      arguments: {
        label: input.target.display,
        currentDirectory: input.currentDirectory,
      },
      reason: input.result.targetDiagnostic.detail
        ? (selectorList.length > 0 && !selectorList.every((sel) => input.result.targetDiagnostic!.detail!.includes(sel))
            ? `${input.result.targetDiagnostic.detail} ${selectorHint}`
            : input.result.targetDiagnostic.detail)
        : selectorList.length > 0
          ? `${input.target.display} matches multiple agents. ${selectorHint}`
          : "Choose one concrete target, then retry the ask.",
    };
  }

  // An exact session id names one session. An agent search cannot find
  // another route to it, so the refusal itself is the answer.
  if (input.target.target.kind === "session_id") {
    return undefined;
  }

  if (!input.result.flight) {
    const diagnostic = input.result.targetDiagnostic;
    const detail = diagnostic?.state === "unknown" && "detail" in diagnostic ? diagnostic.detail?.trim() : undefined;
    return {
      tool: "agent_search",
      arguments: {
        query: input.target.display,
        currentDirectory: input.currentDirectory,
      },
      reason: detail
        ? `${detail.charAt(0).toUpperCase()}${detail.slice(1).replace(/\.?$/u, ".")} Find a routable target, then retry the ask.`
        : "Find a routable target, then retry the ask.",
    };
  }

  return undefined;
}

/** Why the runtime refused the target, in its own words and with its own code. */
function askRefusalError(
  diagnostic: ScoutAskDeliveryResult["targetDiagnostic"],
): ScoutAskError | undefined {
  if (!diagnostic || diagnostic.state === "ambiguous") {
    return undefined;
  }
  const detail = "detail" in diagnostic ? diagnostic.detail?.trim() : undefined;
  const reason = "sessionWakeReason" in diagnostic ? diagnostic.sessionWakeReason?.trim() : undefined;
  if (!detail && !reason) {
    return undefined;
  }
  return {
    code: "target_unroutable",
    message: detail || reason!,
    ...(reason ? { reason } : {}),
  };
}

export function buildScoutAskReceipt(input: {
  target: ScoutAskResolvedTarget;
  result: ScoutAskDeliveryResult;
  currentDirectory: string;
}): ScoutAskReceipt {
  if (!input.result.usedBroker) {
    const failure = input.result.preflightFailure;
    if (failure && failure.reason !== "health_failed") {
      const endpoint = failure.reason === "node_read_failed" ? "/v1/node" : "/v1";
      return {
        ok: false,
        state: "failed",
        ids: {},
        error: {
          code: "preflight_failed",
          message: `broker preflight failed: ${endpoint} read failed (${failure.detail}); the broker is up — the request is safe to retry`,
        },
      };
    }
    return {
      ok: false,
      state: "failed",
      ids: {},
      error: {
        code: "broker_unreachable",
        message: "broker is not reachable",
        // Nothing listening is not worth a long wait; a dropped connection is.
        ...(/ECONNREFUSED|ConnectionRefused|Unable to connect|socket does not exist/i.test(failure?.detail ?? "")
          ? { reason: "connection_refused" }
          : {}),
      },
    };
  }

  const state = input.result.targetDiagnostic?.state === "ambiguous"
    ? "ambiguous"
    : !input.result.flight && input.result.accepted ? "queued" : receiptStateFromFlight(input.result.flight);
  const ok = input.result.accepted === true || state === "queued" || state === "completed";
  const next = ok
    ? undefined
    : nextCallForAskFailure({
        target: input.target,
        result: input.result,
        currentDirectory: input.currentDirectory,
      });
  const refusal = ok ? undefined : askRefusalError(input.result.targetDiagnostic);
  const ambiguousCandidates = !ok && state === "ambiguous"
    ? buildAmbiguousReceiptCandidates(input.result.targetDiagnostic)
    : [];

  const completion = flightCompletion(input.result.flight);
  const parent = input.result.flight?.metadata?.parentCompletion as { flightId?: unknown; revision?: unknown } | undefined;
  const parentCompletion = parent && typeof parent.flightId === "string"
    && typeof parent.revision === "number" && Number.isSafeInteger(parent.revision) && parent.revision >= 0
    ? { flightId: parent.flightId, revision: parent.revision } : undefined;
  return {
    ok,
    state,
    ...(input.result.accepted ? { recording: "recorded" as const } : {}),
    ...(input.result.workPageUnavailable ? { workPageUnavailable: true } : {}),
    ...(typeof input.result.deliveryMessage?.metadata?.workerInterrupted === "boolean" ? { workerInterrupted: input.result.deliveryMessage.metadata.workerInterrupted } : {}),
    ...(input.result.deliveryMessage?.metadata?.notificationPolicy ? { notificationStatus:
      (input.result.deliveryMessage.metadata.notificationPolicy as { requested?: boolean }).requested ? "requested_unconfirmed" as const : "not_requested" as const } : {}),
    ...(completion && input.result.flight ? { completion: { ...completion,
      invocationId: input.result.flight.invocationId, flightId: input.result.flight.id } } : {}),
    ...(parentCompletion ? { parentCompletion } : {}),
    ids: compactAskIds({
      targetAgentId: input.result.flight?.targetAgentId ?? input.result.targetAgentId,
      sessionId: (typeof input.result.flight?.metadata?.targetSessionId === "string"
        ? input.result.flight.metadata.targetSessionId : undefined) ?? input.result.targetSessionId,
      invocationId: input.result.flight?.invocationId,
      flightId: input.result.flight?.id,
      conversationId: input.result.conversationId,
      messageId: input.result.messageId,
      workId: input.result.workItem?.id,
      bindingRef: input.result.bindingRef,
      sessionAlias: input.result.sessionAlias,
    }),
    ...(input.result.executionResolution
      ? { executionResolution: input.result.executionResolution }
      : {}),
    ...(ambiguousCandidates.length > 0 ? { candidates: ambiguousCandidates } : {}),
    ...(next ? { next } : {}),
    ...(refusal ? { error: refusal } : {}),
  };
}

function executionSessionForAsk(
  session: ScoutAskCommand["session"],
): "new" | "existing" | "any" | undefined {
  if (session === "new") {
    return "new";
  }
  return undefined;
}

export function isExactSessionTargetInput(to: string | undefined): boolean {
  const trimmed = to?.trim();
  if (!trimmed) return false;
  if (nativeSessionUuid(trimmed)) return true;
  return parseScoutComposerRouteTarget(trimmed)?.kind === "session_id";
}

function mergeSessionHostQualifiers(
  embeddedHost: string | undefined,
  explicitHost: string | undefined,
): { ok: true; host?: string } | { ok: false; message: string } {
  const left = normalizeScoutSessionHost(embeddedHost);
  const right = normalizeScoutSessionHost(explicitHost);
  if (!left && !right) return { ok: true };
  if (!left) return { ok: true, host: right };
  if (!right || left === right) return { ok: true, host: left };
  // Allow `<host>-<mesh>` node ids alongside `<host>` machine qualifiers, keeping the more specific one.
  if (left.startsWith(`${right}-`)) return { ok: true, host: left };
  if (right.startsWith(`${left}-`)) return { ok: true, host: right };
  return {
    ok: false,
    message: `conflicting session host: target specifies "${embeddedHost}" while --on/on specifies "${explicitHost}"`,
  };
}

function renderedAskTarget(target: ScoutRouteTarget): string {
  switch (target.kind) {
    case "agent_id":
      return target.agentId;
    case "agent_label":
      return target.label;
    case "existing_handle":
      return target.value ?? `@${target.handle.replace(/^@+/, "")}`;
    case "runtime_profile":
      return target.value ?? `profile:${target.profile}`;
    case "route_alias":
      return target.value ?? `alias:${target.alias}`;
    case "target_handle":
      return target.value ?? `target:${target.handle}`;
    case "session_id":
      return target.value ?? `session:${target.sessionId}`;
    case "binding_ref":
      return `ref:${target.ref}`;
    case "project_path":
      return target.host ? `${target.projectPath} on ${target.host}` : target.projectPath;
    case "channel":
      return `channel:${target.channel}`;
    case "broadcast":
      return "broadcast";
  }
}

function askTargetFor(
  to: string,
  sessionQualifiers?: { host?: string; sessionProjectPath?: string; forkIfLive?: boolean },
): ScoutRouteTarget | null {
  const sessionId = nativeSessionUuid(to);
  const parsed = parseScoutComposerRouteTarget(sessionId ? `session:${sessionId}` : to);
  if (!parsed) {
    return { kind: "agent_label", label: to };
  }
  if (parsed.kind === "agent_id") {
    return { kind: "agent_id", agentId: parsed.agentId };
  }
  if (parsed.kind === "binding_ref") {
    return { kind: "binding_ref", ref: parsed.ref };
  }
  if (parsed.kind === "target_handle") {
    return { kind: "target_handle", handle: parsed.handle, ...(parsed.value ? { value: parsed.value } : {}) };
  }
  if (parsed.kind === "session_id") {
    const mergedHost = mergeSessionHostQualifiers(parsed.host, sessionQualifiers?.host);
    const host = mergedHost.ok ? mergedHost.host : parsed.host;
    const forkIfLive = Boolean(parsed.forkIfLive || sessionQualifiers?.forkIfLive);
    const projectPath = sessionQualifiers?.sessionProjectPath?.trim() || parsed.projectPath?.trim();
    const base = parsed.harness ? `session:${parsed.harness}:${parsed.sessionId}` : `session:${parsed.sessionId}`;
    return {
      kind: "session_id",
      sessionId: parsed.sessionId,
      ...(parsed.harness ? { harness: parsed.harness } : {}),
      ...(host ? { host } : {}),
      ...(projectPath ? { projectPath } : {}),
      ...(forkIfLive ? { forkIfLive: true } : {}),
      value: host ? `${base}@${host}` : (parsed.value ?? base),
    };
  }
  if (parsed.kind === "agent_label") {
    return { kind: "agent_label", label: parsed.label };
  }
  if (parsed.kind === "route_alias") {
    return { kind: "route_alias", alias: parsed.alias, ...(parsed.scope ? { scope: parsed.scope } : {}), ...(parsed.value ? { value: parsed.value } : {}) };
  }
  return null;
}

function resolveAskProjectPath(
  projectPath: string | undefined,
  currentDirectory: string,
): string | undefined {
  const trimmed = projectPath?.trim();
  return trimmed ? resolve(currentDirectory, trimmed) : undefined;
}

function shouldInferCurrentProjectAskTarget(
  command: ScoutAskCommand,
): boolean {
  return Boolean(command.harness || command.model || command.reasoningEffort || command.workspace || command.session);
}

function isProjectRouteTarget(to: string): boolean {
  const parsed = parseScoutComposerRouteTarget(to);
  return parsed?.kind === "project_path";
}

export function buildScoutAskRoute(input: {
  to: string;
  projectPath?: string;
  sessionProjectPath?: string;
  forkIfLive?: boolean;
  runtimeProfile?: string;
  existingHandle?: string;
  currentDirectory: string;
  reasoningEffort?: string;
  aliasScope?: import("@openscout/protocol").RouteAliasScope;
  host?: string;
}): ScoutRouteTarget | null {
  const host = input.host?.trim();
  const isCloudHost = host?.toLowerCase() === "cloud";
  if (input.runtimeProfile) {
    const target = {
      kind: "runtime_profile" as const,
      profile: input.runtimeProfile,
      projectPath: host
        ? (input.projectPath?.trim() || (isCloudHost ? "cloud" : input.currentDirectory))
        : resolve(input.currentDirectory, input.projectPath?.trim() || "."),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(host ? { host } : {}),
    };
    return target;
  }
  if (input.existingHandle) {
    const handle = input.existingHandle.replace(/^@+/, "");
    const target = {
      kind: "existing_handle" as const,
      handle,
      value: `@${handle}`,
    };
    return target;
  }
  if (input.projectPath) {
    const target = {
      kind: "project_path" as const,
      projectPath: input.projectPath,
      ...(host ? { host } : {}),
    };
    return target;
  }
  if (!input.to && isCloudHost && host) {
    return {
      kind: "project_path" as const,
      projectPath: "cloud",
      host,
    };
  }
  if (!input.to) {
    return null;
  }
  const profileFromTo = resolveRuntimeProfileFromTo(input.to);
  if (profileFromTo) {
    return {
      kind: "runtime_profile" as const,
      profile: profileFromTo,
      projectPath: resolve(input.currentDirectory, input.projectPath?.trim() || "."),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    };
  }
  const parsedTarget = askTargetFor(input.to, {
    host,
    sessionProjectPath: input.sessionProjectPath,
    forkIfLive: input.forkIfLive,
  });
  const target = parsedTarget?.kind === "route_alias" && input.aliasScope
    ? { ...parsedTarget, scope: input.aliasScope }
    : parsedTarget;
  return target;
}

export const scoutAskHandler: ScoutAskHandler = async (command, brokerUrl) => {
  try {
    return await submitAsk(command, brokerUrl);
  } catch (error) {
    if (!(error instanceof ScoutBrokerHttpError) || (!command.task?.ref && !command.task?.continue)) throw error;
    const code = error.status === 409 && (error.code === "task_followup_not_sent" || error.code === "task_followup_unauthorized")
      ? error.code : error.status === 400 ? "invalid_request" : null;
    if (!code) throw error;
    let refusal: { detail?: unknown; evidence?: unknown } | null = null;
    try { refusal = JSON.parse(error.body); } catch { /* Keep the HTTP diagnostic. */ }
    return { ok: false, state: "failed", ids: typeof refusal?.evidence === "string" ? { flightId: refusal.evidence } : {},
      error: { code, message: typeof refusal?.detail === "string" ? refusal.detail : error.message } };
  }
};

const submitAsk: ScoutAskHandler = async (command, brokerUrl) => {
  const currentDirectory = command.currentDirectory ?? process.cwd();
  const host = command.host?.trim() || undefined;
  const isCloudHostTarget = host?.toLowerCase() === "cloud";
  const rawTo = command.to?.trim() || "";
  const isSessionTo = isExactSessionTargetInput(rawTo);
  if (command.session === "fork" && !isSessionTo) {
    return {
      ok: false,
      state: "failed",
      ids: {},
      error: {
        code: "invalid_request",
        message: "session=fork requires an exact session target (targetSessionId, session:<id>, or <nodeId>/<harness>/<id>).",
      },
    };
  }
  if (command.task) validateTaskAsk(command.task, { to: command.to, channel: command.channel,
    capability: !isSessionTo && !command.task?.continue && Boolean(command.projectPath || command.runtimeProfile || command.existingHandle),
    execution: isSessionTo
      ? Boolean(command.model || command.reasoningEffort || command.placement || command.executionMode || command.workload || command.sandbox || command.runtimeProfile || command.session === "new" || command.session === "fork" || command.workspace === "new_worktree")
      : Boolean(command.harness || command.model || command.reasoningEffort || command.placement || command.executionMode || command.workload || command.sandbox || command.host || command.projectPath || command.runtimeProfile),
    relation: Boolean(command.relation), decisionImages: command.decisionImages?.length ?? 0 });
  if (command.completion || command.relation) {
    const target = command.to?.trim();
    const parsedCompletionTarget = target ? parseScoutComposerRouteTarget(nativeSessionUuid(target) ? `session:${target}` : target) : null;
    const exactLocalTarget = Boolean(
      target
      && (nativeSessionUuid(target) || /^(id|session):[^\s]+$/.test(target))
      && !(parsedCompletionTarget?.kind === "session_id" && parsedCompletionTarget.host),
    );
    if (!exactLocalTarget || command.projectPath || command.sessionProjectPath || command.runtimeProfile || command.existingHandle
      || command.host || command.aliasScope || command.harness || command.model || command.reasoningEffort
      || command.placement || command.executionMode || command.workload || command.sandbox || command.workspace === "new_worktree" || command.session === "new" || command.session === "fork") {
      return { ok: false, state: "failed", ids: {}, error: { code: "invalid_request",
        message: "Explicit completion requires an exact local id:<agent> or session:<id> target without launch options." } };
    }
    if (!command.requestId?.trim()) {
      return { ok: false, state: "failed", ids: {}, error: { code: "invalid_request",
        message: "Explicit completion asks require a stable requestId; reuse it when retrying." } };
    }
  }
  const rawRuntimeProfile = command.runtimeProfile?.trim() || "";
  const promotedProfile =
    !rawRuntimeProfile
    && !isSessionTo
    && !command.completion
    && !command.relation
    && !command.aliasScope
      ? resolveRuntimeProfileFromTo(rawTo)
      : null;
  const requestedTo = promotedProfile ? "" : rawTo;
  const requestedRuntimeProfile = rawRuntimeProfile || promotedProfile || "";
  if (isSessionTo && host && !isCloudHostTarget) {
    const parsedSession = parseScoutComposerRouteTarget(nativeSessionUuid(requestedTo) ? `session:${requestedTo}` : requestedTo);
    if (parsedSession?.kind === "session_id") {
      const merged = mergeSessionHostQualifiers(parsedSession.host, host);
      if (!merged.ok) {
        return {
          ok: false,
          state: "failed",
          ids: {},
          error: { code: "invalid_request", message: merged.message },
        };
      }
    }
  }
  if (host && !isCloudHostTarget && !isSessionTo && !command.projectPath?.trim() && !requestedRuntimeProfile && !command.task?.continue) {
    return {
      ok: false,
      state: "failed",
      ids: {},
      error: {
        code: "invalid_request",
        message: `--on ${host} needs --project <path on ${host}>, the folder the new session should start in.`,
      },
    };
  }
  if (host && ((requestedTo && (!isSessionTo || isCloudHostTarget)) || command.existingHandle?.trim())) {
    return {
      ok: false,
      state: "failed",
      ids: {},
      error: {
        code: "invalid_request",
        message: isCloudHostTarget
          ? "--on cloud starts a fresh cloud session; it does not combine with --to or a handle."
          : `--on ${host} starts a fresh session from --project; it does not combine with --to or a handle.`,
      },
    };
  }
  const rawSessionProjectHint = isSessionTo
    ? (command.sessionProjectPath?.trim() || command.projectPath?.trim() || undefined)
    : undefined;
  const resolvedSessionProjectPath = rawSessionProjectHint
    ? ((host || (parseScoutComposerRouteTarget(nativeSessionUuid(requestedTo) ? `session:${requestedTo}` : requestedTo) as { host?: string } | null)?.host)
      ? rawSessionProjectHint
      : resolveAskProjectPath(rawSessionProjectHint, currentDirectory))
    : undefined;
  // A path on another machine is that machine's to resolve: `~` and relative
  // segments mean nothing here, so it travels exactly as typed.
  const commandProjectPath = isSessionTo
    ? undefined
    : isCloudHostTarget
    ? (command.projectPath?.trim() || "cloud")
    : host
    ? (command.projectPath?.trim() || (requestedRuntimeProfile ? currentDirectory : undefined))
    : resolveAskProjectPath(
      command.projectPath,
      currentDirectory,
    );
  const requestedExistingHandle = command.existingHandle?.trim() || "";
  const inferredProjectPath =
    !command.task?.operator && !command.task?.ref && !command.task?.continue && !command.channel
    && !requestedTo
    && !requestedRuntimeProfile
    && !requestedExistingHandle
    && !commandProjectPath
    && shouldInferCurrentProjectAskTarget(command)
      ? currentDirectory
      : undefined;
  const targetProjectPath = commandProjectPath ?? inferredProjectPath;
  const projectAgent =
    targetProjectPath
    && !requestedTo
    && (inferredProjectPath || command.session === "new" || host)
      ? { persistence: "one_time" as const }
      : requestedRuntimeProfile
      ? { persistence: "one_time" as const }
      : undefined;
  const explicitTargetCount = [
    requestedTo || requestedExistingHandle,
    commandProjectPath || requestedRuntimeProfile,
  ].filter(Boolean).length;
  if (explicitTargetCount > 1) {
    return {
      ok: false,
      state: "failed",
      ids: {},
      error: {
        code: "invalid_request",
        message: "provide one existing target, or a project/runtime launch target",
      },
    };
  }
  if (requestedTo && isProjectRouteTarget(requestedTo)) {
    return {
      ok: false,
      state: "failed",
      ids: {},
      error: {
        code: "invalid_request",
        message: "project targets must use projectPath",
      },
    };
  }
  const taskTarget = command.task?.operator ? { kind: "agent_label" as const, label: "operator" }
    : command.task?.ref || command.task?.continue ? { kind: "binding_ref" as const, ref: (command.task.ref ?? command.task.continue!).replace(/^ref:/, "") }
    : command.channel ? { kind: "channel" as const, channel: command.channel } : undefined;
  const target = taskTarget ?? buildScoutAskRoute({
    to: requestedTo,
    projectPath: targetProjectPath,
    sessionProjectPath: resolvedSessionProjectPath,
    forkIfLive: isSessionTo && command.session === "fork",
    runtimeProfile: requestedRuntimeProfile,
    existingHandle: requestedExistingHandle,
    currentDirectory,
    reasoningEffort: command.reasoningEffort,
    aliasScope: command.aliasScope,
    host,
  });
  if (!target) {
    return {
      ok: false,
      state: "failed",
      ids: {},
      next: {
        tool: "agent_search",
        arguments: { currentDirectory },
        reason: "Pick a target, then retry the ask.",
      },
    };
  }
  const resolvedTarget = {
    target,
    display: renderedAskTarget(target),
  };

  const senderContext = command.senderContext
    ?? await buildScoutAskSenderContext({
      senderId: command.senderId,
      currentDirectory,
    });
  const result = await deliverScoutAsk({
    task: command.task?.continue && (host || commandProjectPath)
      ? { ...command.task, successor: { host, projectPath: commandProjectPath } } : command.task,
    image: command.image,
    decisionImages: command.decisionImages,
    attachments: command.attachments,
    requestId: command.requestId,
    completion: command.completion,
    relation: command.relation,
    senderId: command.senderId,
    senderResolution: command.senderResolution,
    target: resolvedTarget.target,
    targetLabel: resolvedTarget.display,
    body: command.body,
    runContract: command.runContract,
    workItem: command.workItem,
    labels: command.labels,
    requesterSessionId: command.requesterSessionId,
    replyToSessionId: command.replyToSessionId,
    replyToSessionHarness: command.replyToSessionHarness,
    replyToRootSessionId: command.replyToRootSessionId,
    traceparent: command.traceparent,
    replyMode: command.replyMode,
    channel: command.channel,
    shouldSpeak: command.shouldSpeak,
    executionHarness: command.harness,
    executionModel: command.model,
    executionReasoningEffort: command.reasoningEffort,
    executionPlacement: command.placement,
    ...(command.executionMode ? { executionMode: command.executionMode } : {}),
    ...(command.workload ? { executionWorkload: command.workload } : {}),
    ...(command.sandbox ? { executionSandbox: command.sandbox } : {}),
    executionSource: command.executionSource,
    crewRole: command.crewRole,
    executionSession: executionSessionForAsk(host && !isSessionTo ? command.session ?? "new" : command.session),
    workspace: command.workspace,
    senderContext,
    projectAgent,
    currentDirectory,
    source: command.source ?? "scout-ask",
  }, brokerUrl);

  return buildScoutAskReceipt({
    target: resolvedTarget,
    result,
    currentDirectory,
  });
};

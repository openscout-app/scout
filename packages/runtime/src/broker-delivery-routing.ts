import { endpointsForAgent, endpointsForSession } from "./broker-endpoint-selection.js";
import {
  isScoutSessionHandle,
  parseAgentIdentity,
  parseRosterAddress,
  type AgentDefinition,
  type AgentHarness,
  type InvocationRequest,
  type ScoutDeliveryReceipt,
  type ScoutDeliveryRemediationAction,
  type ScoutDeliverRequest,
  type ScoutDeliverRouteKind,
  type ScoutDispatchRecord,
  type ScoutDispatchRequest,
  type RouteAliasResolutionProof,
  type ScoutCallerContext,
  type ScoutRouteTarget,
} from "@openscout/protocol";
import { blocksHostSessionReuse } from "./permission-policy.js";

import { SUPPORTED_SCOUT_HARNESSES } from "./local-agents.js";
import { executionForBrokerRuntimeProfile } from "./broker-runtime-profiles.js";
import {
  bareRouteSessionId,
  resolveBrokerRouteTarget,
  sessionKnownOnlyByLocalChannel,
  structuredLabelTarget,
  type BrokerLabelResolution,
  type BrokerRouteTargetInput,
  type RuntimeSnapshot,
} from "./scout-dispatcher.js";
import {
  BrokerRouteAliasError,
  type BrokerRouteAliasService,
  type RouteAliasDispatchResolution,
} from "./broker-route-alias-service.js";
import type { AgentRosterService } from "./agent-roster-service.js";
import type { SessionAddressForwardInput, SessionAddressForwardResult } from "./broker-session-address-forward.js";

export type InvocationResolution =
  | { kind: "resolved"; agent: AgentDefinition; aliasResolution?: RouteAliasResolutionProof }
  | (Extract<BrokerLabelResolution, { kind: "resolved_session" }> & {
      aliasResolution?: RouteAliasResolutionProof;
      /** The exact-session target was live, so delivery goes to this Scout-owned fork instead. */
      sessionFork?: { sourceSessionId: string; sessionId: string };
    })
  | Exclude<BrokerLabelResolution, { kind: "resolved" | "resolved_session" }>;

export type ExactSessionWakeInput = {
  nativeSessionId: string;
  harness?: AgentHarness;
  /** Optional host/node authority that owns the session; scopes wake strictly to that node. */
  host?: string;
  /** The project the request named. A session in another folder is refused. */
  projectPath?: string;
  /** The caller's own folder. Fills in a missing session cwd; never refuses. */
  fallbackCwd?: string;
  requesterId?: string;
  /**
   * Opt-in: when the session is live outside Scout, continue it as a new
   * Scout-owned fork instead of refusing (`session_live_unbound`). Default
   * off so CLI/MCP exact continuation keeps its refusal.
   */
  forkIfLive?: boolean;
  /**
   * Always fork the session, one fork per key, and continue that fork on
   * later wakes with the same key. Agent threads pass the thread id.
   */
  forkKey?: string;
};

export type ExactSessionWakeResult =
  | { ok: true; forkedSession?: { sourceSessionId: string; sessionId: string } }
  | {
      ok: false;
      reason: string;
      detail: string;
      remediation?: string;
    };

export type BrokerDeliveryRouterOptions = {
  runtimeSnapshot: () => RuntimeSnapshot;
  nodeId: string;
  isInactiveLocalAgent: (agent: AgentDefinition | undefined) => boolean;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  routeAliasService?: BrokerRouteAliasService;
  /** Resolves roster codes (`OS-003`, `os003`, `003`) before names. */
  rosterService?: AgentRosterService;
  resolveRemoteRouteAlias?: (
    target: Extract<ScoutRouteTarget, { kind: "route_alias" }>,
    caller: ScoutCallerContext,
  ) => Promise<RouteAliasDispatchResolution | null>;
  /**
   * When an exact session target is unknown in the live registry, attempt to
   * locate/resume it (harness store → cardless flat-dispatch endpoint) and
   * re-resolve. Must never invent a different agent/card target.
   */
  wakeExactHarnessSession?: (input: ExactSessionWakeInput) => Promise<ExactSessionWakeResult>;
  /**
   * When `sess.<token>@<host>` names a peer host that has not projected the
   * session here, ask that host's broker for it. Read-only on the owner. A
   * miss, a timeout, or an offline host must stay a refusal: this never
   * starts a session or routes to a different one.
   */
  forwardSessionAddressLookup?: (input: SessionAddressForwardInput) => Promise<SessionAddressForwardResult>;
};

function effectiveStructuredTarget(
  input: Pick<BrokerRouteTargetInput, "target" | "targetAgentId" | "targetLabel" | "routePolicy">,
  snapshot?: RuntimeSnapshot,
  isStale?: (agent: AgentDefinition | undefined) => boolean,
): ScoutRouteTarget | undefined {
  if (input.target) return input.target;
  const directId = input.targetAgentId?.trim();
  if (directId) {
    if (!snapshot) return undefined;
    const agent = snapshot.agents[directId];
    const allowHistorical = input.routePolicy?.allowHistoricalDirectId ?? input.routePolicy?.allowStaleDirectId ?? true;
    if (agent && (allowHistorical || !isStale?.(agent))) return undefined;
    if (!agent && endpointsForAgent(snapshot, directId).length > 0) return undefined;
  }
  return structuredLabelTarget(input.targetLabel);
}

/** The text of an agent target that reads as a roster code (`OS-003`, `os003`, `003`), or null. */
function rosterAddressText(input: BrokerRouteTargetInput, resolvedTarget = input.target): string | null {
  const target = resolvedTarget;
  const text = target?.kind === "agent_label"
    ? target.label
    : target?.kind === "target_handle"
    ? target.handle
    : !target
    ? input.targetLabel ?? undefined
    : undefined;
  if (!text) return null;
  const trimmed = text.trim();
  return parseRosterAddress(trimmed) ? trimmed.replace(/^@/u, "") : null;
}

export function callerContextForDelivery(
  payload: ScoutDeliverRequest,
  defaults: { operatorActorId: string; nodeId: string },
): { requesterId: string; requesterNodeId: string } {
  return {
    requesterId: payload.caller?.actorId?.trim() || payload.requesterId?.trim() || defaults.operatorActorId,
    requesterNodeId: payload.caller?.nodeId?.trim() || payload.requesterNodeId?.trim() || defaults.nodeId,
  };
}

const DISPATCH_REQUEST_BODY_MAX_CHARS = 8_000;

/** What an ask with no invocation asked for, kept on its dispatch record. */
export function dispatchRequest(
  input: Pick<ScoutDeliverRequest, "requestId" | "execution" | "body" | "intent"> & { target?: ScoutRouteTarget | null },
): ScoutDispatchRequest {
  const { target, execution } = input;
  const projectPath = target?.kind === "project_path" || target?.kind === "runtime_profile" ? target.projectPath?.trim() : undefined;
  const requestId = input.requestId?.trim();
  return {
    ...(requestId ? { requestId } : {}),
    intent: input.intent,
    body: input.body.length > DISPATCH_REQUEST_BODY_MAX_CHARS ? `${input.body.slice(0, DISPATCH_REQUEST_BODY_MAX_CHARS)}…` : input.body,
    ...(projectPath ? { projectPath } : {}),
    ...(execution?.harness ? { harness: execution.harness } : {}),
    ...(execution?.model ? { model: execution.model } : {}),
  };
}

export function agentLabelForRouteParams(payload: Pick<ScoutDeliverRequest, "target" | "targetLabel">): string | undefined {
  if (payload.target?.kind === "agent_label") {
    return payload.target.label;
  }
  if (!payload.target && payload.targetLabel?.trim() && !structuredLabelTarget(payload.targetLabel)) {
    return payload.targetLabel;
  }
  return undefined;
}

export function supportedRouteHarness(value: string | undefined): AgentHarness | undefined {
  const normalized = value?.trim() as AgentHarness | undefined;
  if (normalized && SUPPORTED_SCOUT_HARNESSES.includes(normalized)) {
    return normalized;
  }
  return undefined;
}

export function supportedRouteModel(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

export function executionWithRouteParams(payload: ScoutDeliverRequest): InvocationRequest["execution"] | undefined {
  if (payload.target?.kind === "runtime_profile") {
    const profileExecution = executionForBrokerRuntimeProfile({
      profileId: payload.target.profile,
      reasoningEffort: payload.target.reasoningEffort,
    });
    if (!profileExecution) {
      return payload.execution;
    }
    if (
      payload.execution?.harness
      && profileExecution.harness
      && payload.execution.harness !== profileExecution.harness
    ) {
      throw new Error(
        `runtime_conflict: runtime profile "${payload.target.profile}" requires harness "${profileExecution.harness}"; `
          + `explicit harness "${payload.execution.harness}" conflicts`,
      );
    }
    return {
      ...profileExecution,
      ...(payload.execution ?? {}),
      harness: profileExecution.harness,
      session: "new",
    };
  }
  const label = agentLabelForRouteParams(payload);
  const identity = label
    ? parseAgentIdentity(label.startsWith("@") ? label : `@${label}`)
    : null;
  const targetHarness = payload.target?.kind === "session_id"
    ? payload.target.harness
    : undefined;
  const harness = payload.execution?.harness
    ? undefined
    : targetHarness ?? supportedRouteHarness(identity?.harness);
  const model = payload.execution?.model ? undefined : supportedRouteModel(identity?.model);
  if (!harness && !model) {
    return payload.execution;
  }

  return {
    ...(payload.execution ?? {}),
    ...(harness ? { harness } : {}),
    ...(model ? { model } : {}),
  };
}

export function projectPathRouteTarget(input: BrokerRouteTargetInput): string | undefined {
  const target = effectiveStructuredTarget(input);
  if (target?.kind === "project_path" || target?.kind === "runtime_profile") {
    return target.projectPath.trim() || undefined;
  }
  return undefined;
}

/** The mesh machine a project-path or runtime-profile ask names with `--on`, when it names one. */
export function projectHostRouteTarget(input: BrokerRouteTargetInput): string | undefined {
  const target = effectiveStructuredTarget(input);
  if (target?.kind === "project_path" || target?.kind === "runtime_profile") {
    return target.host?.trim() || undefined;
  }
  return undefined;
}

/** The cloud provider's environment a project-path ask names, when it names one. */
export function projectEnvironmentRouteTarget(input: BrokerRouteTargetInput): string | undefined {
  const target = effectiveStructuredTarget(input);
  return target?.kind === "project_path" ? target.environment?.trim() || undefined : undefined;
}

/** Resolver refusal codes for a session address scoped to a host this broker cannot answer for. */
const SESSION_HOST_REFUSALS: ReadonlySet<string> = new Set([
  "session_host_unknown",
  "session_not_on_host",
  "session_host_not_projected",
]);

/** Exact harness session route — never demotes to project/card workers. */
export function exactSessionRouteTarget(
  input: BrokerRouteTargetInput,
  resolvedTarget = effectiveStructuredTarget(input),
): {
  nativeSessionId: string;
  harness?: AgentHarness;
  host?: string;
  projectPath?: string;
  label: string;
  forkIfLive?: boolean;
  forkKey?: string;
} | null {
  if (resolvedTarget?.kind === "session_id") {
    const nativeSessionId = resolvedTarget.sessionId.trim();
    if (!nativeSessionId) return null;
    const harness = resolvedTarget.harness ?? input.execution?.harness;
    const host = resolvedTarget.host?.trim();
    const projectPath = resolvedTarget.projectPath?.trim();
    const base = harness ? `session:${harness}:${nativeSessionId}` : `session:${nativeSessionId}`;
    return {
      nativeSessionId,
      ...(harness ? { harness } : {}),
      ...(host ? { host } : {}),
      ...(projectPath ? { projectPath } : {}),
      ...(resolvedTarget.forkIfLive === true ? { forkIfLive: true } : {}),
      ...(resolvedTarget.forkKey?.trim() ? { forkKey: resolvedTarget.forkKey.trim() } : {}),
      label: host ? `${base}@${host}` : base,
    };
  }
  const bare = bareRouteSessionId(input);
  if (bare) {
    const harness = input.execution?.harness;
    return {
      nativeSessionId: bare,
      ...(harness ? { harness } : {}),
      label: harness ? `session:${harness}:${bare}` : `session:${bare}`,
    };
  }
  return null;
}

export function shouldMaterializeProjectAgent(input: {
  projectPath?: string;
  resolved: InvocationResolution;
  projectAgent?: unknown;
  execution?: InvocationRequest["execution"];
}): boolean {
  void input;
  // Project paths are route selectors. Delivery must not synthesize agent
  // cards when a path is unknown or ambiguous; callers can target a session id
  // for exact continuation or use explicit session/card APIs when they want a
  // new named identity.
  return false;
}

export function remediationForDispatch(
  dispatch: ScoutDispatchRecord,
): ScoutDeliveryRemediationAction {
  if (dispatch.kind === "ambiguous") {
    return {
      kind: "choose_target",
      detail: dispatch.detail,
      targetLabel: dispatch.askedLabel,
      dispatchId: dispatch.id,
    };
  }
  if (dispatch.kind === "unavailable") {
    return {
      kind: dispatch.target?.reason === "manual_wake_required"
        ? "wake_target"
        : dispatch.target?.reason === "session_reference_not_attachable"
        ? "session_reference_not_attachable"
        : dispatch.target?.reason === "superseded_registration" || dispatch.target?.reason === "stale_registration"
        ? "use_current_registration"
        : "retry_later",
      detail: dispatch.target?.detail ?? dispatch.detail,
      targetAgentId: dispatch.target?.agentId,
      targetLabel: dispatch.askedLabel,
      dispatchId: dispatch.id,
    };
  }
  return {
    kind: dispatch.kind === "unknown" ? "register_target" : "choose_target",
    detail: dispatch.detail,
    targetLabel: dispatch.askedLabel,
    dispatchId: dispatch.id,
  };
}

export function buildDeliveryReceipt(input: {
  requestId: string;
  routeKind: ScoutDeliverRouteKind;
  requesterId: string;
  requesterNodeId: string;
  targetAgentId?: string;
  targetSessionId?: string;
  targetSessionAddress?: string;
  targetLabel: string;
  sessionAlias?: string;
  bindingRef?: string;
  conversationId: string;
  parentConversationId?: string;
  messageId: string;
  flightId?: string;
  executionResolution?: ScoutDeliveryReceipt["executionResolution"];
  aliasResolution?: RouteAliasResolutionProof;
}): ScoutDeliveryReceipt {
  return {
    requestId: input.requestId,
    routeKind: input.routeKind,
    requesterId: input.requesterId,
    requesterNodeId: input.requesterNodeId,
    targetAgentId: input.targetAgentId,
    targetSessionId: input.targetSessionId,
    ...(input.targetSessionAddress ? { targetSessionAddress: input.targetSessionAddress } : {}),
    targetLabel: input.targetLabel,
    ...(input.sessionAlias ? { sessionAlias: input.sessionAlias } : {}),
    ...(input.bindingRef ? { bindingRef: input.bindingRef } : {}),
    conversationId: input.conversationId,
    ...(input.parentConversationId ? { parentConversationId: input.parentConversationId } : {}),
    messageId: input.messageId,
    ...(input.flightId ? { flightId: input.flightId } : {}),
    ...(input.executionResolution ? { executionResolution: input.executionResolution } : {}),
    ...(input.aliasResolution ? { aliasResolution: input.aliasResolution } : {}),
    acceptedAt: Date.now(),
  };
}

export function normalizeScoutLabels(labels: string[] | undefined): string[] {
  if (!labels) {
    return [];
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const label of labels) {
    const trimmed = label.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export class BrokerDeliveryRouter {
  constructor(private readonly options: BrokerDeliveryRouterOptions) {}

  resolveTarget(input: BrokerRouteTargetInput): InvocationResolution {
    return resolveBrokerRouteTarget(this.options.runtimeSnapshot(), input, {
      preferLocalNodeId: this.options.nodeId,
      helpers: { isStale: this.options.isInactiveLocalAgent },
    });
  }

  async resolveWithImplicitProjectAgent(
    input: BrokerRouteTargetInput & {
      execution?: InvocationRequest["execution"];
      projectAgent?: unknown;
    },
    resolveOptions: {
      requesterId?: string;
      currentDirectory?: string;
      /** The project the request named, as distinct from where the caller is. */
      projectPath?: string;
      reason: string;
    },
  ): Promise<InvocationResolution> {
    const caller = {
      actorId: resolveOptions.requesterId,
      nodeId: this.options.nodeId,
      currentDirectory: resolveOptions.currentDirectory,
    };
    const target = effectiveStructuredTarget(
      input,
      this.options.runtimeSnapshot(),
      this.options.isInactiveLocalAgent,
    );
    if (target?.kind === "route_alias") {
      try {
        const remoteAlias = await this.options.resolveRemoteRouteAlias?.(target, caller);
        if (remoteAlias) {
          return { ...remoteAlias.resolution, aliasResolution: remoteAlias.proof };
        }
        const alias = this.options.routeAliasService?.resolveForDispatch(target, caller);
        return alias ? { ...alias.resolution, aliasResolution: alias.proof } : { kind: "unknown", label: `alias:${target.alias}` };
      } catch (error) {
        return {
          kind: "unknown",
          label: `alias:${target.alias}`,
          detail: `alias:${target.alias} lookup failed: ${error instanceof Error ? error.message : String(error)}`,
          ...(error instanceof BrokerRouteAliasError ? { diagnosticCode: error.code } : {}),
        };
      }
    }
    // A roster code names one agent, so it resolves before any name does,
    // a bare alias included. A gone agent keeps its code until the number
    // frees, so that code answers with the roster's diagnostic and nothing
    // else. When no agent holds the code, an alias or a name that happens to
    // look like a code still resolves; otherwise the diagnostic is the answer.
    const rosterAddress = rosterAddressText(input, target);
    let rosterMiss: InvocationResolution | null = null;
    if (rosterAddress && this.options.rosterService) {
      const roster = this.options.rosterService.resolve(rosterAddress);
      if (roster.resolved && roster.entry) {
        const { targetLabel: _label, ...rest } = input;
        return this.resolveTarget({ ...rest, target: { kind: "agent_id", agentId: roster.entry.agentId } });
      }
      rosterMiss = {
        kind: "unknown",
        label: rosterAddress,
        detail: roster.diagnostic?.detail ?? `no agent holds roster code ${rosterAddress}`,
        ...(roster.diagnostic ? { diagnosticCode: roster.diagnostic.code } : {}),
      };
      if (roster.diagnostic?.code === "roster_agent_gone") return rosterMiss;
    }
    if (target?.kind === "target_handle" && this.options.routeAliasService) {
      try {
        const alias = this.options.routeAliasService.resolveBareForDispatch(target.handle, caller);
        if (alias) return { ...alias.resolution, aliasResolution: alias.proof };
      } catch (error) {
        return {
          kind: "unknown",
          label: target.value ?? `target:${target.handle}`,
          detail: `${target.value ?? `target:${target.handle}`} alias lookup failed: ${error instanceof Error ? error.message : String(error)}`,
          ...(error instanceof BrokerRouteAliasError ? { diagnosticCode: error.code } : {}),
        };
      }
    }
    const native = this.resolveTarget(input);
    if (rosterMiss && native.kind !== "resolved" && native.kind !== "resolved_session") return rosterMiss;

    // Exact session targets never fall through to project/label/capability
    // routing. If unknown, try harness-store wake then re-resolve only that id.
    const exactSession = exactSessionRouteTarget(input, target);
    const channelOnly = exactSession !== null
      && (native.kind === "resolved" || native.kind === "resolved_session")
      && this.options.wakeExactHarnessSession !== undefined
      && sessionKnownOnlyByLocalChannel(this.options.runtimeSnapshot(), exactSession.nativeSessionId, {
        harness: exactSession.harness,
        localNodeId: this.options.nodeId,
      });
    // A thread's fork key always goes through wake: even a resolvable parent
    // session must be forked, never written to directly.
    if (exactSession && (native.kind === "unknown" || channelOnly || exactSession.forkKey)) {
      // Enforce sandbox policy BEFORE waking or forking any host session.
      const requestsSandbox = Boolean(
        (input.execution?.sandbox && (input.execution.sandbox.profile !== "none" || input.execution.sandbox.require !== undefined))
        || input.execution?.placement === "sandboxed",
      );
      if (requestsSandbox) {
        return {
          kind: "unknown",
          label: exactSession.label,
          detail: "Sandboxed execution cannot wake, attach to, or fork an existing host session.",
          sessionWakeReason: "sandbox_reuse_refused",
        };
      }
      const snapshot = this.options.runtimeSnapshot();
      const ownsSandboxedActor = endpointsForSession(snapshot, exactSession.nativeSessionId).some((ep) => {
        if (ep.nodeId !== this.options.nodeId) return false;
        const matchesId = [ep.sessionId, ep.metadata?.externalSessionId, ep.metadata?.threadId, ep.metadata?.nativeSessionId]
          .includes(exactSession.nativeSessionId);
        if (!matchesId) return false;
        const owner = snapshot.actors[ep.agentId] ?? snapshot.agents[ep.agentId];
        return blocksHostSessionReuse(ep.harness, owner?.metadata);
      });
      if (ownsSandboxedActor) {
        return {
          kind: "unknown",
          label: exactSession.label,
          detail: "Cannot wake or fork a host session belonging to an agent governed by a sandbox policy.",
          sessionWakeReason: "sandbox_reuse_refused",
        };
      }
      // A session address whose host is not this broker (or names no node)
      // is reported as-is: the local harness store is the wrong authority to
      // wake from, and waking a local look-alike would substitute a session.
      if (native.kind === "unknown" && native.sessionWakeReason && SESSION_HOST_REFUSALS.has(native.sessionWakeReason)) {
        const handle = exactSession.nativeSessionId;
        if (native.sessionWakeReason !== "session_host_not_projected" || !exactSession.host) {
          return native;
        }
        if (isScoutSessionHandle(handle)) {
          if (!this.options.forwardSessionAddressLookup) {
            return native;
          }
          // The host is a known peer that has not shared this session. Its
          // broker is the authority, so ask it. Every outcome below is either
          // that exact session or a refusal.
          let forwarded: SessionAddressForwardResult;
          try {
            forwarded = await this.options.forwardSessionAddressLookup({
              handle,
              host: exactSession.host,
              ...(exactSession.harness ? { harness: exactSession.harness } : {}),
            });
          } catch (error) {
            forwarded = {
              kind: "failed",
              reason: "session_host_unreachable",
              detail: `${exactSession.label}: lookup on host "${exactSession.host}" failed: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
          if (forwarded.kind === "unavailable") {
            return { ...native, detail: forwarded.detail };
          }
          if (forwarded.kind === "failed") {
            return {
              kind: "unknown",
              label: exactSession.label,
              detail: forwarded.detail,
              sessionWakeReason: forwarded.reason,
            };
          }
          if (exactSession.forkKey) {
            // Peers cannot make keyed forks yet, and the parent is never a substitute.
            return {
              kind: "unknown",
              label: exactSession.label,
              detail: `session ${handle} runs on host "${exactSession.host}" and cannot be forked for thread ${exactSession.forkKey} from this node.`,
              sessionWakeReason: "session_fork_unavailable",
            };
          }
          const afterForward = this.resolveTarget(input);
          if (
            (afterForward.kind === "resolved_session" && afterForward.session.nodeId === forwarded.nodeId)
            || (afterForward.kind === "resolved" && afterForward.agent.id === forwarded.endpoint.agentId)
          ) {
            this.options.log?.(
              `[openscout-runtime] resolved session address ${exactSession.label} on its owning host ${forwarded.nodeId}`,
            );
            return afterForward;
          }
          return {
            kind: "unknown",
            label: exactSession.label,
            detail: `${exactSession.label} was found on host "${exactSession.host}" but is not routable from this broker`,
            sessionWakeReason: "session_forward_unroutable",
          };
        }
        // Native session id scoped to a known remote peer (`<nodeId>/<harness>/<id>`
        // or `session:<harness>:<id>@<host>`): fall through to `wakeExactHarnessSession`
        // with `host` set so only that peer's harness store is asked.
        if (!this.options.wakeExactHarnessSession) {
          return native;
        }
      }
      if (!this.options.wakeExactHarnessSession) {
        return {
          kind: "unknown",
          label: exactSession.label,
          detail: (native.kind === "unknown" ? native.detail : undefined)
            ?? `session ${exactSession.nativeSessionId} is not currently routable (no live endpoint and no wake path)`,
        };
      }
      const wake = await this.options.wakeExactHarnessSession({
        nativeSessionId: exactSession.nativeSessionId,
        harness: exactSession.harness,
        ...(exactSession.host ? { host: exactSession.host } : {}),
        projectPath: exactSession.projectPath ?? resolveOptions.projectPath,
        fallbackCwd: resolveOptions.currentDirectory,
        requesterId: resolveOptions.requesterId,
        ...(exactSession.forkIfLive ? { forkIfLive: true } : {}),
        ...(exactSession.forkKey ? { forkKey: exactSession.forkKey } : {}),
      });
      if (!wake.ok) {
        // No transcript on this host carries the id, so the channel
        // registration is the only thing known about the session. A keyed
        // fork never falls back to it: that would write into the parent.
        if (channelOnly && wake.reason === "session_unknown" && !exactSession.forkKey) return native;
        return {
          kind: "unknown",
          label: exactSession.label,
          detail: wake.detail || wake.reason,
          sessionWakeReason: wake.reason,
        };
      }
      if (wake.forkedSession) {
        const fork = wake.forkedSession;
        const forkResolution = this.resolveTarget({
          ...input,
          target: {
            kind: "session_id",
            sessionId: fork.sessionId,
            ...(exactSession.harness ? { harness: exactSession.harness } : {}),
            ...(exactSession.host ? { host: exactSession.host } : {}),
          },
          targetSessionId: undefined,
        });
        if (forkResolution.kind === "resolved_session") {
          this.options.log?.(
            `[openscout-runtime] exact harness session ${exactSession.label} is live; continuing as fork ${fork.sessionId}`,
          );
          return { ...forkResolution, sessionFork: fork };
        }
        return {
          kind: "unknown",
          label: exactSession.label,
          detail: `session ${exactSession.nativeSessionId} fork ${fork.sessionId} did not produce a routable session`,
          sessionWakeReason: "session_fork_unroutable",
        };
      }
      if (exactSession.forkKey) {
        // An agent thread must run in its own fork; the parent session is
        // never a substitute.
        return {
          kind: "unknown",
          label: exactSession.label,
          detail: `session ${exactSession.nativeSessionId} could not be forked for thread ${exactSession.forkKey} on this node. `
            + "Send the message to the DM to open a new thread, or target the agent's session to use its main session.",
          sessionWakeReason: "session_fork_unavailable",
        };
      }
      const afterWake = this.resolveTarget(input);
      if (afterWake.kind === "resolved" || afterWake.kind === "resolved_session") {
        this.options.log?.(
          `[openscout-runtime] woke exact harness session ${exactSession.label}`,
        );
        return afterWake;
      }
      return {
        kind: "unknown",
        label: exactSession.label,
        detail: afterWake.kind === "unknown"
          ? (afterWake.detail ?? `session ${exactSession.nativeSessionId} still not routable after wake`)
          : `session ${exactSession.nativeSessionId} wake did not produce a session resolution`,
      };
    }

    if (native.kind !== "unknown" || !this.options.routeAliasService) return native;
    const label = target?.kind === "agent_label"
      ? target.label
      : !target
      ? input.targetLabel?.trim()
      : undefined;
    if (!label) return native;
    try {
      const alias = this.options.routeAliasService.resolveBareForDispatch(label, caller);
      return alias ? { ...alias.resolution, aliasResolution: alias.proof } : native;
    } catch (error) {
      return {
        kind: "unknown",
        label,
        detail: `${native.detail ?? `no agent matches ${label}`}; route alias ${label} lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        ...(error instanceof BrokerRouteAliasError ? { diagnosticCode: error.code } : {}),
      };
    }
  }

  resolveInvocationTarget(
    payload: InvocationRequest & BrokerRouteTargetInput,
  ): Promise<InvocationResolution> {
    const contextDirectory = typeof payload.context?.currentDirectory === "string"
      ? payload.context.currentDirectory.trim() || undefined
      : undefined;
    return this.resolveWithImplicitProjectAgent({
      target: payload.target,
      targetAgentId: payload.targetAgentId,
      targetSessionId: payload.targetSessionId,
      targetLabel: payload.targetLabel,
      routePolicy: payload.routePolicy,
      execution: payload.execution,
      projectAgent: undefined,
    }, {
      requesterId: payload.requesterId,
      currentDirectory: contextDirectory ?? projectPathRouteTarget(payload),
      projectPath: projectPathRouteTarget(payload),
      reason: "implicit project invocation card",
    });
  }
}

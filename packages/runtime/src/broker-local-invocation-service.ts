import { invocationWorkId } from "./broker-failed-work.js";
import { assertLocalPlacement, isCodexSandboxMode } from "./permission-policy.js";
import { assertEnforcedA2APostureOnEndpoint } from "./broker-a2a-posture.js";
import { sandboxRequestSchema } from "./broker-command-boundary-schemas.js";
import { SandboxManager, SandboxPolicyError, type HostWorkloadPolicy } from "./sandbox/manager.js";
import { admitAgentWorkspaceDispatch } from "./agent-workspace.js";
import { hasLiveAcpWorker } from "./acp-agent-invocation.js";
import type { ActiveTurnTracker } from "./broker-turn-actuator.js";
import { warmWorkerContinuation, HostLaunchDeferred, type HostLaunchAdmission } from "./host-launch-admission.js";
import { deferredDispatchCheckedAt } from "./broker-dispatch-recovery-service.js";
import { failureCauseForError } from "./failed-run-error.js";
import { brokerAttributionFromMetadata, withMeshPeerKeyIds } from "./broker-attribution.js";
import { withManagedPermissionContext } from "./managed-permission.js";
import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";
import { isCodexAppServerControlError } from "@openscout/agent-sessions/local";
import { readRuntimeMessage } from "./broker-message-records.js";
import {
  buildScoutReturnAddress,
  inferAgentRunSource,
  inferExecutionMode,
  isExecutionMode,
  runtimeDimensionResolution,
  sessionTaskHeadline,
  validateWorkloadSlug,
  type ActorIdentity,
  type AgentDefinition,
  type AgentEndpoint,
  type ConversationDefinition,
  type ExecutionMode,
  type FlightRecord,
  type InvocationRequest,
  type MessageRecord,
  type SandboxCapabilities,
  type SandboxProfileConfig,
  type SandboxProvider,
  type SandboxReceipt,
  type SandboxRequest,
  type ScoutCodexAppServerIdentity,
  type ScoutExecutionResolution,
} from "@openscout/protocol";

import {
  A2APeerError,
  invokeA2AHttpEndpoint,
  isA2AHttpEndpoint,
  type A2AHttpInvocationResult,
} from "./a2a-http-endpoint.js";
import { invokeCloudAgentEndpoint } from "./cloud-agent-invocation.js";
import type { CloudSteerApprovalStore } from "./cloud-steer-approvals.js";
import { isCloudAgentEndpoint } from "./harness-adapter/runtime-descriptors.js";
import { latestEndpointForAgent } from "./broker-endpoint-selection.js";
import {
  localEndpointProviderSessionId,
  localEndpointTraceSessionId,
  observedRuntimeForEndpoint,
  observedModelForExpected,
  promoteLocalEndpointProviderSession,
} from "./broker-local-endpoint-resolver.js";
import {
  clearedTransientStatusMetadata,
  dispatchAckStrategyForEndpoint,
  endpointMatchesTargetSession,
  invocationTargetSessionId,
  isTerminalFlightState,
  shouldNotifyInvocationRequester,
  staleLocalEndpointReason,
  type InvocationStatusPatch,
} from "./broker-local-invocation-helpers.js";
import { surfaceReceipt } from "./in-place/ladder.js";
import { isBrokerRunnableLocalAgentTransport, isDirectLocalAgentTransport } from "./local-agent-transports.js";
import { isLocalAgentEndpointAlive, isLocalAgentEndpointAliveAsync, SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY } from "./local-agents.js";
import type { PairingInvocationResult } from "./pairing-session-agents.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";
import { isRequesterWaitTimeoutError } from "./requester-timeout.js";
import { isDispatchStalledError } from "./dispatch-stalled.js";
import { isDeliveryBlockedError } from "./delivery-blocked.js";
import { IN_PLACE_CHECKPOINT_KEY, readInPlaceCheckpoint, type InPlaceCheckpoint } from "./in-place/checkpoint.js";
import { invokeCodexAppServerAgent, isCodexAppServerExitError, isCodexThreadHeldExternallyError } from "./codex-app-server.js";
import { currentTraceContext, traceContextFromAskTrace, withTraceSpan } from "./trace-context.js";
import { sessionAliasAckSummary } from "./session-alias.js";
import { createInvocationResultReplyIntent, invocationResultMessageId } from "./broker-invocation-result-delivery-service.js";

// How long a thread_held_externally park waits before the recovery sweep may
// retry the resume. Bounds the resume-attempt cadence while an external app
// (e.g. the Codex desktop app) holds the thread's writer lock.
const HELD_THREAD_RETRY_DELAY_MS = 30_000;

type LocalInvocationRuntime = {
  actor(actorId: string): ActorIdentity | undefined;
  agent(agentId: string): AgentDefinition | undefined;
  conversation(conversationId: string): ConversationDefinition | undefined;
  message(messageId: string): MessageRecord | undefined;
  readMessage?(messageId:string):Promise<MessageRecord|undefined>;
  flightForInvocation(invocationId: string): FlightRecord | undefined;
  snapshot(): RuntimeSnapshot;
};

type LocalInvocationTargetIdentity = {
  id: string;
  displayName: string;
  handle?: string;
  definitionId?: string;
  selector?: string;
  defaultSelector?: string;
};

type LocalInvocationEndpointResolver = {
  activeLocalEndpointForAgent(
    agentId: string,
    harness?: AgentEndpoint["harness"],
    targetSessionId?: string,
  ): AgentEndpoint | undefined;
  resolveLocalEndpointForInvocation(invocation: InvocationRequest, admitLaunch?: () => Promise<boolean>): Promise<AgentEndpoint | undefined>;
  prepareLocalEndpointForInvocation(endpoint: AgentEndpoint): Promise<AgentEndpoint>;
};

type LocalAgentInvocationResult = {
  output: string;
  externalSessionId?: string | null;
  metadata?: Record<string, unknown>;
};

type LocalAgentInvocationHooks = {
  onSessionObserved?: (metadata: Record<string, unknown>) => Promise<void> | void;
  onProgress?: (summary: string) => Promise<void> | void;
  onCodexSubmission?: Parameters<typeof invokeCodexAppServerAgent>[0]["onSubmission"];
  shouldContinue?: () => boolean;
  inPlaceCheckpoint?: () => InPlaceCheckpoint | null;
  saveInPlaceCheckpoint?: (checkpoint: InPlaceCheckpoint | null) => Promise<void> | void;
};

type InvocationExecutorResult =
  | PairingInvocationResult
  | A2AHttpInvocationResult
  | LocalAgentInvocationResult;

function executionResolutionWithObservedEndpoint(
  resolution: ScoutExecutionResolution | null | undefined,
  endpoint: AgentEndpoint,
  fallbackObservedAt: number,
): ScoutExecutionResolution | null {
  if (!resolution) {
    return null;
  }
  const observed = observedRuntimeForEndpoint(endpoint);
  const hasObserved = Boolean(observed.harness || observed.model || observed.reasoningEffort);
  const metadataObservedAt = endpoint.metadata?.observedRuntimeAt;
  const observedAt = typeof metadataObservedAt === "number" && Number.isFinite(metadataObservedAt)
    ? metadataObservedAt
    : fallbackObservedAt;
  const dimension = (key: "harness" | "model" | "reasoningEffort") => runtimeDimensionResolution({
    requested: resolution[key].requested,
    resolved: resolution[key].resolved,
    source: resolution[key].source,
    observed: (key === "model" ? observedModelForExpected(observed, resolution[key].resolved) : observed[key])
      ?? resolution[key].observed,
    observedAt: observed[key] ? observedAt : resolution[key].observedAt,
  });
  const sessionId = localEndpointTraceSessionId(endpoint);
  const codexAppServer = codexAppServerIdentityForEndpoint(endpoint) ?? resolution.codexAppServer;
  return {
    ...resolution,
    harness: dimension("harness"),
    model: dimension("model"),
    reasoningEffort: dimension("reasoningEffort"),
    ...(sessionId ? { sessionId } : {}),
    ...(hasObserved ? { observedAt } : {}),
    ...(codexAppServer ? { codexAppServer } : {}),
  };
}

/** Which Codex app-server served this endpoint, as recorded from `initialize`. */
function codexAppServerIdentityForEndpoint(endpoint: AgentEndpoint): ScoutCodexAppServerIdentity | undefined {
  const value = endpoint.metadata?.codexAppServer;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.connection !== "spawned" && record.connection !== "attached") return undefined;
  return record as unknown as ScoutCodexAppServerIdentity;
}

async function invocationWithOriginatingMessageAttachments(
  invocation: InvocationRequest,
  runtime: LocalInvocationRuntime,
): Promise<InvocationRequest> {
  if (!invocation.messageId) {
    return invocation;
  }

  const attachments = (await readRuntimeMessage(runtime,invocation.messageId))?.attachments;
  if (!attachments?.length) {
    return invocation;
  }

  return {
    ...invocation,
    context: {
      ...(invocation.context ?? {}),
      [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: attachments.map((attachment) => ({
        id: attachment.id,
        mediaType: attachment.mediaType,
        ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
        ...(attachment.url ? { url: attachment.url } : {}),
        ...(attachment.blobKey ? { blobKey: attachment.blobKey } : {}),
        ...(attachment.blob ? { blob: attachment.blob, conversationId: invocation.conversationId, messageId: invocation.messageId } : {}),
      })),
    },
  };
}

export type SandboxedInvocationDecision = {
  profile: string;
  config: SandboxProfileConfig;
  provider: SandboxProvider;
  capabilities: SandboxCapabilities;
  executionMode?: ExecutionMode;
  workload?: string;
};

export type SandboxedInvocationResult = {
  ok: boolean;
  output: string;
  receipt: SandboxReceipt;
  error?: string;
};

export type BrokerLocalInvocationServiceOptions = {
  invokeCloudAgentEndpoint?: typeof invokeCloudAgentEndpoint;
  /** Operator approvals an agent needs to steer a cloud session started outside Scout. */
  cloudSteerApprovals?: CloudSteerApprovalStore;
  pendingTaskFollowups?: (invocationId: string) => Promise<MessageRecord[]>;
  nodeId: string;
  runtime: LocalInvocationRuntime;
  endpointResolver: LocalInvocationEndpointResolver;
  /**
   * Why this invocation must not start a worker now (an archived agent
   * thread, for one), checked before its endpoint is resolved and again
   * before it is prepared. Undefined lets it start.
   */
  refuseLaunch?: (invocation: InvocationRequest) => string | undefined;
  activeInvocationTasks: Map<string, Promise<void>>;
  activeTurnTracker?: ActiveTurnTracker;
  launchAdmission?: Pick<HostLaunchAdmission, "wait" | "reserve">;
  /** Physical transport liveness, independent of the most recent turn result. */
  isLocalAgentEndpointAlive?: (endpoint: AgentEndpoint) => boolean;
  /**
   * Applies a status patch to the invocation's current flight and funnels it
   * through the durable write path (recordFlight), so terminal-state hooks
   * (normalizeRecordedFlight, promoteInvocationFlightToWork,
   * maybeForwardFlightToAuthority) keep firing. Returns the persisted record.
   * Throws if the invocation has no recorded flight — dispatch persists the
   * initial flight before launch, so a missing flight is an invariant breach.
   */
  transitionInvocation: (
    invocationId: string,
    patch: InvocationStatusPatch,
    eligible?: () => boolean,
  ) => Promise<FlightRecord>;
  persistEndpoint: (endpoint: AgentEndpoint) => Promise<void>;
  /** Durable metadata write that must not trigger queued dispatch recovery. */
  persistEndpointWithoutRecovery: (endpoint: AgentEndpoint) => Promise<void>;
  deferInvocationRetry?: (invocationId: string, notBeforeTs: number) => void;
  postInvocationStatusMessage: (
    invocation: InvocationRequest,
    flight: { id?: string; summary?: string; error?: string },
  ) => Promise<void>;
  deliverInvocationResult: (invocationId: string) => Promise<unknown>;
  existingBrokerReplyForInvocation: (
    invocation: InvocationRequest,
    agentId: string,
    sinceMs: number,
  ) => MessageRecord | null | Promise<MessageRecord|null>;
  completeInvocationForBrokerReply: (
    invocation: InvocationRequest,
    reply: MessageRecord,
  ) => Promise<boolean>;
  messageVisibilityForConversation: (conversation?: ConversationDefinition) => MessageRecord["visibility"];
  scoutbotReplyProvenanceMetadata: (invocation: InvocationRequest) => Record<string, unknown>;
  invokePairingSessionEndpoint: (
    endpoint: AgentEndpoint,
    invocation: InvocationRequest,
  ) => Promise<PairingInvocationResult>;
  invokeA2AHttpEndpoint?: (
    endpoint: AgentEndpoint,
    invocation: InvocationRequest,
  ) => Promise<A2AHttpInvocationResult>;
  invokeLocalAgentEndpoint: (
    endpoint: AgentEndpoint,
    invocation: InvocationRequest,
    hooks?: LocalAgentInvocationHooks,
  ) => Promise<LocalAgentInvocationResult>;
  sandboxManager?: SandboxManager;
  hostWorkloadPolicy?: HostWorkloadPolicy;
  /**
   * Durably attach a captured SandboxReceipt to a specific flight by ID
   * inside the serialized flight writer without altering which flight is
   * currently active for the invocation (preserveCurrent).
   */
  attachSandboxReceiptToFlight?: (flightId: string, receipt: SandboxReceipt) => Promise<void>;
  invokeSandboxedInvocation?: (input: {
    invocation: InvocationRequest;
    flightId: string;
    decision: SandboxedInvocationDecision;
    target: LocalInvocationTargetIdentity;
    actor?: ActorIdentity;
    agent?: AgentDefinition;
    previousEndpoint?: AgentEndpoint;
    signal: AbortSignal;
    timeoutMs?: number;
  }) => Promise<SandboxedInvocationResult>;
  error?: (message: string, detail?: unknown) => void;
  warn?: (message: string) => void;
  now?: () => number;
};

export class BrokerLocalInvocationService {
  readonly #waitingToLaunch = new Set<string>();
  readonly #activeEndpointTasks = new Map<string, Promise<void>>();
  readonly #activeSandboxAborts = new Map<string, AbortController>();

  constructor(private readonly options: BrokerLocalInvocationServiceOptions) {}

  abortSandboxedInvocation(invocationId: string, reason = "Invocation cancelled."): void {
    const controller = this.#activeSandboxAborts.get(invocationId);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
  }

  /**
   * Direct local adapters execute on this service's canonical endpoint lane.
   * Availability may admit the next command while the prior completed flight
   * still awaits its idle endpoint write; execution remains serialized below.
   * Codex is excluded: an uncertain submission can release this lane while its
   * native turn remains unresolved, so it cannot yet promise queued execution.
   * Terminal transports, remote endpoints and other adapters do not inherit it.
   */
  supportsQueuedEndpoint(endpoint: AgentEndpoint): boolean {
    return endpoint.nodeId === this.options.nodeId
      && endpoint.transport !== "codex_app_server"
      && isDirectLocalAgentTransport(endpoint.transport);
  }

  hasActiveInvocation(invocationId: string): boolean {
    return this.options.activeInvocationTasks.has(invocationId);
  }

  hasExecutingInvocation(invocationId: string): boolean {
    return this.hasActiveInvocation(invocationId) && !this.#waitingToLaunch.has(invocationId);
  }

  private waitingFlight(invocationId: string, flightId: string): FlightRecord | undefined {
    const flight = this.options.runtime.flightForInvocation(invocationId);
    return flight?.id === flightId && (flight.state === "queued" || flight.state === "waking") ? flight : undefined;
  }

  private async parkLaunch(invocationId: string, flightId: string, reason: string): Promise<void> {
    const flight = this.waitingFlight(invocationId, flightId);
    if (!flight || this.#waitingToLaunch.has(invocationId)) return;
    this.#waitingToLaunch.add(invocationId);
    // A retry may already have consumed the prior timestamp. Persist fresh
    // evidence once for this wait so a broker restart can resume it safely.
    const checkedAt = Math.max(this.now(), (deferredDispatchCheckedAt(flight) ?? 0) + 1);
    await this.options.transitionInvocation(invocationId, {
      state: "queued", summary: `Waiting to start a local worker: ${reason}.`,
      metadata: { dispatchOutcome: { status: "not_submitted", reason: "host_launch_admission", checkedAt } },
    }, () => Boolean(this.waitingFlight(invocationId, flightId)));
  }

  private async admitLaunch(invocationId: string, flightId: string): Promise<boolean> {
    const flight = this.options.runtime.flightForInvocation(invocationId);
    if (flight?.id !== flightId || isTerminalFlightState(flight.state)) return false;
    // An in-place recovery watches for a previous submission's answer.
    // Preserve its checkpoint and never manufacture new pre-submit evidence.
    if (!this.options.launchAdmission || !this.waitingFlight(invocationId, flightId)) return true;
    try {
      return await this.options.launchAdmission.wait(
        () => Boolean(this.waitingFlight(invocationId, flightId)),
        reason => this.parkLaunch(invocationId, flightId, reason),
      );
    } finally { this.#waitingToLaunch.delete(invocationId); }
  }

  launch(invocation: InvocationRequest): void {
    if (this.options.activeInvocationTasks.has(invocation.id)) {
      return;
    }

    const task = Promise.resolve()
      .then(() => withManagedPermissionContext(invocation, () => this.execute(invocation)))
      .catch((error) => {
        this.options.error?.(`[openscout-runtime] local invocation ${invocation.id} crashed:`, error);
      })
      .finally(() => {
        this.options.activeInvocationTasks.delete(invocation.id);
      });
    this.options.activeInvocationTasks.set(invocation.id, task);
  }

  async execute(invocation: InvocationRequest): Promise<void> {
    const parent = traceContextFromAskTrace(invocation.trace) ?? currentTraceContext();
    return withTraceSpan({
      name: "invocation.execute",
      kind: "INTERNAL",
      ...(parent ? { parent } : {}),
      attributes: {
        "scout.invocation_id": invocation.id,
        "scout.target_agent_id": invocation.targetAgentId,
        ...(invocation.execution?.harness ? { "scout.harness": invocation.execution.harness } : {}),
      },
    }, () => this.executeTraced(invocation));
  }

  private async executeTraced(invocation: InvocationRequest): Promise<void> {
    if (this.currentFlightIsTerminal(invocation.id)) return;
    const agent = this.options.runtime.agent(invocation.targetAgentId);
    const actor = this.options.runtime.actor(invocation.targetAgentId) ?? agent;
    const target = localInvocationTargetIdentity(invocation.targetAgentId, agent, actor);
    let endpoint: AgentEndpoint | undefined;
    const previousEndpoint = this.options.endpointResolver.activeLocalEndpointForAgent(
      invocation.targetAgentId,
      invocation.execution?.harness,
      invocationTargetSessionId(invocation),
    );

    const initial = this.options.runtime.flightForInvocation(invocation.id);
    const outcome = initial?.metadata?.dispatchOutcome;
    const needsReplacement = typeof outcome === "object" && outcome !== null && "reason" in outcome
      && outcome.reason === "local_worker_replacement";
    const initialFlightId = initial?.id;
    if (!initialFlightId) return;
    let aborted = false;
    let admittedAt: number | undefined;
    const admit = async () => {
      const admitted = await this.admitLaunch(invocation.id, initialFlightId);
      if (admitted) admittedAt = this.now();
      aborted = !admitted;
      return admitted;
    };
    const runSource = inferAgentRunSource(invocation);
    const rawExplicitExecutionMode = invocation.execution?.executionMode
      ?? (isExecutionMode(invocation.metadata?.executionMode) ? invocation.metadata.executionMode : undefined);
    const rawWorkload =
      typeof invocation.execution?.workload === "string" && invocation.execution.workload.trim()
        ? invocation.execution.workload.trim()
        : typeof invocation.metadata?.workload === "string" && invocation.metadata.workload.trim()
          ? invocation.metadata.workload.trim()
          : undefined;
    const effectiveExecutionMode = inferExecutionMode({
      explicit: rawExplicitExecutionMode,
      workload: rawWorkload,
      source: runSource,
    });
    const effectiveWorkload = rawWorkload;

    if (rawWorkload !== undefined && !validateWorkloadSlug(rawWorkload)) {
      await this.handlePreparationError(
        invocation,
        target,
        new SandboxPolicyError("sandbox_execution_mode_violation", `Invalid workload slug '${rawWorkload}'.`),
        initialFlightId,
      );
      return;
    }
    if (rawExplicitExecutionMode === "work" && effectiveWorkload) {
      await this.handlePreparationError(
        invocation,
        target,
        new SandboxPolicyError("sandbox_execution_mode_violation", "executionMode='work' cannot specify a workload slug."),
        initialFlightId,
      );
      return;
    }

    const rawAskSandbox = invocation.execution?.sandbox;
    const actorSandbox = actor?.metadata?.sandbox;
    const rawAgentSandbox = isCodexSandboxMode(actorSandbox) ? undefined : actorSandbox;
    const sandboxRequested =
      rawAskSandbox !== undefined
      || rawAgentSandbox !== undefined
      || invocation.execution?.placement === "sandboxed";

    if (sandboxRequested) {
      const attribution = brokerAttributionFromMetadata(invocation.metadata);
      const verifiedOperator = attribution?.source === "local-admin";
      try {
        let askSandbox: SandboxRequest | undefined;
        if (rawAskSandbox !== undefined) {
          const parsedAsk = sandboxRequestSchema.safeParse(rawAskSandbox);
          if (!parsedAsk.success) {
            throw new SandboxPolicyError(
              "sandbox_requirement_unmet",
              `Malformed invocation sandbox request: ${parsedAsk.error.issues.map((i) => i.message).join("; ")}`,
            );
          }
          askSandbox = parsedAsk.data;
        }
        let agentSandbox: SandboxRequest | undefined;
        if (rawAgentSandbox !== undefined) {
          const parsedAgent = sandboxRequestSchema.safeParse(rawAgentSandbox);
          if (!parsedAgent.success) {
            throw new SandboxPolicyError(
              "sandbox_requirement_unmet",
              `Malformed agent sandbox policy: ${parsedAgent.error.issues.map((i) => i.message).join("; ")}`,
            );
          }
          agentSandbox = parsedAgent.data;
        }

        if (!this.options.sandboxManager) {
          const explicitOptOutOnly =
            invocation.execution?.placement !== "sandboxed"
            && askSandbox?.profile === "none"
            && !askSandbox.require
            && !agentSandbox?.profile
            && !agentSandbox?.require;
          if (!explicitOptOutOnly) {
            throw new SandboxPolicyError(
              "sandbox_unavailable",
              "Sandbox requested, but no sandbox manager is configured on this host. Local execution refused.",
            );
          }
        } else {
          const decision = await this.options.sandboxManager.resolveAndValidate({
            askSandbox,
            agentSandbox,
            verifiedOperator,
            executionMode: effectiveExecutionMode,
            workload: effectiveWorkload,
          });
          if (decision.mode === "sandboxed") {
            if (
              decision.provider.id === "host"
              || decision.capabilities.boundary.value === "none"
              || decision.capabilities.boundary.enforcement.trust !== "enforced"
            ) {
              throw new SandboxPolicyError(
                "sandbox_requirement_unmet",
                `Sandbox profile '${decision.profile}' does not enforce an isolated non-host boundary.`,
              );
            }
            if (
              decision.executionMode === "workload"
              && this.options.hostWorkloadPolicy?.requireApiCredentials
              && decision.capabilities.credentials.value.includes("host_ambient")
            ) {
              throw new SandboxPolicyError(
                "workload_credentials_required",
                `Sandbox profile '${decision.profile}' exposes host_ambient credentials, which is refused for executionMode='workload' when workloads.requireApiCredentials is enabled.`,
              );
            }
            const requiresExternalSandbox =
              invocation.execution?.permissionProfile === "external_sandbox"
              || actor?.metadata?.permissionProfile === "external_sandbox"
              || previousEndpoint?.metadata?.permissionProfile === "external_sandbox";
            if (requiresExternalSandbox) {
              const isolated =
                decision.capabilities.boundary.value === "container"
                || decision.capabilities.boundary.value === "vm"
                || decision.capabilities.boundary.value === "remote_vm";
              if (!isolated) {
                throw new SandboxPolicyError(
                  "sandbox_requirement_unmet",
                  "permissionProfile='external_sandbox' requires an enforced container or VM boundary.",
                );
              }
            }
            const a2aPosture = typeof invocation.metadata?.a2aExecutionPosture === "string"
              ? invocation.metadata.a2aExecutionPosture
              : undefined;
            if (
              a2aPosture === "approve-on-effect"
              && !(invocation.metadata?.a2aOperatorApproved === true && typeof invocation.metadata?.a2aApprovalId === "string" && invocation.metadata.a2aApprovalId.trim().length > 0)
            ) {
              throw new SandboxPolicyError(
                "sandbox_requirement_unmet",
                "A2A posture 'approve-on-effect' requires explicit local operator approval before execution.",
              );
            }
            const requiresReadOnly =
              a2aPosture === "read-only"
              || invocation.execution?.permissionProfile === "observe"
              || invocation.execution?.permissionProfile === "review"
              || actor?.metadata?.permissionProfile === "observe"
              || actor?.metadata?.permissionProfile === "review"
              || previousEndpoint?.metadata?.permissionProfile === "observe"
              || previousEndpoint?.metadata?.permissionProfile === "review";
            if (requiresReadOnly) {
              throw new SandboxPolicyError(
                "sandbox_requirement_unmet",
                "Read-only permission profiles (observe/review) are not yet enforced inside sandboxed CLI execution.",
              );
            }
            if (invocation.execution?.reasoningEffort) {
              throw new SandboxPolicyError(
                "sandbox_requirement_unmet",
                "reasoningEffort is not yet supported on sandboxed invocations.",
              );
            }
            if (invocation.execution?.placement === "foreground" || invocation.execution?.placement === "attached") {
              throw new SandboxPolicyError(
                "sandbox_requirement_unmet",
                `Sandboxed execution cannot use placement='${invocation.execution.placement}'.`,
              );
            }
            if (
              invocation.execution?.targetSessionId
              || invocation.execution?.session === "existing"
              || invocation.execution?.session === "fork"
              || invocation.execution?.forkFromSessionId
              || invocation.execution?.forkFromStateId
            ) {
              throw new SandboxPolicyError(
                "sandbox_requirement_unmet",
                "Sandboxed execution cannot attach to, reuse, or fork an existing host session.",
              );
            }
            if (invocation.messageId) {
              const msg = await readRuntimeMessage(this.options.runtime, invocation.messageId);
              if (msg?.attachments?.length) {
                throw new SandboxPolicyError(
                  "sandbox_requirement_unmet",
                  "Message attachments are not yet supported on sandboxed invocations.",
                );
              }
            }
            if (!this.options.invokeSandboxedInvocation) {
              throw new SandboxPolicyError(
                "sandbox_unavailable",
                `Sandbox profile '${decision.profile}' validated, but no sandbox executor is wired on this runtime. Local execution refused.`,
              );
            }
            if (!await admit()) {
              return;
            }
            await this.executeInSandbox(invocation, initialFlightId, decision, target, actor, agent, previousEndpoint);
            return;
          }
        }
      } catch (error) {
        await this.handlePreparationError(invocation, target, error, initialFlightId);
        return;
      }
    }

    try {
      if (invocation.execution?.placement === "sandboxed") {
        throw new SandboxPolicyError(
          "sandbox_unavailable",
          "placement='sandboxed' requires a validated sandbox profile; local host fallback refused.",
        );
      }
      if (effectiveExecutionMode === "workload" && this.options.hostWorkloadPolicy?.requireApiCredentials) {
        const detail = this.options.hostWorkloadPolicy.error
          ? ` (${this.options.hostWorkloadPolicy.error})`
          : "";
        throw new SandboxPolicyError(
          "workload_credentials_required",
          `executionMode='workload' cannot run on host_ambient personal credentials when workloads.requireApiCredentials is enabled${detail}. Configure a proxied API/WAG sandbox profile.`,
        );
      }
      assertLocalPlacement(invocation.execution?.permissionProfile, actor?.metadata?.permissionProfile, previousEndpoint?.metadata?.permissionProfile);
      this.assertLaunchAllowed(invocation);
      endpoint = await this.options.endpointResolver.resolveLocalEndpointForInvocation(invocation, admit);
      assertEnforcedA2APostureOnEndpoint(invocation, endpoint);
    } catch (error) {
      await this.handlePreparationError(invocation, target, error);
      return;
    }
    if (aborted || this.options.runtime.flightForInvocation(invocation.id)?.id !== initialFlightId || this.currentFlightIsTerminal(invocation.id)) return;

    if (!endpoint) {
      await this.executeOnEndpoint(invocation, endpoint, previousEndpoint);
      return;
    }

    // Resolve aliases before scheduling. The endpoint is the stable execution
    // owner even when preparation promotes its provider session identity.
    // Fresh isolated endpoints get independent lanes for the same agent.
    const ownerKey = [endpoint.nodeId, endpoint.harness, endpoint.id].join("\u0000");
    const previousTask = this.#activeEndpointTasks.get(ownerKey);
    const localWorker = endpoint.transport !== "ghostty" && isBrokerRunnableLocalAgentTransport(endpoint.transport);
    const laneWait = previousTask && localWorker && this.options.launchAdmission
      ? this.parkLaunch(invocation.id, initialFlightId, "waiting for the preceding turn") : undefined;
    const task = (laneWait ?? Promise.resolve())
      .finally(() => previousTask?.catch(() => undefined))
      .then(async () => {
        // The resolver may already have reserved a start for a wake. A turn
        // queued behind another on this endpoint needs a new host decision.
        if (this.options.runtime.flightForInvocation(invocation.id)?.id !== initialFlightId) return;
        const owner = endpoint!;
        const gate = this.options.launchAdmission;
        const warm = gate && !needsReplacement && (owner.transport === "tmux"
          ? await isLocalAgentEndpointAliveAsync(owner)
          : owner.transport.endsWith("_acp") && await hasLiveAcpWorker(owner.id));
        if (warm && gate) {
          this.#waitingToLaunch.delete(invocation.id);
          if (this.options.runtime.flightForInvocation(invocation.id)?.id !== initialFlightId) return;
          await warmWorkerContinuation.run({ endpointId: owner.id, reserve: () => gate.reserve() },
            () => this.executeOnEndpoint(invocation, owner, previousEndpoint));
          return;
        }
        const freshReservation = admittedAt !== undefined && this.now() - admittedAt < 2_000 && !previousTask;
        if (!freshReservation && localWorker && !await admit()) return;
        await this.executeOnEndpoint(invocation, endpoint, previousEndpoint);
      });
    this.#activeEndpointTasks.set(ownerKey, task);
    try {
      await task;
    } finally {
      this.#waitingToLaunch.delete(invocation.id);
      if (this.#activeEndpointTasks.get(ownerKey) === task) {
        this.#activeEndpointTasks.delete(ownerKey);
      }
    }
  }

  private async executeInSandbox(
    invocation: InvocationRequest,
    flightId: string,
    decision: SandboxedInvocationDecision,
    target: LocalInvocationTargetIdentity,
    actor?: ActorIdentity,
    agent?: AgentDefinition,
    previousEndpoint?: AgentEndpoint,
  ): Promise<void> {
    const isExecutingFlightCurrent = (): boolean =>
      this.options.runtime.flightForInvocation(invocation.id)?.id === flightId;
    const executingFlightIsTerminalOrSuperseded = (): boolean => {
      const current = this.options.runtime.flightForInvocation(invocation.id);
      if (!current || current.id !== flightId) return true;
      return isTerminalFlightState(current.state);
    };

    if (executingFlightIsTerminalOrSuperseded()) return;
    const runningFlight = await this.options.transitionInvocation(
      invocation.id,
      {
        state: "running",
        summary: `${target.displayName} running in sandbox ${decision.provider.id}/${decision.profile}.`,
        error: undefined,
        completedAt: undefined,
        metadata: {
          ...clearedTransientStatusMetadata(),
          ...(decision.executionMode ? { executionMode: decision.executionMode } : {}),
          ...(decision.workload ? { workload: decision.workload } : {}),
          dispatchAck: {
            strategy: "sandbox_lease",
            nodeId: this.options.nodeId,
            harness: invocation.execution?.harness ?? previousEndpoint?.harness ?? "sandbox",
            placement: "sandboxed",
            sandboxProvider: decision.provider.id,
            sandboxProfile: decision.profile,
            ...(decision.executionMode ? { executionMode: decision.executionMode } : {}),
            ...(decision.workload ? { workload: decision.workload } : {}),
            acknowledgedAt: this.now(),
          },
        },
      },
      isExecutingFlightCurrent,
    );
    if (
      runningFlight.id !== flightId
      || isTerminalFlightState(runningFlight.state)
      || executingFlightIsTerminalOrSuperseded()
    ) {
      return;
    }

    const controller = new AbortController();
    this.#activeSandboxAborts.set(invocation.id, controller);
    const activeTurnHandle = this.options.activeTurnTracker?.register({
      flightId,
      invocationId: invocation.id,
      endpointId: previousEndpoint?.id,
      sessionId: previousEndpoint?.sessionId,
      agentId: invocation.targetAgentId,
      controller,
    });
    // Keep execution budget strictly separate from caller wait timeoutMs.
    const timeoutMs = invocation.execution?.turnBudgetMs ?? 30 * 60_000;
    const cancelWatch = setInterval(() => {
      if (executingFlightIsTerminalOrSuperseded() && !controller.signal.aborted) {
        controller.abort(new Error("Invocation flight was cancelled or superseded."));
      }
    }, 250);

    try {
      const result = await this.options.invokeSandboxedInvocation!({
        invocation,
        flightId,
        decision,
        target,
        actor,
        agent,
        previousEndpoint,
        signal: controller.signal,
        timeoutMs,
      });
      const attachCapturedReceiptToFlight = async (): Promise<void> => {
        if (result.receipt.outcome !== "captured") {
          return;
        }
        if (this.options.attachSandboxReceiptToFlight) {
          await this.options.attachSandboxReceiptToFlight(flightId, result.receipt);
          return;
        }
        const current = this.options.runtime.flightForInvocation(invocation.id);
        if (
          !current
          || current.id !== flightId
          || current.metadata?.sandboxReceipt !== undefined
        ) {
          return;
        }
        await this.options.transitionInvocation(
          invocation.id,
          {
            state: current.state,
            summary: current.summary,
            output: current.output,
            error: current.error,
            completedAt: current.completedAt,
            metadata: {
              ...(current.metadata ?? {}),
              sandboxReceipt: result.receipt,
            },
          },
          isExecutingFlightCurrent,
        );
      };

      if (executingFlightIsTerminalOrSuperseded()) {
        // Preserve any terminal state or superseding retry flight untouched,
        // while durably linking an already-published result branch and receipt
        // onto this executing flight by ID.
        await attachCapturedReceiptToFlight();
        return;
      }

      if (!result.ok) {
        const failedFlight = await this.options.transitionInvocation(
          invocation.id,
          {
            state: "failed",
            summary: `${target.displayName} failed in sandbox ${decision.profile}.`,
            error: result.error ?? "Sandboxed execution failed.",
            output: result.output || undefined,
            completedAt: this.now(),
            metadata: {
              sandboxReceipt: result.receipt,
            },
          },
          isExecutingFlightCurrent,
        );
        if (failedFlight.id !== flightId || failedFlight.state !== "failed") {
          await attachCapturedReceiptToFlight();
          return;
        }
        await this.options.postInvocationStatusMessage(invocation, failedFlight);
        return;
      }

      const persistedCompleted = await this.options.transitionInvocation(
        invocation.id,
        {
          state: "completed",
          summary: `${target.displayName} completed in sandbox ${decision.profile}.`,
          output: result.output,
          completedAt: this.now(),
          metadata: {
            sandboxReceipt: result.receipt,
          },
        },
        isExecutingFlightCurrent,
      );
      if (persistedCompleted.id !== flightId || persistedCompleted.state !== "completed") {
        // Cancellation or a superseding retry flight won the serialized write
        // race; leave the current flight untouched and enrich this executing
        // flight with its published sandbox receipt.
        await attachCapturedReceiptToFlight();
        return;
      }
      await this.options.deliverInvocationResult(invocation.id);
    } catch (error) {
      await this.handlePreparationError(invocation, target, error, flightId);
    } finally {
      clearInterval(cancelWatch);
      activeTurnHandle?.dispose();
      if (this.#activeSandboxAborts.get(invocation.id) === controller) {
        this.#activeSandboxAborts.delete(invocation.id);
      }
    }
  }

  private assertLaunchAllowed(invocation: InvocationRequest): void {
    const refusal = this.options.refuseLaunch?.(invocation);
    if (refusal) throw new Error(refusal);
  }

  private async handlePreparationError(
    invocation: InvocationRequest,
    target: LocalInvocationTargetIdentity,
    error: unknown,
    expectedFlightId?: string,
  ): Promise<void> {
    const isExpectedFlight = (): boolean =>
      !expectedFlightId || this.options.runtime.flightForInvocation(invocation.id)?.id === expectedFlightId;
    if (!isExpectedFlight() || this.currentFlightIsTerminal(invocation.id)) return;
    if (isCodexThreadHeldExternallyError(error)) {
      // Wake found the session's thread open in another app (single-writer
      // rule). Park the delivery instead of failing it — the retry sweep
      // redispatches once the deferral elapses.
      const checkedAt = this.now();
      await this.options.transitionInvocation(
        invocation.id,
        {
          state: "queued",
          summary: `${target.displayName}'s Codex thread is open in another app. Message stored; will deliver when the thread is released.`,
          metadata: {
            dispatchOutcome: {
              status: "queued_until_online",
              reason: "thread_held_externally",
              checkedAt,
            },
            heldThreadId: error.threadId,
          },
        },
        expectedFlightId ? isExpectedFlight : undefined,
      );
      this.options.deferInvocationRetry?.(invocation.id, checkedAt + HELD_THREAD_RETRY_DELAY_MS);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const failedFlight = await this.options.transitionInvocation(
      invocation.id,
      {
        state: "failed",
        summary: `${target.displayName} could not be prepared.`,
        error: `Endpoint resolution failed before execution: ${message}`,
        completedAt: this.now(),
        metadata: {
          failureStage: "endpoint_resolution",
          failureCause: failureCauseForError(error, "harness_start"),
        },
      },
      expectedFlightId ? isExpectedFlight : undefined,
    );
    if ((!expectedFlightId || failedFlight.id === expectedFlightId) && failedFlight.state === "failed") {
      await this.options.postInvocationStatusMessage(invocation, failedFlight);
    }
  }

  private async executeOnEndpoint(
    invocation: InvocationRequest,
    endpoint: AgentEndpoint | undefined,
    previousEndpoint: AgentEndpoint | undefined,
  ): Promise<void> {
    if (this.currentFlightIsTerminal(invocation.id)) return;
    const current = endpoint && this.options.runtime.snapshot().endpoints[endpoint.id];
    const workspace = endpoint?.cwd && endpoint.metadata?.workspaceOwnership ? endpoint.cwd : undefined;
    const release = workspace ? admitAgentWorkspaceDispatch(workspace) : undefined;
    if (workspace && (!release || !current || current.cwd !== workspace || current.metadata?.worktreeRetiredAt)) {
      release?.();
      await this.handlePreparationError(
        invocation,
        localInvocationTargetIdentity(invocation.targetAgentId,
          this.options.runtime.agent(invocation.targetAgentId), this.options.runtime.actor(invocation.targetAgentId)),
        new Error("The agent workspace is retiring or retired. Start a fresh session to continue."),
      );
      return;
    }
    try {
      await this.executeOnLeasedEndpoint(invocation, endpoint, previousEndpoint);
    } finally {
      release?.();
    }
  }

  private async executeOnLeasedEndpoint(
    invocation: InvocationRequest,
    resolvedEndpoint: AgentEndpoint | undefined,
    previousEndpoint: AgentEndpoint | undefined,
  ): Promise<void> {
    // A queued task may have been cancelled or completed while its owner was
    // busy. Do not even prepare an executor after that terminal decision.
    if (this.currentFlightIsTerminal(invocation.id)) return;
    const agent = this.options.runtime.agent(invocation.targetAgentId);
    const actor = this.options.runtime.actor(invocation.targetAgentId) ?? agent;
    const target = localInvocationTargetIdentity(invocation.targetAgentId, agent, actor);
    let endpoint = resolvedEndpoint;
    try {
      if (actor && endpoint) {
        // Resolution can precede another turn on this lane. Use its latest
        // provider metadata, but never follow an endpoint into another session.
        const snapshot = this.options.runtime.snapshot();
        const latest = snapshot.endpoints[endpoint.id];
        if (latest) {
          if (latest.nodeId !== endpoint.nodeId || latest.harness !== endpoint.harness
            || latest.agentId !== endpoint.agentId || latest.sessionId !== endpoint.sessionId) {
            throw new Error(`Execution owner changed while invocation ${invocation.id} waited for endpoint ${endpoint.id}.`);
          }
          endpoint = latest;
        }
        const targetSessionId = invocationTargetSessionId(invocation);
        if (targetSessionId && !endpointMatchesTargetSession(endpoint, targetSessionId)) {
          throw new Error(`Session ${targetSessionId} no longer belongs to endpoint ${endpoint.id}.`);
        }
        assertLocalPlacement(invocation.execution?.permissionProfile, actor.metadata?.permissionProfile, endpoint.metadata?.permissionProfile);
        this.assertLaunchAllowed(invocation);
        // Preparation can start the native thread before the prompt is built.
        // Keep its original name on the endpoint across promotion and follow-ups.
        if (endpoint.metadata?.placement === "foreground"
          && !endpoint.metadata.initialTaskTitle && !localEndpointProviderSessionId(endpoint)) {
          const workId = invocationWorkId(invocation);
          const work = workId ? snapshot.collaborationRecords[workId] : undefined;
          const name = (work?.kind === "work_item" && sessionTaskHeadline(work.title, 160))
            || sessionTaskHeadline(invocation.task, 160);
          if (name) endpoint = { ...endpoint, metadata: { ...endpoint.metadata, initialTaskTitle: name } };
        }
        endpoint = await this.options.endpointResolver.prepareLocalEndpointForInvocation(endpoint);
      }
    } catch (error) {
      await this.handlePreparationError(invocation, target, error);
      return;
    }
    if (this.currentFlightIsTerminal(invocation.id)) return;

    if (!actor || !endpoint) {
      const targetSessionId = invocationTargetSessionId(invocation);
      const staleEndpointReason = targetSessionId
        ? staleLocalEndpointReason(latestEndpointForAgent(this.options.runtime.snapshot(), invocation.targetAgentId))
        : null;
      if (staleEndpointReason) {
        const failedFlight = await this.options.transitionInvocation(invocation.id, {
          state: "failed",
          summary: `${target.displayName} could not be prepared.`,
          error: `Endpoint resolution failed before execution: ${staleEndpointReason}`,
          completedAt: this.now(),
          metadata: {
            failureStage: "endpoint_resolution",
            failureCause: "endpoint_lost",
            staleLocalRegistration: true,
          },
        });
        await this.options.postInvocationStatusMessage(invocation, failedFlight);
        return;
      }

      await this.options.transitionInvocation(invocation.id, {
        state: "queued",
        summary: `Message stored for ${target.displayName}. Will deliver when online.`,
        metadata: {
          dispatchOutcome: {
            status: "queued_until_online",
            reason: "no_runnable_endpoint",
            checkedAt: this.now(),
          },
        },
      });
      return;
    }

    if (
      endpoint.transport !== "pairing_bridge"
      && !isA2AHttpEndpoint(endpoint)
      && !isCloudAgentEndpoint(endpoint)
      && !isBrokerRunnableLocalAgentTransport(endpoint.transport)
    ) {
      const failedFlight = await this.options.transitionInvocation(invocation.id, {
        state: "failed",
        summary: `${target.displayName} has no supported local executor.`,
        metadata: { failureCause: "harness_start" },
        error: `Endpoint transport ${endpoint.transport} is registered for ${target.id}, but the broker only routes through direct local agent adapters or A2A HTTP endpoints.`,
        completedAt: this.now(),
      });
      await this.options.postInvocationStatusMessage(invocation, failedFlight);
      return;
    }

    const attribution = brokerAttributionFromMetadata(invocation.metadata);
    const runningEndpoint: AgentEndpoint = withMeshPeerKeyIds({
      ...endpoint,
      state: "active",
      metadata: {
        ...(endpoint.metadata ?? {}),
        lastInvocationId: invocation.id,
        lastStartedAt: this.now(),
      },
    }, [attribution?.rootPeerKeyId, attribution?.peerKeyId]);
    await this.options.persistEndpoint(runningEndpoint);
    const restoreUnsubmittedEndpoint = () => this.options.persistEndpoint({
      ...runningEndpoint,
      state: endpoint.state,
    });
    if (this.currentFlightIsTerminal(invocation.id)) {
      await restoreUnsubmittedEndpoint();
      return;
    }

    const hostRunSource = inferAgentRunSource(invocation);
    const hostWorkload =
      typeof invocation.execution?.workload === "string" && invocation.execution.workload.trim()
        ? invocation.execution.workload.trim()
        : typeof invocation.metadata?.workload === "string" && invocation.metadata.workload.trim()
          ? invocation.metadata.workload.trim()
          : undefined;
    const hostExecutionMode = inferExecutionMode({
      explicit: invocation.execution?.executionMode
        ?? (isExecutionMode(invocation.metadata?.executionMode) ? invocation.metadata.executionMode : undefined),
      workload: hostWorkload,
      source: hostRunSource,
    });
    const hostWorkloadCredentialWarning =
      hostExecutionMode === "workload"
        ? `Systematic workload${hostWorkload ? ` '${hostWorkload}'` : ""} is running on host_ambient personal credentials without an isolated API/WAG sandbox profile.`
        : undefined;
    if (hostWorkloadCredentialWarning) {
      this.options.warn?.(`[workload] ${hostWorkloadCredentialWarning}`);
    }

    let codexDispatch: { sessionId: string; refinesSessionId?: string; nativeTurnId?: string } | undefined;
    const dispatchAck = {
      strategy: dispatchAckStrategyForEndpoint({
        invocation,
        endpoint: runningEndpoint,
        previousEndpoint,
        now: this.now(),
      }),
      endpointId: runningEndpoint.id,
      transport: runningEndpoint.transport,
      harness: runningEndpoint.harness,
      sessionId: localEndpointTraceSessionId(runningEndpoint),
      nodeId: runningEndpoint.nodeId,
      executionMode: hostExecutionMode,
      ...(hostWorkload ? { workload: hostWorkload } : {}),
      placement: runningEndpoint.metadata?.placement === "attached"
        ? "attached"
        : runningEndpoint.metadata?.placement === "foreground"
        ? "foreground"
        : runningEndpoint.metadata?.placement === "background"
          ? "background"
          : runningEndpoint.transport === "codex_app_server" ? "foreground" : "background",
      executionResolution: executionResolutionWithObservedEndpoint(
        invocation.executionResolution,
        runningEndpoint,
        this.now(),
      ),
      acknowledgedAt: this.now(),
    };
    const aliasSummary = sessionAliasAckSummary({
      snapshot: this.options.runtime.snapshot(),
      actorId: invocation.targetAgentId,
      endpoint: runningEndpoint,
      strategy: dispatchAck.strategy,
    });
    const runningFlight = await this.options.transitionInvocation(invocation.id, {
      state: "running",
      summary: aliasSummary || `${target.displayName} acknowledged via ${dispatchAck.strategy}.`,
      error: undefined,
      completedAt: undefined,
      metadata: {
        ...clearedTransientStatusMetadata(),
        executionMode: hostExecutionMode,
        ...(hostWorkload ? { workload: hostWorkload } : {}),
        ...(hostWorkloadCredentialWarning ? { workloadCredentialWarning: hostWorkloadCredentialWarning } : {}),
        ...(runningEndpoint.transport === "codex_app_server" ? {
          dispatchOutcome: { status: "not_submitted", reason: "before_codex_send", checkedAt: this.now() },
        } : {}),
        dispatchAck,
      },
    });
    if (isTerminalFlightState(runningFlight.state) || this.currentFlightIsTerminal(invocation.id)) {
      await restoreUnsubmittedEndpoint();
      return;
    }

    // Carries harness identity observed mid-turn, so every later persist of
    // this endpoint (completion, empty reply, failure) keeps it.
    let liveEndpoint = runningEndpoint;
    try {
      let invocationWithAttachments = await invocationWithOriginatingMessageAttachments(invocation, this.options.runtime);
      const followups: string[] = [];
      const evidence: unknown[] = [...((invocationWithAttachments.context?.[SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY] as unknown[] | undefined) ?? [])];
      for (const message of await this.options.pendingTaskFollowups?.(invocation.id) ?? []) {
        const followup = message.metadata?.taskFollowup as { invocationId?: string; cancel?: boolean } | undefined;
        if (followup?.invocationId === invocation.id && !followup.cancel) {
          followups.push(message.body);
          evidence.push(...(message.attachments ?? []).map(attachment => ({ ...attachment, conversationId: message.conversationId, messageId: message.id })));
        }
      }
      if (followups.length) invocationWithAttachments = { ...invocationWithAttachments,
        task: `${invocationWithAttachments.task}\n\nTask follow-ups:\n${followups.join("\n\n")}`,
        context: { ...invocationWithAttachments.context, [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: evidence } };
      // This is the last await before external submission. Cancellation can
      // arrive during attachment reads or any of the preceding durable writes.
      if (this.currentFlightIsTerminal(invocation.id)) {
        await restoreUnsubmittedEndpoint();
        return;
      }
      const turnController = new AbortController();
      const activeTurnHandle = this.options.activeTurnTracker?.register({
        flightId: runningFlight.id,
        invocationId: invocation.id,
        endpointId: runningEndpoint.id,
        sessionId: runningEndpoint.sessionId,
        agentId: runningEndpoint.agentId,
        controller: turnController,
      });
      let result: InvocationExecutorResult;
      try {
        result = await this.invokeEndpoint(
          runningEndpoint,
          invocationWithAttachments,
          {
            onCodexSubmission: async ({ threadId, method, turnId }) => {
              if (this.currentFlightIsTerminal(invocation.id)) {
                if (!turnId) throw new Error("Flight closed before Codex submission.");
                return;
              }
              if (
                turnId
                && threadId
                && (
                  liveEndpoint.metadata?.pendingExternalSession === true
                  || localEndpointProviderSessionId(liveEndpoint) !== threadId
                )
              ) {
                liveEndpoint = promoteLocalEndpointProviderSession(liveEndpoint, {
                  externalSessionId: threadId,
                });
                await this.options.persistEndpoint(liveEndpoint);
              }
              codexDispatch = {
                sessionId: threadId,
                ...(dispatchAck.sessionId && dispatchAck.sessionId !== threadId
                  && !localEndpointProviderSessionId(runningEndpoint)
                  ? { refinesSessionId: dispatchAck.sessionId } : {}),
                ...(turnId ? { nativeTurnId: turnId } : {}),
              };
              const flight = await this.options.transitionInvocation(invocation.id, {
                metadata: {
                  dispatchAck: {
                    ...dispatchAck,
                    ...codexDispatch,
                    ...(turnId ? {
                      executionResolution: executionResolutionWithObservedEndpoint(
                        invocation.executionResolution,
                        liveEndpoint,
                        this.now(),
                      ),
                    } : {}),
                  },
                  dispatchOutcome: {
                    status: turnId ? "submitted" : "submission_unknown",
                    reason: turnId ? "codex_rpc_acknowledged" : "codex_send_boundary",
                    method,
                    checkedAt: this.now(),
                  },
                },
              });
              if (!turnId && (isTerminalFlightState(flight.state) || this.currentFlightIsTerminal(invocation.id))) {
                throw new Error("Flight closed before Codex submission.");
              }
            },
            onSessionObserved: async (metadata) => {
              liveEndpoint = promoteLocalEndpointProviderSession(liveEndpoint, { metadata });
              await this.options.persistEndpoint(liveEndpoint);
              // The session's own report of model and effort belongs on the
              // flight as soon as it exists, not only when the turn returns.
              await this.recordObservedExecution(invocation.id, {
                ...dispatchAck,
                executionResolution: executionResolutionWithObservedEndpoint(
                  invocation.executionResolution,
                  liveEndpoint,
                  this.now(),
                ),
              });
            },
            // A delivery that waits (for a busy session, then for its answer)
            // says so on the task, so a follower sees why it has not finished.
            onProgress: async (summary) => {
              if (this.currentFlightIsTerminal(invocation.id)) return;
              await this.options.transitionInvocation(invocation.id, { state: "running", summary });
            },
            shouldContinue: () => !this.currentFlightIsTerminal(invocation.id) && !turnController.signal.aborted,
            // A delivery into an open session keeps its place on the flight, so
            // a runtime that restarts can pick it up (see in-place/checkpoint.ts).
            inPlaceCheckpoint: () => readInPlaceCheckpoint(this.options.runtime.flightForInvocation(invocation.id)?.metadata),
            saveInPlaceCheckpoint: async (checkpoint) => {
              if (this.currentFlightIsTerminal(invocation.id)) return;
              await this.options.transitionInvocation(invocation.id, {
                state: "running",
                metadata: { [IN_PLACE_CHECKPOINT_KEY]: checkpoint ?? undefined },
              });
            },
          },
        );
      } finally {
        activeTurnHandle?.dispose();
      }
      const completedEndpoint = this.completedEndpoint(liveEndpoint, result);
      const completedSessionId = localEndpointTraceSessionId(completedEndpoint);
      // Persist attribution with fresh telemetry, not with every endpoint
      // heartbeat. A reply may already have closed this flight.
      const meta = "metadata" in result ? result.metadata : undefined;
      const provider = meta?.providerMeta as Record<string, unknown> | undefined;
      const acp = provider?.acp as Record<string, unknown> | undefined;
      if (meta?.usage || meta?.observeUsage || provider?.usage || provider?.observeUsage || acp?.usage) {
        completedEndpoint.metadata = {
          ...completedEndpoint.metadata,
          usageTurnId: meta?.usageTurnId ?? (meta?.usage ? codexDispatch?.nativeTurnId : undefined),
          budgetContext: {
            flightId: runningFlight.id, invocationId: invocation.id, workId: invocationWorkId(invocation),
            conversationId: invocation.conversationId, messageId: invocation.messageId, sessionId: completedSessionId,
            occurredAt: this.now(),
          },
        };
      }
      const refinesSessionId = (
        dispatchAck.sessionId
        && completedSessionId
        && dispatchAck.sessionId !== completedSessionId
        && !localEndpointProviderSessionId(runningEndpoint)
        && localEndpointProviderSessionId(completedEndpoint) === completedSessionId
      ) ? dispatchAck.sessionId : null;
      // The endpoint retains its launch transport for a future resume. Report
      // this turn's actual delivery, never a previous turn's cached metadata.
      const inPlace = meta?.lastInPlaceDelivery as { via: string; surface: "protocol" | "terminal" | "gui" } | undefined;
      const transport = inPlace?.via ?? completedEndpoint.transport ?? "unknown";
      const surface = inPlace?.surface ?? (["tmux", "ghostty", "rex"].includes(transport) ? "terminal" : "protocol");
      const receipt = { ...surfaceReceipt(surface), method: transport };
      const completedDispatchAck = {
        ...dispatchAck,
        ...codexDispatch,
        ...receipt,
        transport,
        sessionId: completedSessionId,
        ...(refinesSessionId ? { refinesSessionId } : {}),
        executionResolution: executionResolutionWithObservedEndpoint(
          invocation.executionResolution,
          completedEndpoint,
          this.now(),
        ),
      };

      if (this.currentFlightIsTerminal(invocation.id)) {
        // A broker reply can close the flight before the turn returns. What
        // the session reported about itself is still a fact about this flight.
        await this.recordObservedExecution(invocation.id, completedDispatchAck);
        await this.options.persistEndpoint({ ...completedEndpoint, state: "idle" });
        return;
      }

      if (invocation.action === "wake") {
        await this.options.persistEndpointWithoutRecovery(completedEndpoint);
        if (!this.currentFlightIsTerminal(invocation.id)) {
          await this.options.transitionInvocation(invocation.id, {
            state: "completed",
            summary: `${target.displayName} received the message.`,
            output: result.output,
            completedAt: this.now(),
            metadata: { dispatchAck: completedDispatchAck },
          });
        }

        await this.options.persistEndpoint({
          ...completedEndpoint,
          state: "idle",
        });
        return;
      }

      const postedReply = await this.options.existingBrokerReplyForInvocation(
        invocation,
        target.id,
        runningFlight.startedAt ?? this.now(),
      );
      if (this.currentFlightIsTerminal(invocation.id)) {
        await this.options.persistEndpoint({ ...completedEndpoint, state: "idle" });
        return;
      }
      const output = redactSecrets(postedReply?.body || result.output);
      if (!output.trim()) {
        const failedFlight = await this.options.transitionInvocation(invocation.id, {
          state: "failed",
          summary: `${target.displayName} returned an empty reply.`,
          error: `Local target ${target.id} completed without broker-visible output.`,
          completedAt: this.now(),
          metadata: {
            failureStage: "empty_reply",
            failureCause: "harness_error",
            dispatchAck: completedDispatchAck,
          },
        });

        await this.options.persistEndpoint({
          ...completedEndpoint,
          state: "idle",
          metadata: {
            ...(completedEndpoint.metadata ?? {}),
            lastFailedAt: this.now(),
            lastError: failedFlight.error,
          },
        });

        await this.options.postInvocationStatusMessage(invocation, failedFlight);
        return;
      }

      // Make provider identity visible with completion, without waking queued
      // work until the existing post-completion idle transition below.
      await this.options.persistEndpointWithoutRecovery(completedEndpoint);
      if (this.currentFlightIsTerminal(invocation.id)) {
        await this.options.persistEndpoint({ ...completedEndpoint, state: "idle" });
        return;
      }
      const completedAt = this.now();
      const conversation = invocation.conversationId && !postedReply
        ? this.options.runtime.conversation(invocation.conversationId) : undefined;
      const resultReply = conversation && invocation.conversationId
        ? createInvocationResultReplyIntent(invocation.id, {
          id: invocationResultMessageId(invocation.id),
          conversationId: invocation.conversationId,
          actorId: target.id,
          originNodeId: this.options.nodeId,
          class: "agent",
          body: output,
          replyToMessageId: invocation.messageId,
          ...(shouldNotifyInvocationRequester(invocation)
            ? { audience: { notify: [invocation.requesterId] } }
            : { audience: { delivery: "none" } }),
          visibility: this.options.messageVisibilityForConversation(conversation),
          policy: "durable",
          createdAt: completedAt,
          metadata: {
            invocationId: invocation.id,
            flightId: runningFlight.id,
            source: "broker",
            ...this.options.scoutbotReplyProvenanceMetadata(invocation),
            returnAddress: buildScoutReturnAddress({
              actorId: target.id,
              handle: target.handle?.trim() || target.definitionId || target.id,
              displayName: target.displayName,
              selector: target.selector,
              defaultSelector: target.defaultSelector,
              conversationId: invocation.conversationId,
              replyToMessageId: invocation.messageId,
              nodeId: completedEndpoint.nodeId,
              projectRoot: completedEndpoint.projectRoot ?? completedEndpoint.cwd,
              sessionId: completedEndpoint.sessionId,
            }),
            requestedReturnAddress: invocation.metadata?.["returnAddress"],
            responderHarness: completedEndpoint.harness,
            responderTransport: transport,
            ...receipt,
            responderSessionId: completedEndpoint.sessionId ?? "",
            responderCwd: completedEndpoint.cwd ?? "",
            responderProjectRoot: completedEndpoint.projectRoot ?? "",
            responderAgentName: String(completedEndpoint.metadata?.agentName ?? target.handle ?? target.id),
            responderStartedAt: String(completedEndpoint.metadata?.startedAt ?? ""),
            responderNodeId: completedEndpoint.nodeId,
          },
        }) : undefined;
      const completedFlight = await this.options.transitionInvocation(invocation.id, {
        state: "completed",
        summary: `${target.displayName} replied.`,
        output,
        completedAt,
        metadata: { dispatchAck: completedDispatchAck, ...(resultReply ? { resultReply } : {}) },
      });

      await this.options.persistEndpoint({ ...completedEndpoint, state: "idle" });
      if (completedFlight.state !== "completed" || !resultReply) return;
      // Output and the exact reply are durable before posting. Release this
      // execution lane without waiting for a slow conversation authority.
      // Delivery errors remain pending and never become executor attempts.
      try {
        void this.options.deliverInvocationResult(invocation.id).catch((error) => {
          this.options.error?.(`[openscout-runtime] result reply ${invocation.id} remains pending:`, error);
        });
      } catch (error) {
        this.options.error?.(`[openscout-runtime] result reply ${invocation.id} remains pending:`, error);
      }
    } catch (error) {
      await this.handleExecutionError({
        error,
        invocation,
        target,
        runningEndpoint: liveEndpoint,
        runningFlight,
        priorEndpointState: endpoint.state,
      });
    }
  }

  private async invokeEndpoint(
    endpoint: AgentEndpoint,
    invocation: InvocationRequest,
    hooks: LocalAgentInvocationHooks,
  ): Promise<InvocationExecutorResult> {
    if (endpoint.transport === "pairing_bridge") {
      return this.options.invokePairingSessionEndpoint(endpoint, invocation);
    }
    if (isA2AHttpEndpoint(endpoint)) {
      return (this.options.invokeA2AHttpEndpoint ?? invokeA2AHttpEndpoint)(endpoint, invocation);
    }
    if (isCloudAgentEndpoint(endpoint)) {
      return (this.options.invokeCloudAgentEndpoint ?? invokeCloudAgentEndpoint)(endpoint, invocation, hooks, {
        steerApprovals: this.options.cloudSteerApprovals,
      });
    }
    return this.options.invokeLocalAgentEndpoint(endpoint, invocation, hooks);
  }

  private completedEndpoint(
    runningEndpoint: AgentEndpoint,
    result: InvocationExecutorResult,
  ): AgentEndpoint {
    // Promotion merges metadata. Strip stale turn counters before merging,
    // including when a warm endpoint switches to a nested receipt.
    const metadata = { ...runningEndpoint.metadata };
    delete metadata.budgetContext;
    delete metadata.usage;
    delete metadata.usageTurnId;
    if (metadata.providerMeta && typeof metadata.providerMeta === "object") {
      const provider = { ...metadata.providerMeta as Record<string, unknown> };
      delete provider.usage;
      delete provider.usageTurnId;
      if (provider.acp && typeof provider.acp === "object") {
        const acp = { ...provider.acp as Record<string, unknown> };
        delete acp.usage;
        delete acp.usageTurnId;
        provider.acp = acp;
      }
      metadata.providerMeta = provider;
    }
    const prepared = promoteLocalEndpointProviderSession({ ...runningEndpoint, metadata }, {
      externalSessionId: "externalSessionId" in result ? result.externalSessionId : undefined,
      metadata: "metadata" in result && result.metadata && typeof result.metadata === "object" && !Array.isArray(result.metadata)
        ? result.metadata as Record<string, unknown>
        : {},
    });

    return {
      ...prepared,
      metadata: {
        ...(prepared.metadata ?? {}),
        lastCompletedAt: this.now(),
      },
    };
  }

  private async handleExecutionError(input: {
    error: unknown;
    invocation: InvocationRequest;
    target: LocalInvocationTargetIdentity;
    runningEndpoint: AgentEndpoint;
    runningFlight: FlightRecord;
    priorEndpointState: AgentEndpoint["state"];
  }): Promise<void> {
    const {
      error,
      invocation,
      target,
      runningEndpoint,
      runningFlight,
      priorEndpointState,
    } = input;
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof HostLaunchDeferred) {
      // The transport refused a replacement before starting it or submitting
      // a prompt. Only that pre-effect refusal permits replay.
      const stillCurrent = () => {
        const flight = this.options.runtime.flightForInvocation(invocation.id);
        return flight?.id === runningFlight.id && flight.state === "running";
      };
      if (!stillCurrent()) return;
      const checkedAt = this.now();
      this.options.deferInvocationRetry?.(invocation.id, error.retryAt);
      await this.options.transitionInvocation(invocation.id, {
        state: "queued", summary: error.message, metadata: {
          dispatchOutcome: { status: "not_submitted", reason: "local_worker_replacement", checkedAt },
        },
      }, stillCurrent);
      await this.options.persistEndpointWithoutRecovery({ ...runningEndpoint, state: priorEndpointState });
      return;
    }
    if (isCodexAppServerControlError(error) && error.submissionUnknown) {
      // The prompt may already have been accepted. Keep that uncertainty
      // durable and never turn a missing control reply into a replay decision.
      if (!this.currentFlightIsTerminal(invocation.id)) {
        const ack = this.options.runtime.flightForInvocation(invocation.id)?.metadata?.dispatchAck as { sessionId?: string } | undefined;
        const inspect = ack?.sessionId ? ` Inspect the original dispatch for session ${ack.sessionId}.` : "";
        await this.options.transitionInvocation(invocation.id, {
          state: "waiting",
          summary: `${target.displayName}'s submission is awaiting provider confirmation.${inspect}`,
          error: message,
          completedAt: undefined,
          metadata: {
            dispatchOutcome: { status: "submission_unknown", reason: error.code, method: error.method, checkedAt: this.now() },
          },
        });
      }
      return;
    }
    if (isRequesterWaitTimeoutError(error)) {
      const currentFlight = this.options.runtime.flightForInvocation(invocation.id);
      if (currentFlight && isTerminalFlightState(currentFlight.state)) {
        return;
      }
      const postedReply = await this.options.existingBrokerReplyForInvocation(
        invocation,
        target.id,
        runningFlight.startedAt ?? this.now(),
      );
      if (this.currentFlightIsTerminal(invocation.id)) return;
      if (postedReply && await this.options.completeInvocationForBrokerReply(invocation, postedReply)) {
        return;
      }

      await this.options.transitionInvocation(invocation.id, {
        state: "running",
        summary: `${target.displayName} is still working.`,
        error: undefined,
        completedAt: undefined,
        metadata: {
          requesterTimedOut: true,
          timeoutMs: error.timeoutMs,
          timeoutScope: "requester_wait",
        },
      });
      this.options.warn?.(
        `[openscout-runtime] ${target.displayName} is still working; requester wait timed out after ${error.timeoutMs}ms.`,
      );
      return;
    }

    if (isDispatchStalledError(error)) {
      // The paste reached the terminal. An uncleared composer is ambiguous:
      // keep the original task replyable, without enqueueing another send.
      const stillCurrent = () => {
        const current = this.options.runtime.flightForInvocation(invocation.id);
        return current?.id === runningFlight.id && !isTerminalFlightState(current.state);
      };
      const checkedAt = this.now();
      if (stillCurrent()) await this.options.transitionInvocation(invocation.id, {
        state: "waiting",
        summary: `Waiting for ${target.displayName} to confirm submission. Check the original session before retrying.`,
        error: undefined,
        completedAt: undefined,
        metadata: {
          dispatchOutcome: { status: "submission_unknown", reason: "dispatch_stalled", method: "tmux", checkedAt },
          dispatchStalledSession: error.sessionName,
          dispatchStalledRetries: error.retries,
        },
      }, stillCurrent);
      await this.options.persistEndpointWithoutRecovery({ ...runningEndpoint, state: priorEndpointState });
      // A reply can race the pane check. Later arrivals take the normal
      // authorized completion path, including after a broker restart.
      if (stillCurrent()) {
        const posted = await this.options.existingBrokerReplyForInvocation(
          invocation, target.id, runningFlight.startedAt ?? checkedAt,
        );
        if (posted && stillCurrent()) {
          await this.options.completeInvocationForBrokerReply(invocation, posted);
        }
      }
      return;
    }

    if (isDeliveryBlockedError(error)) {
      // The process is alive; it just cannot take this ask. Fail the flight with
      // the reason and keep the endpoint routable, as for a stalled dispatch.
      const blockedFlight = this.currentFlightIsTerminal(invocation.id)
        ? null
        : await this.options.transitionInvocation(invocation.id, {
          state: "failed",
          summary: `${target.displayName}: ${error.summary}`,
          error: message,
          completedAt: this.now(),
          metadata: { failureStage: error.stage, failureCause: "harness_error" },
        });

      await this.options.persistEndpoint({
        ...runningEndpoint,
        state: priorEndpointState,
        metadata: {
          ...(runningEndpoint.metadata ?? {}),
          lastError: message,
          lastFailedAt: this.now(),
          lastFailureStage: error.stage,
        },
      });

      if (blockedFlight) {
        await this.options.postInvocationStatusMessage(invocation, blockedFlight);
      }
      return;
    }

    if (isCodexAppServerExitError(error) && error.noteworthy) {
      const interruptedAt = this.now();
      const failureStage = error.exitKind === "proactive_shutdown"
        ? "codex_app_server_proactive_shutdown"
        : "codex_app_server_sigterm";
      const summary = error.exitKind === "proactive_shutdown"
        ? `${target.displayName} was stopped by OpenScout before it could reply.`
        : `${target.displayName} was interrupted by a local Codex app-server SIGTERM.`;
      const interruptedFlight = this.currentFlightIsTerminal(invocation.id)
        ? null
        : await this.options.transitionInvocation(invocation.id, {
          state: "failed",
          summary,
          error: undefined,
          completedAt: interruptedAt,
          metadata: {
            failureStage,
            failureCause: "endpoint_lost",
            failureSeverity: "noteworthy",
            noteworthy: true,
            exitKind: error.exitKind,
            exitSignal: error.signal,
            exitCode: error.exitCode,
            ...(error.reason ? { shutdownReason: error.reason } : {}),
          },
        });

      await this.options.persistEndpoint({
        ...runningEndpoint,
        state: "offline",
        metadata: {
          ...(runningEndpoint.metadata ?? {}),
          lastNotice: message,
          lastInterruptedAt: interruptedAt,
          lastInterruptionStage: failureStage,
        },
      });

      if (interruptedFlight) {
        await this.options.postInvocationStatusMessage(invocation, interruptedFlight);
      }
      return;
    }

    if (isCodexThreadHeldExternallyError(error)) {
      const checkedAt = this.now();
      if (!this.currentFlightIsTerminal(invocation.id)) {
        await this.options.transitionInvocation(invocation.id, {
          state: "queued",
          summary: `${target.displayName}'s Codex thread is open in another app. Message stored; will deliver when the thread is released.`,
          error: undefined,
          completedAt: undefined,
          metadata: {
            dispatchOutcome: {
              status: "queued_until_online",
              reason: "thread_held_externally",
              checkedAt,
            },
            heldThreadId: error.threadId,
          },
        });
      }
      // Defer BEFORE persisting: restoring an online endpoint state fires the
      // queued-flight recovery hook, and without the deferral that hook would
      // redispatch this invocation immediately in a hot loop.
      this.options.deferInvocationRetry?.(invocation.id, checkedAt + HELD_THREAD_RETRY_DELAY_MS);
      // The session is not offline — it is open in another application. Keep
      // the endpoint at its pre-invocation state so future sends queue against
      // it instead of being refused, and record the true condition.
      await this.options.persistEndpoint({
        ...runningEndpoint,
        state: priorEndpointState,
        metadata: {
          ...(runningEndpoint.metadata ?? {}),
          lastNotice: message,
          threadHeldExternallyAt: checkedAt,
        },
      });
      return;
    }

    // An A2A peer that answers with a JSON-RPC error is reachable: only the
    // turn failed. Transport failures (refused, timed out) are plain errors.
    const peerAnswered = error instanceof A2APeerError;
    const failedFlight = this.currentFlightIsTerminal(invocation.id)
      ? null
      : await this.options.transitionInvocation(invocation.id, {
        state: "failed",
        summary: peerAnswered
          ? `${target.displayName} answered with an error.`
          : `${target.displayName} failed to respond.`,
        metadata: { failureCause: failureCauseForError(error, isCodexAppServerExitError(error) ? "harness_start" : "harness_error") },
        error: message,
        completedAt: this.now(),
      });

    // Codex rejects individual turns (capacity, content, etc.) without closing
    // its app-server connection. Probe that connection, not the error wording:
    // a failed turn must not poison routing to the next turn on a live process.
    // The same holds for an A2A peer that answered.
    const codexStillAlive = runningEndpoint.transport === "codex_app_server"
      && (this.options.isLocalAgentEndpointAlive ?? isLocalAgentEndpointAlive)(runningEndpoint);
    await this.options.persistEndpoint({
      ...runningEndpoint,
      state: codexStillAlive || peerAnswered ? "idle" : "offline",
      metadata: {
        ...(runningEndpoint.metadata ?? {}),
        lastError: message,
        lastFailedAt: this.now(),
      },
    });

    if (failedFlight) {
      await this.options.postInvocationStatusMessage(invocation, failedFlight);
    }
  }

  /**
   * Write a dispatch acknowledgement whose execution resolution now carries
   * the session's observed runtime. Metadata only: it never changes flight
   * state, so it also enriches a flight a broker reply already completed.
   * Observation is evidence; failing to record it never fails the turn.
   */
  private async recordObservedExecution(
    invocationId: string,
    dispatchAck: { executionResolution: ScoutExecutionResolution | null } & Record<string, unknown>,
  ): Promise<void> {
    const current = this.options.runtime.flightForInvocation(invocationId);
    const recorded = (current?.metadata?.dispatchAck as { executionResolution?: unknown } | undefined)?.executionResolution;
    const completedDelivery = current?.state === "completed" && dispatchAck.surface;
    if (!current || (!completedDelivery && (!dispatchAck.executionResolution
      || JSON.stringify(recorded ?? null) === JSON.stringify(dispatchAck.executionResolution)))) return;
    try {
      await this.options.transitionInvocation(invocationId, { metadata: { dispatchAck } });
    } catch (error) {
      this.options.warn?.(`[openscout-runtime] could not record the observed runtime for ${invocationId}: ${
        error instanceof Error ? error.message : String(error)}`);
    }
  }

  private currentFlightIsTerminal(invocationId: string): boolean {
    const current = this.options.runtime.flightForInvocation(invocationId);
    return Boolean(current && isTerminalFlightState(current.state));
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

function localInvocationTargetIdentity(
  targetId: string,
  agent: AgentDefinition | undefined,
  actor: ActorIdentity | undefined,
): LocalInvocationTargetIdentity {
  const target: LocalInvocationTargetIdentity = {
    id: targetId,
    displayName: agent?.displayName || actor?.displayName || targetId,
  };
  const handle = agent?.handle ?? actor?.handle;
  if (handle) target.handle = handle;
  if (agent?.definitionId) target.definitionId = agent.definitionId;
  if (agent?.selector) target.selector = agent.selector;
  if (agent?.defaultSelector) target.defaultSelector = agent.defaultSelector;
  return target;
}

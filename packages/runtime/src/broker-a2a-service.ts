import { sessionSenderCard } from "./broker-session-sender-profile.js";
import {
  A2A_JSON_RPC_METHODS,
  A2A_LEGACY_JSON_RPC_METHODS,
  a2aAgentCardFromScoutCard,
  a2aTaskFromFlight,
  a2aTextFromMessage,
  a2aTaskStateFromFlightState,
  buildUntrustedA2ATaskPrompt,
  evaluateScopedA2AAccess,
  isA2ATerminalTaskState,
  isEdgeRoutableScope,
  isValidWorkloadId,
  resolveA2AWireFormat,
  validateAgentExposurePolicy,
  type A2AAgentCard,
  type A2AStrictAgentCard,
  type A2AWireFormat,
  type A2AJsonRpcRequest,
  type A2AJsonRpcResponse,
  type A2AListTasksParams,
  type A2AListTasksResult,
  type A2ASendMessageParams,
  type A2ATask,
  type A2ATaskIdParams,
  type A2ATaskState,
  type AccessAction,
  type AccessTurn,
  type AgentDefinition,
  type AgentExecutionPosture,
  type AgentExposurePolicy,
  type AgentExposureScope,
  type FlightRecord,
  type HostResource,
  type InvocationExecutionPreference,
  type InvocationRequest,
  type Principal,
  type ScoutAgentCard,
} from "@openscout/protocol";

import { stripClientApprovalMetadata } from "./cloud-steer-approvals.js";
import type { LocalAgentBinding } from "./local-agents.js";
import type { A2APostureExecutionDecision } from "./broker-a2a-posture.js";
import { isSafelyDeferredDispatchFlight, supersedingFlight } from "./broker-dispatch-recovery-service.js";
import { buildScoutAgentCard } from "./scout-agent-cards.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";

type BrokerA2ARuntime = {
  snapshot(): RuntimeSnapshot;
  peek?(): Readonly<RuntimeSnapshot>;
  agent(agentId: string): AgentDefinition | undefined;
};

type ActiveInvocationTasks = {
  has(invocationId: string): boolean;
};

export type BrokerA2ARemoteCallContext = {
  kind: "remote";
  /** Verified remote scope through which the request arrived. */
  inboundScope: Exclude<AgentExposureScope, "machine">;
  /** Verified immutable caller principal ID (required for remote calls). */
  callerPrincipalId: string;
  /** Immutable target workload ID (`wl_...`) verified at the edge (required). */
  verifiedWorkloadId: string;
  /** Team slug verified at the edge (required when `inboundScope === "team"`). */
  verifiedTeamId?: string;
  /** Verified Scout `Principal` evaluated locally via `can()`. */
  principal: Principal;
  /** Optional host resource grants resolved for this target. */
  hostResource?: HostResource;
  /** Optional verified turn credential. */
  turn?: AccessTurn | null;
  /** Optional edge task ID when dispatched by the authenticated edge delivery worker. */
  edgeTaskId?: string;
  /** True only when the local operator explicitly approved an `approve-on-effect` task. */
  operatorApproved?: boolean;
  /** Durable local operator approval record ID (`a2a_apr_...`). */
  approvalId?: string;
};

export type BrokerA2AWireOptions = {
  /** Explicit wire format (`"strict"` for strict A2A 1.0, `"legacy"` for 0.3, `"compat"` default). */
  wireFormat?: A2AWireFormat;
  /** Optional A2A-Version header value (e.g. `"1.0"`). */
  protocolVersion?: string;
};

export type BrokerA2ACallContext =
  | ({ kind: "local" } & BrokerA2AWireOptions)
  | (BrokerA2ARemoteCallContext & BrokerA2AWireOptions);

function resolveCallWireFormat(context: BrokerA2ACallContext | undefined): A2AWireFormat {
  if (!context || (!context.wireFormat && !context.protocolVersion)) return "compat";
  return resolveA2AWireFormat({
    wireFormat: context.wireFormat,
    protocolVersion: context.protocolVersion,
  });
}

const SCOPE_RANK: Record<AgentExposureScope, number> = {
  machine: 0,
  owner: 1,
  team: 2,
  global: 3,
};

function isRemoteCallContext(
  context: BrokerA2ACallContext | undefined,
): context is BrokerA2ARemoteCallContext {
  return Boolean(context && context.kind === "remote");
}

function authorizeRemotePolicy(
  policy: AgentExposurePolicy | null | undefined,
  context: BrokerA2ARemoteCallContext,
  action: AccessAction,
): policy is AgentExposurePolicy {
  if (!policy || !isEdgeRoutableScope(policy.scope)) return false;
  if (!validateAgentExposurePolicy(policy).valid) return false;
  if (!context.callerPrincipalId?.trim()) return false;
  if (!isValidWorkloadId(context.verifiedWorkloadId)) return false;
  if (!context.principal) return false;
  // Bind principal identity and hostResource id strictly to the verified caller and workload (H2/H3).
  if (context.principal.id !== context.callerPrincipalId.trim()) return false;
  if (context.hostResource && (context.hostResource.kind !== "host" || context.hostResource.id !== context.verifiedWorkloadId)) {
    return false;
  }
  if (policy.workloadId !== context.verifiedWorkloadId) return false;
  if (SCOPE_RANK[context.inboundScope] > SCOPE_RANK[policy.scope]) return false;
  if (context.inboundScope === "team") {
    const verifiedTeam = context.verifiedTeamId?.trim();
    if (!verifiedTeam) return false;
    if (policy.scope === "team" && policy.teamId !== verifiedTeam) return false;
  }
  const decision = evaluateScopedA2AAccess({
    policy,
    principal: context.principal,
    action,
    hostResource: context.hostResource,
    turn: context.turn ?? null,
  });
  return decision.effect === "allow";
}

export type BrokerA2AServiceOptions = {
  nodeId: string;
  brokerUrl: string;
  runtime: BrokerA2ARuntime;
  knownInvocations: import("./broker-residency.js").InvocationLookup;
  activeInvocationTasks: ActiveInvocationTasks;
  createId: (prefix: string) => string;
  acceptInvocation: (invocation: InvocationRequest) => Promise<FlightRecord>;
  dispatchInvocation: (invocation: InvocationRequest) => Promise<void>;
  recordFlight: (flight: FlightRecord, eligible?: () => boolean) => Promise<void>;
  /** Optional resolver for an agent's exposure policy. Falls back to `agent.metadata.exposure`. */
  exposurePolicyForAgent?: (agentId: string) => AgentExposurePolicy | null | undefined;
  /**
   * Optional local posture-enforcement check for remote A2A calls.
   * When provided and returning `false`, remote `SendMessage` refuses dispatch
   * rather than executing an unenforced posture.
   */
  canEnforcePosture?: (posture: AgentExecutionPosture, agentId: string) => boolean;
  /**
   * Optional posture compiler that both verifies enforceability and returns the
   * concrete `InvocationExecutionPreference` constraints to attach to the invocation.
   */
  resolvePostureExecution?: (
    posture: AgentExecutionPosture,
    agentId: string,
    context: BrokerA2ARemoteCallContext,
  ) => A2APostureExecutionDecision;
  /** The invocation's current flight; another non-terminal flight is a superseded placeholder. */
  currentFlightForInvocation?: (invocationId: string) => FlightRecord | undefined;
  /** Every local executor, not only direct launches: external sessions, T3, reply recovery. */
  isInvocationActive?: (invocationId: string) => boolean;
  /** Cancel a superseded flight without moving the invocation's current flight. */
  cancelSupersededFlight?: (flight: FlightRecord, summary: string) => Promise<FlightRecord | null>;
  loadRegisteredLocalAgentBindings: (
    nodeId: string,
    options: { ensureOnline: false },
  ) => Promise<LocalAgentBinding[]>;
  sleep?: (ms: number) => Promise<void>;
  error?: (message: string, detail?: unknown) => void;
};

export function a2aJsonRpcResult<TResult>(
  id: A2AJsonRpcRequest["id"],
  result: TResult,
): A2AJsonRpcResponse<TResult> {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

export function a2aJsonRpcError(
  id: A2AJsonRpcRequest["id"],
  code: number,
  message: string,
  data?: unknown,
): A2AJsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data }),
    },
  };
}

export function a2aMethodIs(
  method: string,
  canonical: string,
  legacy?: string,
): boolean {
  return method === canonical || (legacy !== undefined && method === legacy);
}

function recordString(input: Record<string, unknown> | undefined, key: string): string | null {
  const value = input?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function recordNumber(input: Record<string, unknown> | undefined, key: string): number | null {
  const value = input?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function recordBoolean(input: Record<string, unknown> | undefined, key: string): boolean | null {
  const value = input?.[key];
  return typeof value === "boolean" ? value : null;
}

function asMetadataRecord(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : undefined;
}

export function a2aTaskContextId(flight: FlightRecord, invocation: InvocationRequest | undefined): string {
  return invocation?.conversationId
    ?? recordString(invocation?.metadata, "a2aContextId")
    ?? recordString(flight.metadata, "a2aContextId")
    ?? flight.id;
}

export function a2aTaskForFlight(
  flight: FlightRecord,
  invocation: InvocationRequest | undefined,
  options: { wireFormat?: A2AWireFormat; stripLocalHints?: boolean } = {},
): A2ATask {
  return a2aTaskFromFlight(flight, invocation, {
    contextId: a2aTaskContextId(flight, invocation),
    includeHistory: true,
    ...(options.wireFormat ? { wireFormat: options.wireFormat } : {}),
    ...(options.stripLocalHints !== undefined ? { stripLocalHints: options.stripLocalHints } : {}),
  });
}

export function a2aRpcUrl(origin: string, agentId?: string): string {
  if (agentId) {
    return `${origin}/v1/a2a/agents/${encodeURIComponent(agentId)}/rpc`;
  }
  return `${origin}/a2a`;
}

export function buildOpenScoutA2ABrokerCard(input: {
  cards: ScoutAgentCard[];
  origin: string;
  nodeId: string;
  brokerUrl: string;
  wireFormat?: A2AWireFormat;
}): A2AAgentCard | A2AStrictAgentCard {
  const wireFormat = resolveA2AWireFormat({ wireFormat: input.wireFormat });
  const skills = input.cards.slice(0, 100).map((card) => ({
    id: card.agentId.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") || card.agentId,
    name: card.displayName,
    description: card.description ?? `Route work to ${card.displayName} through OpenScout.`,
    tags: wireFormat === "strict" ? ["openscout"] : ["openscout", card.harness, card.transport],
    inputModes: card.defaultInputModes?.length ? card.defaultInputModes : ["text/plain"],
    outputModes: card.defaultOutputModes?.length ? card.defaultOutputModes : ["text/plain"],
  }));

  const resolvedSkills = skills.length > 0 ? skills : [{
    id: "openscout-route",
    name: "OpenScout route",
    description: "Route text tasks to a registered OpenScout agent.",
    tags: ["openscout"],
    inputModes: ["text/plain"],
    outputModes: ["text/plain"],
  }];

  if (wireFormat === "strict") {
    return {
      name: "OpenScout Broker",
      description: "Local OpenScout broker router for registered Scout agents.",
      version: "1.0.0",
      provider: {
        organization: "OpenScout",
        url: "https://openscout.app",
      },
      capabilities: {
        streaming: false,
        pushNotifications: false,
        extendedAgentCard: true,
      },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: resolvedSkills,
      supportedInterfaces: [
        {
          url: a2aRpcUrl(input.origin),
          protocolBinding: "JSONRPC",
          protocolVersion: "1.0",
          tenant: "openscout",
        },
      ],
    };
  }

  return {
    protocolVersion: "1.0",
    name: "OpenScout Broker",
    description: "Local OpenScout broker router for registered Scout agents.",
    url: a2aRpcUrl(input.origin),
    preferredTransport: "JSONRPC",
    provider: {
      organization: "OpenScout",
      url: "https://openscout.app",
    },
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: true,
      extendedAgentCard: true,
    },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: resolvedSkills,
    supportedInterfaces: [
      {
        url: a2aRpcUrl(input.origin),
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
        transport: "http",
        tenant: "openscout",
      },
    ],
    metadata: {
      scoutNodeId: input.nodeId,
      scoutBrokerUrl: input.brokerUrl,
      scoutAgentIds: input.cards.map((card) => card.agentId),
      complianceBoundary: "high-trust local pilot",
    },
  };
}

export function a2aTargetAgentId(params: A2ASendMessageParams, pathAgentId?: string): string | null {
  if (pathAgentId?.trim()) {
    return pathAgentId.trim();
  }
  const paramsRecord = params as unknown as Record<string, unknown>;
  const paramsMetadata = asMetadataRecord(params.metadata);
  const messageMetadata = asMetadataRecord(params.message?.metadata);
  return recordString(paramsRecord, "tenant")
    ?? recordString(paramsRecord, "targetAgentId")
    ?? recordString(paramsMetadata, "tenant")
    ?? recordString(paramsMetadata, "targetAgentId")
    ?? recordString(paramsMetadata, "scoutTargetAgentId")
    ?? recordString(messageMetadata, "tenant")
    ?? recordString(messageMetadata, "targetAgentId")
    ?? recordString(messageMetadata, "scoutTargetAgentId");
}

export function a2aBlockingTimeoutMs(params: A2ASendMessageParams): number {
  const configuration = asMetadataRecord(params.configuration);
  const paramsMetadata = asMetadataRecord(params.metadata);
  const timeout = recordNumber(configuration, "timeoutMs") ?? recordNumber(paramsMetadata, "timeoutMs");
  return timeout && timeout > 0 ? Math.min(timeout, 120_000) : 30_000;
}

function a2aTaskIdFromParams(params: unknown): string | null {
  const input = asMetadataRecord(params) as (A2ATaskIdParams & Record<string, unknown>) | undefined;
  return recordString(input, "id") ?? recordString(input, "taskId");
}

function normalizeA2AListLimit(input: A2AListTasksParams | undefined): number {
  const raw = input?.pageSize ?? input?.limit ?? 50;
  return Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 100) : 50;
}

function normalizeA2AListOffset(input: A2AListTasksParams | undefined): number {
  const token = input?.pageToken?.trim();
  if (!token) {
    return 0;
  }
  const parsed = Number.parseInt(token, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export class BrokerA2AService {
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: BrokerA2AServiceOptions) {
    this.sleep = options.sleep ?? ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
  }

  private view() { return this.options.runtime.peek?.() ?? this.options.runtime.snapshot(); }

  async scoutAgentCardsForActor(actorId: string): Promise<ScoutAgentCard[]> {
    const session = sessionSenderCard(this.view(), actorId);
    if (session) return [session];
    return (await this.listScoutAgentCards()).filter(card => card.agentId === actorId);
  }

  async listScoutAgentCards(): Promise<ScoutAgentCard[]> {
    const bindings = await this.options.loadRegisteredLocalAgentBindings(this.options.nodeId, { ensureOnline: false });
    const local = bindings.map((binding) => buildScoutAgentCard(binding, { brokerRegistered: true }));
    const snapshot = this.view();
    const external = Object.values(snapshot.agents)
      .filter((agent) => agent.metadata?.brokerRegistered === true)
      .map((agent) => {
        const endpoint = Object.values(snapshot.endpoints).find((candidate) => candidate.agentId === agent.id);
        return endpoint ? buildScoutAgentCard(
          {
            agent,
            endpoint,
            actor: snapshot.actors[agent.id] ?? { id: agent.id, kind: "agent", displayName: agent.displayName },
          },
          { brokerRegistered: true },
        ) : null;
      })
      .filter((card): card is ScoutAgentCard => Boolean(card));
    const deduped = new Map<string, ScoutAgentCard>();
    for (const card of [...local, ...external]) {
      deduped.set(card.agentId, card);
    }
    return [...deduped.values()];
  }

  private exposurePolicyForAgent(agentId: string): AgentExposurePolicy | null {
    const resolved = this.options.exposurePolicyForAgent?.(agentId);
    if (resolved) return resolved;
    const agent = this.options.runtime.agent(agentId);
    const fromMeta = agent?.metadata?.exposure;
    if (fromMeta && typeof fromMeta === "object" && !Array.isArray(fromMeta)) {
      return fromMeta as AgentExposurePolicy;
    }
    return null;
  }

  private assertTaskAccessible(
    found: { flight: FlightRecord; invocation: InvocationRequest | undefined },
    context?: BrokerA2ACallContext,
  ): boolean {
    if (!isRemoteCallContext(context)) return true;
    const caller = context.callerPrincipalId?.trim();
    if (!caller || !isValidWorkloadId(context.verifiedWorkloadId)) return false;

    // Strictly require A2A-origin records stamped with verified provenance (never local flights or mutable requesterId).
    const inboundScope = recordString(found.invocation?.metadata, "a2aInboundScope")
      ?? recordString(found.flight.metadata, "a2aInboundScope");
    if (!inboundScope || inboundScope === "machine") return false;

    const stampedCaller = recordString(found.invocation?.metadata, "a2aCallerPrincipalId")
      ?? recordString(found.flight.metadata, "a2aCallerPrincipalId");
    const stampedWorkload = recordString(found.invocation?.metadata, "a2aWorkloadId")
      ?? recordString(found.flight.metadata, "a2aWorkloadId");
    if (stampedCaller !== caller || stampedWorkload !== context.verifiedWorkloadId) {
      return false;
    }

    // Re-validate current target exposure policy and local `can(..., "read-own")` authorization.
    const policy = this.exposurePolicyForAgent(found.flight.targetAgentId);
    return authorizeRemotePolicy(policy, context, "read-own");
  }

  async agentCardForRequest(
    origin: string,
    agentId?: string,
    context?: BrokerA2ACallContext,
  ): Promise<A2AAgentCard | A2AStrictAgentCard | null> {
    const cards = await this.listScoutAgentCards();
    const remote = isRemoteCallContext(context);
    const wireFormat = resolveCallWireFormat(context);
    if (!agentId) {
      if (remote) {
        // Never leak the local broker roster across a non-machine boundary.
        return null;
      }
      return buildOpenScoutA2ABrokerCard({
        cards,
        origin,
        nodeId: this.options.nodeId,
        brokerUrl: this.options.brokerUrl,
        wireFormat,
      });
    }
    const card = cards.find((candidate) => candidate.agentId === agentId || candidate.handle === agentId);
    if (!card) {
      return null;
    }
    const policy = this.exposurePolicyForAgent(card.agentId) ?? card.exposure ?? null;
    if (remote && !authorizeRemotePolicy(policy, context, "discover")) {
      return null;
    }
    return a2aAgentCardFromScoutCard(card, {
      url: a2aRpcUrl(origin, card.agentId),
      wireFormat,
      ...(policy && remote ? { exposure: policy, stripLocalHints: true } : wireFormat === "strict" ? { stripLocalHints: true } : {}),
      capabilities: {
        streaming: false,
        pushNotifications: false,
        stateTransitionHistory: !remote && wireFormat !== "strict",
        extendedAgentCard: !remote,
      },
    });
  }

  async handleJsonRpc(
    body: A2AJsonRpcRequest | null | undefined,
    origin: string,
    pathAgentId?: string,
    context?: BrokerA2ACallContext,
  ): Promise<A2AJsonRpcResponse> {
    const id = body?.id ?? null;
    if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      return a2aJsonRpcError(id, -32600, "Invalid JSON-RPC 2.0 request.");
    }

    try {
      if (a2aMethodIs(body.method, A2A_JSON_RPC_METHODS.sendMessage, A2A_LEGACY_JSON_RPC_METHODS.sendMessage)) {
        return a2aJsonRpcResult(id, { task: await this.handleSendMessage(body.params, pathAgentId, context) });
      }
      if (a2aMethodIs(body.method, A2A_JSON_RPC_METHODS.getTask, A2A_LEGACY_JSON_RPC_METHODS.getTask)) {
        return a2aJsonRpcResult(id, await this.handleGetTask(body.params, context));
      }
      if (a2aMethodIs(body.method, A2A_JSON_RPC_METHODS.listTasks, A2A_LEGACY_JSON_RPC_METHODS.listTasks)) {
        return a2aJsonRpcResult(id, await this.handleListTasks(body.params, pathAgentId, context));
      }
      if (a2aMethodIs(body.method, A2A_JSON_RPC_METHODS.cancelTask, A2A_LEGACY_JSON_RPC_METHODS.cancelTask)) {
        return a2aJsonRpcResult(id, await this.handleCancelTask(body.params, context));
      }
      if (a2aMethodIs(body.method, A2A_JSON_RPC_METHODS.getExtendedAgentCard, A2A_LEGACY_JSON_RPC_METHODS.getExtendedAgentCard)) {
        const card = await this.agentCardForRequest(origin, pathAgentId, context);
        if (!card) {
          return a2aJsonRpcError(id, -32001, `A2A agent card not found: ${pathAgentId ?? "openscout"}`);
        }
        return a2aJsonRpcResult(id, card);
      }
      if (
        body.method === A2A_JSON_RPC_METHODS.sendStreamingMessage
        || body.method === A2A_LEGACY_JSON_RPC_METHODS.sendStreamingMessage
        || body.method === A2A_JSON_RPC_METHODS.subscribeToTask
        || body.method === A2A_LEGACY_JSON_RPC_METHODS.subscribeToTask
      ) {
        return a2aJsonRpcError(id, -32005, "A2A streaming is not enabled on this high-trust local broker endpoint yet.");
      }
      if (
        body.method === A2A_JSON_RPC_METHODS.createTaskPushNotificationConfig
        || body.method === A2A_JSON_RPC_METHODS.getTaskPushNotificationConfig
        || body.method === A2A_JSON_RPC_METHODS.listTaskPushNotificationConfigs
        || body.method === A2A_JSON_RPC_METHODS.deleteTaskPushNotificationConfig
      ) {
        return a2aJsonRpcError(id, -32005, "A2A push notification configuration is not enabled on this high-trust local broker endpoint yet.");
      }
      return a2aJsonRpcError(id, -32601, `A2A method not found: ${body.method}`);
    } catch (error) {
      const withCode = error as Error & { code?: number; data?: unknown };
      return a2aJsonRpcError(
        id,
        typeof withCode.code === "number" ? withCode.code : -32603,
        withCode.message || "A2A request failed.",
        withCode.data,
      );
    }
  }

  private taskOptionsForContext(context?: BrokerA2ACallContext): { wireFormat: A2AWireFormat; stripLocalHints: boolean } {
    const wireFormat = resolveCallWireFormat(context);
    return { wireFormat, stripLocalHints: isRemoteCallContext(context) || wireFormat === "strict" };
  }

  private async waitForTask(
    flight: FlightRecord,
    invocation: InvocationRequest,
    timeoutMs: number,
    context?: BrokerA2ACallContext,
  ): Promise<A2ATask> {
    const taskOptions = this.taskOptionsForContext(context);
    const deadline = Date.now() + timeoutMs;
    let current = flight;
    while (Date.now() < deadline) {
      current = this.view().flights[flight.id] ?? this.options.knownInvocations.flight?.(flight.id) ?? current;
      const state = a2aTaskStateFromFlightState(current.state);
      if (isA2ATerminalTaskState(state) || state === "TASK_STATE_INPUT_REQUIRED") {
        return a2aTaskForFlight(current, invocation, taskOptions);
      }
      await this.sleep(100);
    }
    return a2aTaskForFlight(this.view().flights[flight.id] ?? this.options.knownInvocations.flight?.(flight.id) ?? current, invocation, taskOptions);
  }

  private async handleSendMessage(
    params: unknown,
    pathAgentId?: string,
    context?: BrokerA2ACallContext,
  ): Promise<A2ATask> {
    const input = asMetadataRecord(params) as A2ASendMessageParams | undefined;
    if (!input?.message) {
      throw Object.assign(new Error("SendMessage requires params.message."), {
        code: -32602,
      });
    }

    const targetAgentId = a2aTargetAgentId(input, pathAgentId);
    if (!targetAgentId) {
      throw Object.assign(new Error("A2A SendMessage requires a target agent id via the per-agent endpoint, tenant, targetAgentId, or scoutTargetAgentId."), {
        code: -32602,
      });
    }
    const agent = this.options.runtime.agent(targetAgentId);
    if (!agent) {
      throw Object.assign(new Error(`A2A target agent not found: ${targetAgentId}`), {
        code: -32001,
        data: { targetAgentId },
      });
    }

    const remote = isRemoteCallContext(context);
    const inboundScope: AgentExposureScope = remote ? context.inboundScope : "machine";
    const exposurePolicy = this.exposurePolicyForAgent(agent.id);
    let enforcedExecution: InvocationExecutionPreference | undefined;
    if (remote) {
      if (!authorizeRemotePolicy(exposurePolicy, context, "request")) {
        // Zero-enumeration defense-in-depth: refuse unexposed/out-of-scope/unauthorized targets as not found.
        throw Object.assign(new Error(`A2A target agent not found: ${targetAgentId}`), {
          code: -32001,
          data: { targetAgentId },
        });
      }
      if (this.options.resolvePostureExecution) {
        const postureDecision = this.options.resolvePostureExecution(exposurePolicy.posture, agent.id, context);
        if (!postureDecision.enforceable) {
          throw Object.assign(
            new Error(postureDecision.reason || `A2A execution posture '${exposurePolicy.posture}' cannot be enforced by this broker.`),
            { code: -32005 },
          );
        }
        if (Object.keys(postureDecision.execution).length > 0) {
          enforcedExecution = postureDecision.execution;
        }
      } else if (
        exposurePolicy.posture !== "auto"
        && (!this.options.canEnforcePosture || !this.options.canEnforcePosture(exposurePolicy.posture, agent.id))
      ) {
        throw Object.assign(
          new Error(`A2A execution posture '${exposurePolicy.posture}' cannot be enforced by this broker.`),
          { code: -32005 },
        );
      }
    }

    const rawTask = a2aTextFromMessage(input.message);
    if (!rawTask) {
      throw Object.assign(new Error("A2A SendMessage requires at least one text part."), {
        code: -32602,
      });
    }

    const messageMetadata = asMetadataRecord(input.message.metadata);
    const contextId = input.message.contextId?.trim()
      ?? recordString(messageMetadata, "a2aContextId")
      ?? undefined;
    const verifiedCaller = remote ? context.callerPrincipalId.trim() : undefined;
    const requesterId = verifiedCaller
      ?? (!remote ? recordString(messageMetadata, "scoutRequesterId") : null)
      ?? "a2a-client";
    const untrustedExternal = inboundScope === "team" || inboundScope === "global";
    const task = remote && untrustedExternal && exposurePolicy && verifiedCaller
      ? buildUntrustedA2ATaskPrompt({
        text: rawTask,
        scope: context.inboundScope,
        workloadId: exposurePolicy.workloadId,
        callerPrincipalId: verifiedCaller,
        posture: exposurePolicy.posture,
        teamId: context.verifiedTeamId,
      })
      : rawTask;
    // Remote calls never spread untrusted inbound metadata directly into invocation metadata.
    const baseMetadata = remote ? {} : stripClientApprovalMetadata(asMetadataRecord(input.metadata) ?? {});
    const invocation: InvocationRequest = {
      origin: { source: "unknown" },
      id: this.options.createId("a2a-inv"),
      requesterId,
      requesterNodeId: this.options.nodeId,
      targetAgentId: agent.id,
      action: "consult",
      task,
      ...(enforcedExecution ? { execution: enforcedExecution } : {}),
      // C2: Remote external contextId/messageId must NEVER become local conversationId/messageId
      // (which local executors use to resolve attachments and route durable replies).
      ...(!remote && contextId ? { conversationId: contextId } : {}),
      ...(!remote && input.message.messageId ? { messageId: input.message.messageId } : {}),
      ensureAwake: true,
      stream: false,
      timeoutMs: a2aBlockingTimeoutMs(input),
      labels: ["a2a", ...(inboundScope !== "machine" ? [`a2a:${inboundScope}`] : [])],
      createdAt: Date.now(),
      metadata: {
        ...baseMetadata,
        a2aContextId: contextId,
        a2aMessageId: input.message.messageId,
        a2aRole: input.message.role,
        a2aProtocolVersion: "1.0",
        a2aInboundScope: inboundScope,
        ...(verifiedCaller ? { a2aCallerPrincipalId: verifiedCaller } : {}),
        ...(remote && context.edgeTaskId ? { a2aEdgeTaskId: context.edgeTaskId } : {}),
        ...(exposurePolicy ? {
          a2aWorkloadId: exposurePolicy.workloadId,
          a2aExecutionPosture: exposurePolicy.posture,
        } : {}),
        ...(remote && context.operatorApproved === true && context.approvalId?.trim() ? {
          a2aOperatorApproved: true,
          a2aApprovalId: context.approvalId.trim(),
        } : {}),
        ...(untrustedExternal ? { untrustedExternalContent: true } : {}),
      },
    };

    const flight = await this.options.acceptInvocation(invocation);
    this.options.dispatchInvocation(invocation).catch((error) => {
      this.options.error?.(
        `[openscout-runtime] A2A dispatch failed for invocation ${invocation.id}:`,
        error,
      );
    });

    const blocking = recordBoolean(asMetadataRecord(input.configuration), "blocking") === true;
    return blocking
      ? this.waitForTask(flight, invocation, a2aBlockingTimeoutMs(input), context)
      : a2aTaskForFlight(flight, invocation, this.taskOptionsForContext(context));
  }

  private taskById(taskId: string): { flight: FlightRecord; invocation: InvocationRequest | undefined } | null {
    const snapshot = this.view();
    const flight = snapshot.flights[taskId] ?? this.options.knownInvocations.flight?.(taskId);
    if (!flight) {
      return null;
    }
    return {
      flight,
      invocation: snapshot.invocations[flight.invocationId] ?? this.options.knownInvocations.get(flight.invocationId),
    };
  }

  private async handleGetTask(params: unknown, context?: BrokerA2ACallContext): Promise<A2ATask> {
    const taskId = a2aTaskIdFromParams(params);
    if (!taskId) {
      throw Object.assign(new Error("GetTask requires params.id or params.taskId."), {
        code: -32602,
      });
    }
    const found = this.taskById(taskId);
    if (!found || !this.assertTaskAccessible(found, context)) {
      throw Object.assign(new Error(`A2A task not found: ${taskId}`), {
        code: -32001,
        data: { taskId },
      });
    }
    return a2aTaskForFlight(found.flight, found.invocation, this.taskOptionsForContext(context));
  }

  private async handleListTasks(
    params: unknown,
    pathAgentId?: string,
    context?: BrokerA2ACallContext,
  ): Promise<A2AListTasksResult> {
    const input = asMetadataRecord(params) as A2AListTasksParams | undefined;
    const limit = normalizeA2AListLimit(input);
    const offset = normalizeA2AListOffset(input);
    const snapshot = this.view();
    const state = input?.state as A2ATaskState | undefined;
    const rows = Object.values(snapshot.flights)
      .map((flight) => ({
        flight,
        invocation: snapshot.invocations[flight.invocationId] ?? this.options.knownInvocations.get(flight.invocationId),
      }))
      .filter((entry) => (
        (!pathAgentId || entry.flight.targetAgentId === pathAgentId)
        && (!input?.contextId || a2aTaskContextId(entry.flight, entry.invocation) === input.contextId)
        && (!state || a2aTaskStateFromFlightState(entry.flight.state) === state)
        && this.assertTaskAccessible(entry, context)
      ))
      .sort((left, right) => (right.flight.startedAt ?? 0) - (left.flight.startedAt ?? 0));
    const page = rows.slice(offset, offset + limit);
    const taskOptions = this.taskOptionsForContext(context);
    return {
      tasks: page.map(({ flight, invocation }) => a2aTaskForFlight(flight, invocation, taskOptions)),
      pageSize: limit,
      totalSize: rows.length,
      ...(offset + limit < rows.length ? { nextPageToken: String(offset + limit) } : {}),
    };
  }

  private async handleCancelTask(params: unknown, context?: BrokerA2ACallContext): Promise<A2ATask> {
    const taskId = a2aTaskIdFromParams(params);
    if (!taskId) {
      throw Object.assign(new Error("CancelTask requires params.id or params.taskId."), {
        code: -32602,
      });
    }
    const found = this.taskById(taskId);
    if (!found || !this.assertTaskAccessible(found, context)) {
      throw Object.assign(new Error(`A2A task not found: ${taskId}`), {
        code: -32001,
        data: { taskId },
      });
    }
    const taskOptions = this.taskOptionsForContext(context);
    const state = a2aTaskStateFromFlightState(found.flight.state);
    if (isA2ATerminalTaskState(state)) {
      return a2aTaskForFlight(found.flight, found.invocation, taskOptions);
    }
    const current = this.options.currentFlightForInvocation?.(found.flight.invocationId);
    const superseding = supersedingFlight(found.flight, current);
    if (superseding) {
      // The invocation runs on another flight. This one can never start, so
      // cancelling it touches neither the current flight nor its worker. The
      // general path below would make it current again, so it never applies.
      const cancelled = this.options.cancelSupersededFlight
        && (found.flight.state === "queued" || found.flight.state === "waking")
        ? await this.options.cancelSupersededFlight(found.flight,
          `A2A client cancelled this superseded flight; invocation ${found.flight.invocationId} continues on ${superseding.id}.`)
        : null;
      const latest = cancelled ?? this.taskById(taskId)?.flight ?? found.flight;
      if (isA2ATerminalTaskState(a2aTaskStateFromFlightState(latest.state))) return a2aTaskForFlight(latest, found.invocation, taskOptions);
      throw Object.assign(new Error(`A2A task ${taskId} is superseded by ${superseding.id} and could not be cancelled.`), {
        code: -32004,
        data: { taskId, state },
      });
    }
    const active = () => this.options.activeInvocationTasks.has(found.flight.invocationId)
      || this.options.isInvocationActive?.(found.flight.invocationId) === true;
    // A waking flight is cancellable only with explicit evidence that nothing
    // was submitted: a wake with no not_submitted park may already be typing.
    const notStarted = found.flight.state === "queued"
      || (found.flight.state === "waking" && isSafelyDeferredDispatchFlight(found.flight));
    if (!notStarted || active()) {
      throw Object.assign(new Error(`A2A task ${taskId} is already running and cannot be cancelled by the broker yet.`), {
        code: -32004,
        data: { taskId, state },
      });
    }

    const completedAt = Date.now();
    const cancelled: FlightRecord = {
      ...found.flight,
      state: "cancelled",
      summary: "A2A client cancelled the task before it started running.",
      completedAt,
      metadata: {
        ...(found.flight.metadata ?? {}),
        a2aCancelledAt: completedAt,
      },
    };
    const currentFlight = () => this.options.currentFlightForInvocation
      ? this.options.currentFlightForInvocation(found.flight.invocationId)
      : this.taskById(taskId)?.flight;
    await this.options.recordFlight(cancelled, () => {
      const latest = currentFlight();
      return latest?.id === taskId && latest.state === found.flight.state && !active();
    });
    const recorded = currentFlight();
    if (recorded?.id !== taskId || !isA2ATerminalTaskState(a2aTaskStateFromFlightState(recorded.state))) {
      throw Object.assign(new Error(`A2A task ${taskId} changed before it could be cancelled.`), { code: -32004, data: { taskId } });
    }
    return a2aTaskForFlight(recorded, found.invocation, taskOptions);
  }
}

import { checkRunDeadline, contractBrief, deliveryRunContract, ExpiredRunContract } from "./delivery-run-contract.js";
import { readAgentThreadPin } from "@openscout/protocol";
import { commitAgentThread, planAgentThreadDelivery, type AgentThreadDeliveryDeps, type PendingAgentThread } from "./broker-agent-threads.js";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import { skillBrief } from "./skills.js";
import { stripClientApprovalMetadata } from "./cloud-steer-approvals.js";
import { manualReviewDeliveryGuard } from "./manual-review-dispatch.js";

/** Set on a delivery rerun after its agent thread's fork failed: plan no thread, and say why. */
const skipAgentThreadPlanning = Symbol("skipAgentThreadPlanning");
import { workRetryFreshCardlessCompletion } from "./broker-work-retry.js";
import { sessionSenderMetadata } from "./broker-session-sender-profile.js";
import { isOperatorDeliveryTarget } from "./broker-conversation-helpers.js";
import { decodeAttachment, imageMimes, postWithAttachmentsSchema, validateAttachmentBytes } from "./attachment-contract.js";
import { validateTaskAsk, taskNotificationPolicy, sessionTaskHeadline, SCOUT_TASKS_CAPABILITY, applyDecisionToTask, normalizeDecisionCard } from "@openscout/protocol";
import { bindDecisionCard, decisionPictureAttachmentId } from "./decision-card-binding.js";
import { isExternalSessionEndpoint } from "./external-session-transport.js";
import { acceptSessionInput, recoverSessionInputDelivery, validateSessionInputRequest, type SessionInputDeliveryOptions } from "./broker-session-input-delivery.js";
import { BrokerBusyError, BrokerCommandAdmission } from "./broker-storage-pressure.js";
import { acceptedDeliveryResponse, acceptedReceiptMessageId, deliveryRequestMessageId, deliveryRequestInvocationId, failedAskDispatchId, recoverAcceptedInvocation, recoverAcceptedDelivery, type DeliveryAcceptanceEnvelope } from "./broker-delivery-receipt-recovery.js";
import { readMessageRecord } from "./broker-message-records.js";
import { iterateMessageRecordsAsync } from "./broker-message-records.js";
import {
  SCOUT_DISPATCHER_AGENT_ID,
  createScoutExecutionResolution,
  isValidCrewKey,
  normalizeCrewKey,
  normalizeScoutRuntimeModel,
  validateScoutRuntimeTuple,
  type AgentDefinition,
  type AgentEndpoint,
  type ConversationDefinition,
  type FlightRecord,
  type InvocationRequest,
  type MessageAttachment,
  type MessageRecord,
  type ScoutDeliverRequest,
  type ScoutDeliverResponse,
  type ScoutDeliverRouteKind,
  type ScoutSkillSummary,
  type ScoutDispatchEnvelope,
  type ScoutDispatchRecord,
  type ScoutDispatchRequest,
  type ScoutDispatchUnavailableTarget,
  type ScoutOwnedRuntimeCatalog,
  type ScoutReturnAddress,
  TASK_READY_NOTIFY_KEY,
  threadArchivedAt,
  THREAD_ARCHIVED_AT_METADATA_KEY,
} from "@openscout/protocol";

import {
  brokerOperatorSignalSchema,
} from "./broker-command-boundary-schemas.js";
import {
  buildDeliveryReceipt,
  callerContextForDelivery,
  executionWithRouteParams,
  normalizeScoutLabels,
  projectEnvironmentRouteTarget,
  projectHostRouteTarget,
  projectPathRouteTarget,
  remediationForDispatch,
  type InvocationResolution,
  dispatchRequest,
} from "./broker-delivery-routing.js";
import { resolveHandoffTarget } from "./broker-handoff-target.js";
import { executionForBrokerRuntimeProfile } from "./broker-runtime-profiles.js";
import type { DeliveryWorkItemResolution } from "./broker-work-item-store.js";
import {
  askedLabelForRouteTarget,
  buildDispatchEnvelope,
  routeChannelForTarget,
  type BrokerRouteTargetInput,
  type RuntimeSnapshot,
} from "./scout-dispatcher.js";
import { sessionActorAlias } from "./session-alias.js";
import { endpointMatchesTargetSessionAddress, runtimeSessionAddressForSessionId } from "./runtime-session-address.js";
import { RetryablePreEffectFailure, type BrokerRequestReceipts, type RequestReceipt } from "./broker-request-receipts.js";
import { isWatchPassRequest } from "./watch-pass.js";

/**
 * A task without its own work item title is named by its first line. A
 * continued task names the successor, not the predecessor's result the
 * runtime prepends to it.
 */
export function defaultTaskWorkItemTitle(body: string): string {
  return sessionTaskHeadline(body, 160) ?? body.slice(0, 160);
}

type EnsureBrokerDeliveryConversationInput = {
  requesterId: string;
  targetAgentId?: string;
  channel?: string;
};

type OperatorDeliveryIssueKind = "unassigned_scout" | "rejected" | "unavailable";

type OperatorDeliveryIssueInput = {
  kind: OperatorDeliveryIssueKind;
  requestId: string;
  requesterId: string;
  requesterNodeId: string;
  targetLabel: string;
  detail: string;
  originConversationId?: string;
  originMessageId?: string;
};

type ChannelAttentionPointerInput = {
  requesterId: string;
  requesterNodeId: string;
  targetAgentId: string;
  targetLabel: string;
  channel: string;
  intent: ScoutDeliverRequest["intent"];
  conversation: ConversationDefinition;
  message: MessageRecord;
  createdAt: number;
  replyToSessionId?: string;
  collaborationRecordId?: string;
};

type AcceptanceOptions = {
  signal?: AbortSignal;
  /** Internal only: a handoff must never provision, fork or change the nominated actor. */
  handoffActorId?: string;
  receiptReserved?: boolean;
  admissionReserved?: boolean;
  executionPayload?: ScoutDeliverRequest;
};

export type BrokerDeliveryAcceptanceServiceOptions = SessionInputDeliveryOptions & {
  withTaskImage?: <T>(message: MessageRecord, image: NonNullable<ScoutDeliverRequest["image"]>, commit: () => Promise<T>) => Promise<T>;
  /** Binds the task image and a decision card's pictures in one transaction. */
  withTaskImages?: <T>(message: MessageRecord, uploads: Array<{ id: string; upload: NonNullable<ScoutDeliverRequest["image"]> }>, commit: () => Promise<T>) => Promise<T>;
  recoverTaskFollowup?: (actor: string, requestId: string) => Promise<ScoutDeliverResponse | null>;
  resolveTaskSkill?: (name: string, host?: string) => Promise<ScoutSkillSummary>;
  taskAsk?: (payload: ScoutDeliverRequest) => Promise<ScoutDeliverResponse | null>;
  checkTaskPeer?: (payload: ScoutDeliverRequest) => void;
  nodeId: string;
  operatorActorId: string;
  requestReceipts?: BrokerRequestReceipts;
  commandAdmission?: BrokerCommandAdmission;
  readAcceptedMessage?: (id: string) => Promise<MessageRecord | undefined>;
  readAcceptedInvocation?: (id: string) => Promise<InvocationRequest | undefined>;
  runtimeSnapshot: () => RuntimeSnapshot;
  /**
   * Live runtime-catalog snapshot (BrokerRuntimeCatalogService.read). Tuple
   * validation runs against it so a catalog newer than the shipped default is
   * honored; when absent or failing, validation falls back to the bundled
   * catalog — that is what the bundled copy is for.
   */
  readRuntimeCatalog?: () => Promise<{ catalog: ScoutOwnedRuntimeCatalog }>;
  /** Agent threads (`threading: fork`); absent means threading is never applied. */
  agentThreads?: AgentThreadDeliveryDeps;
  createId: (prefix: string) => string;
  syncRegisteredLocalAgentsIfChanged: (reason: string) => Promise<void>;
  metadataStringValue: (metadata: Record<string, unknown> | undefined, key: string) => string | null;
  messageRefCandidateForRouteTarget: (payload: BrokerRouteTargetInput) => string | null;
  resolveBrokerMessageRef: (snapshot: RuntimeSnapshot, ref: string) => MessageRecord | null | Promise<MessageRecord|null>;
  ensureBrokerActorForDelivery: (actorId: string) => Promise<void>;
  ensureBrokerDeliveryConversation: (
    input: EnsureBrokerDeliveryConversationInput,
  ) => Promise<ConversationDefinition>;
  brokerRouteKind: (
    conversation: Pick<ConversationDefinition, "id" | "kind" | "metadata">,
  ) => ScoutDeliverRouteKind;
  messageVisibilityForConversation: (
    conversation?: ConversationDefinition,
  ) => MessageRecord["visibility"];
  brokerActorDisplayName: (snapshot: RuntimeSnapshot, actorId: string) => string;
  brokerTargetLabel: (agent: AgentDefinition) => string;
  homeEndpointForAgent: (snapshot: RuntimeSnapshot, agentId: string) => AgentEndpoint | null;
  titleCaseName: (value: string) => string;
  buildBrokerReturnAddressForActor: (
    snapshot: RuntimeSnapshot,
    actorId: string,
    options?: {
      conversationId?: string;
      replyToMessageId?: string;
      sessionId?: string;
    },
  ) => ScoutReturnAddress;
  isOperatorDeliveryTarget: (payload: BrokerRouteTargetInput) => boolean;
  isLocalScoutProductTarget: (payload: BrokerRouteTargetInput) => boolean;
  onlineConversationNotifyTargets: (
    conversation: ConversationDefinition,
    requesterId: string,
  ) => string[];
  resolveBrokerDeliveryTargetWithImplicitProjectAgent: (
    input: BrokerRouteTargetInput & {
      execution?: InvocationRequest["execution"];
      projectAgent?: ScoutDeliverRequest["projectAgent"];
    },
    options: {
      requesterId?: string;
      currentDirectory?: string;
      projectPath?: string;
      reason: string;
    },
  ) => Promise<InvocationResolution>;
  createCardlessProjectSession?: (input: {
    projectPath: string;
    /** Mesh machine named by `--on`; the session starts there or nowhere. */
    host?: string;
    /** The cloud provider's environment, when `host` is the cloud. */
    environment?: string;
    /** Runtime profile id (`opus`, `fable`, `kimi`, `grok`, ...) when routed by profile. */
    profile?: string;
    execution?: InvocationRequest["execution"];
    projectAgent?: ScoutDeliverRequest["projectAgent"];
    /** `new_worktree` gives the new session a fresh git worktree as its cwd. */
    workspace?: "new_worktree";
    crewRole?: string;
    /** The session gets no way to write or to call Scout. */
    readOnly?: boolean;
    requesterId: string;
    createdAt: number;
  }) => Promise<Extract<InvocationResolution, { kind: "resolved_session" }>>;
  recordScoutDispatch: (
    envelope: ScoutDispatchEnvelope,
    options?: {
      invocationId?: string;
      conversationId?: string;
      requesterId?: string;
      id?: string;
      request?: ScoutDispatchRequest;
    },
  ) => Promise<{ record: ScoutDispatchRecord }>;
  describeUnavailableDeliveryTarget: (
    snapshot: RuntimeSnapshot,
    agent: AgentDefinition,
    targetSessionId?: string,
  ) => ScoutDispatchUnavailableTarget | null;
  buildUnavailableDispatchEnvelope: (
    askedLabel: string,
    unavailable: ScoutDispatchUnavailableTarget,
  ) => ScoutDispatchEnvelope;
  recordDeliveryWorkItemIfNeeded: (input: {
    payload: ScoutDeliverRequest;
    requestId: string;
    requesterId: string;
    targetAgentId: string;
    conversationId: string;
    createdAt: number;
  }) => Promise<DeliveryWorkItemResolution>;
  deliveryWorkItemResolutionForTell: (payload: ScoutDeliverRequest) => DeliveryWorkItemResolution;
  workPageAvailable?: () => boolean;
  prepareDeliveryWorkItemIfNeeded?: BrokerDeliveryAcceptanceServiceOptions["recordDeliveryWorkItemIfNeeded"];
  postConversationMessage: (message: MessageRecord) => Promise<unknown>;
  acceptInvocation: (invocation: InvocationRequest, message?: MessageRecord, workItem?: DeliveryWorkItemResolution["pendingCreation"]) => Promise<FlightRecord>;
  dispatchAcceptedInvocation: (invocation: InvocationRequest) => Promise<void>;
  queueOperatorDeliveryIssue: (input: OperatorDeliveryIssueInput) => void;
  recordOperatorNeed?: (message: MessageRecord, signal: NonNullable<ScoutDeliverRequest["operatorSignal"]>) => Promise<void>;
  queueOperatorSignal: (input: {
    signal: NonNullable<ScoutDeliverRequest["operatorSignal"]>;
    messageId: string;
    conversationId: string;
    requesterId: string;
    requesterNodeId: string;
    body?: string;
    requesterName?: string;
    projectRoot?: string;
    createdAt?: number;
  }) => void;
  warn?: (message: string, detail?: unknown) => void;
  now?: () => number;
};

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Request aborted", "AbortError");
  }
}

function isExplicitCompletionEndpointSupported(
  endpoint: AgentEndpoint | null | undefined,
  localNodeId: string,
): endpoint is AgentEndpoint {
  return Boolean(
    endpoint
    && endpoint.nodeId === localNodeId
    && endpoint.metadata?.externalSession !== true
    && !isExternalSessionEndpoint(endpoint)
    && !["http", "mcp_poll", "pairing_bridge", "devin_cloud_cli"].includes(endpoint.transport),
  );
}

function normalizeDeliveryAttachments(
  attachments: ScoutDeliverRequest["attachments"],
  createId: (prefix: string) => string,
): MessageAttachment[] | undefined {
  if (!attachments?.length) {
    return undefined;
  }
  const normalized: MessageAttachment[] = [];
  for (const attachment of attachments) {
    const mediaType = attachment?.mediaType?.trim();
    const url = attachment?.url?.trim();
    const blobKey = attachment?.blobKey?.trim();
    if (!mediaType || (!url && !blobKey)) {
      continue;
    }
    normalized.push({
      id: attachment.id?.trim() || createId("att"),
      mediaType,
      fileName: attachment.fileName?.trim() || undefined,
      url: url || undefined,
      blobKey: blobKey || undefined,
      metadata: attachment.metadata,
    });
  }
  return normalized.length > 0 ? normalized : undefined;
}

export class BrokerDeliveryAcceptanceService {
  private readonly defaultAdmission = new BrokerCommandAdmission();
  constructor(private readonly options: BrokerDeliveryAcceptanceServiceOptions) {}

  private channelAttentionPointerBody(input: {
    channel: string;
    targetLabel: string;
    intent: ScoutDeliverRequest["intent"];
    messageId: string;
  }): string {
    const workNoun = input.intent === "consult" ? "work request" : "message";
    return [
      `Broker notice: #${input.channel} has a ${workNoun} for ${input.targetLabel}.`,
      `Canonical message: ${input.messageId}.`,
      `Reply in #${input.channel}.`,
    ].join(" ");
  }

  private async postChannelAttentionPointer(input: ChannelAttentionPointerInput): Promise<MessageRecord | null> {
    if (
      !input.channel.trim()
      || input.conversation.kind === "direct"
      || input.targetAgentId === input.requesterId
      // An agent thread reports back to its DM with its own receipts.
      || readAgentThreadPin(input.conversation.metadata)
    ) {
      return null;
    }

    const pointerConversation = await this.options.ensureBrokerDeliveryConversation({
      requesterId: input.requesterId,
      targetAgentId: input.targetAgentId,
    });
    const snapshot = this.options.runtimeSnapshot();
    const messageId = this.options.createId("msg");
    const returnAddress = this.options.buildBrokerReturnAddressForActor(snapshot, input.requesterId, {
      conversationId: input.conversation.id,
      replyToMessageId: input.message.id,
      sessionId: input.replyToSessionId,
    });
    const pointer: MessageRecord = {
      id: messageId,
      conversationId: pointerConversation.id,
      actorId: input.requesterId,
      originNodeId: input.requesterNodeId,
      class: "status",
      body: this.channelAttentionPointerBody({
        channel: input.channel,
        targetLabel: input.targetLabel,
        intent: input.intent,
        messageId: input.message.id,
      }),
      mentions: [{ actorId: input.targetAgentId, label: input.targetLabel }],
      audience: {
        notify: [input.targetAgentId],
        reason: "direct_message",
      },
      visibility: this.options.messageVisibilityForConversation(pointerConversation),
      policy: "durable",
      createdAt: input.createdAt,
      metadata: {
        source: "broker-channel-attention",
        brokerGenerated: true,
        attentionKind: "channel_pointer",
        relayChannel: "dm",
        relayTarget: input.targetAgentId,
        relayTargetIds: [input.targetAgentId],
        relayMessageId: messageId,
        channelPointer: {
          channel: input.channel,
          conversationId: input.conversation.id,
          messageId: input.message.id,
          intent: input.intent,
          targetAgentId: input.targetAgentId,
          ...(input.collaborationRecordId ? { collaborationRecordId: input.collaborationRecordId } : {}),
        },
        returnAddress,
      },
    };
    await this.options.postConversationMessage(pointer);
    return pointer;
  }

  private async postChannelAttentionPointerBestEffort(input: ChannelAttentionPointerInput): Promise<void> {
    try {
      await this.postChannelAttentionPointer(input);
    } catch (error) {
      this.options.warn?.(
        `[openscout-runtime] broker channel attention pointer failed for message ${input.message.id}`,
        error,
      );
    }
  }

  async accept(
    payload: ScoutDeliverRequest,
    options: AcceptanceOptions = {},
  ): Promise<ScoutDeliverResponse> {
    const command = options.executionPayload ?? payload;
    if (command.runContract !== undefined) {
      const { requesterId } = callerContextForDelivery(command, this.options);
      const runContract = deliveryRunContract(command, requesterId, this.options.operatorActorId);
      payload = { ...payload, runContract };
      options = { ...options, executionPayload: { ...command, runContract,
        workItem: command.workItem ?? { title: defaultTaskWorkItemTitle(command.body) } } };
    }
    let response: ScoutDeliverResponse;
    try {
      response = await this.acceptDelivery(payload, options);
    } catch (error) {
      if (error instanceof ExpiredRunContract) throw error;
      await this.recordFailedAsk(options.executionPayload ?? payload, error, options.signal)
        .catch((recordError) => this.options.warn?.(`[openscout-runtime] could not record a failed ask: ${String(recordError)}`));
      throw error;
    }
    // This is live read-model status, not part of the durable receipt. In
    // particular, a retry should get a usable link after projection recovers.
    if (response.kind === "delivery" && response.workItem && this.options.workPageAvailable?.() === false) {
      return { ...response, workPageUnavailable: true };
    }
    return response;
  }

  /** An ask the runtime refused or could not start has no invocation; this row keeps it readable. */
  private async recordFailedAsk(payload: ScoutDeliverRequest, error: unknown, signal?: AbortSignal): Promise<void> {
    if (payload.intent !== "consult" || signal?.aborted) return;
    // An overloaded runtime told the caller to try again; do not add a write to the load.
    if (error instanceof BrokerBusyError) return;
    const { requesterId } = callerContextForDelivery(payload, { operatorActorId: this.options.operatorActorId, nodeId: this.options.nodeId });
    const requestId = payload.requestId?.trim();
    // The ask may have been accepted before this error, or by an earlier attempt.
    if (requestId && await this.recoverReceipt(requesterId, requestId)) return;
    const askedLabel = askedLabelForRouteTarget(payload);
    const envelope = buildDispatchEnvelope(
      { kind: "unknown", label: askedLabel, detail: error instanceof Error ? error.message : String(error) },
      askedLabel, this.options.nodeId, this.options.runtimeSnapshot(), { homeEndpointFor: this.options.homeEndpointForAgent },
    );
    await this.options.recordScoutDispatch({ ...envelope, kind: "failed", candidates: [] }, {
      requesterId,
      // Attempts of one request share a row.
      ...(requestId ? { id: failedAskDispatchId(requesterId, requestId) } : {}),
      request: dispatchRequest(payload),
    });
  }

  private async acceptDelivery(
    payload: ScoutDeliverRequest,
    options: AcceptanceOptions = {},
  ): Promise<ScoutDeliverResponse> {
    throwIfAborted(options.signal);
    const execution = options.executionPayload ?? payload;
    validateTaskDelivery(execution, this.options.operatorActorId);
    this.options.checkTaskPeer?.(execution);
    validateSessionInputRequest(execution);
    if (execution.sessionDelivery && (!this.options.requestReceipts || !this.options.submitSessionInput || !this.options.upsertSessionInputActor)) {
      throw new Error("session_input_unsupported: broker requires durable session input receipts");
    }
    if (options.receiptReserved) {
      const release = options.admissionReserved ? undefined : this.reserveCommand(execution);
      try { return await this.acceptCommand(execution, { handoffActorId: options.handoffActorId }); } finally { release?.(); }
    }
    if (execution.requestId && this.options.requestReceipts) {
      const { requesterId } = callerContextForDelivery(execution, {
        operatorActorId: this.options.operatorActorId, nodeId: this.options.nodeId,
      });
      // Both transport paths enter this boundary. Once reserved, caller abort
      // stops waiting; it cannot interrupt the broker-owned durable command.
      return this.options.requestReceipts.run(requesterId, execution.requestId, "deliver", payload,
        () => this.acceptCommand(execution, { handoffActorId: options.handoffActorId }),
        async () => this.recoverReceipt(requesterId, execution.requestId!), () => this.reserveCommand(execution));
    }
    const release = this.reserveCommand(execution);
    try { return await this.acceptCommand(execution, options); } finally { release(); }
  }

  /** Router-owned receipts must reserve capacity before writing their unknown ledger entry. */
  reserveCommand(payload: ScoutDeliverRequest): () => void {
    // Admission runs only on a new command. Expiry must never hide a committed receipt.
    if (payload.runContract) checkRunDeadline(payload, this.now());
    return (this.options.commandAdmission ?? this.defaultAdmission).reserve(payload);
  }

  async recoverReceipt(requesterId: string, requestId: string): Promise<ScoutDeliverResponse | null> {
    // The invocation witnesses reused message IDs and remote conversation
    // authority. Consult its hot record before requiring a cold message read.
    const invocationId = deliveryRequestInvocationId(requesterId, requestId);
    const invocation = this.options.readAcceptedInvocation
      ? await this.options.readAcceptedInvocation(invocationId)
      : this.options.runtimeSnapshot().invocations[invocationId];
    const readMessage = async (id: string) => this.options.readAcceptedMessage
      ? await this.options.readAcceptedMessage(id)
      : await readMessageRecord(this.options.runtimeSnapshot().messages, id);
    const receiptMessageId = acceptedReceiptMessageId(invocation);
    const recovered = recoverAcceptedInvocation(invocation, requesterId, requestId,
      receiptMessageId ? await readMessage(receiptMessageId) : undefined);
    if (recovered) return recovered;
    const followup = await this.options.recoverTaskFollowup?.(requesterId, requestId);
    if (followup) return followup;
    const message = await readMessage(deliveryRequestMessageId(requesterId, requestId));
    if (message?.actorId === requesterId && message.metadata?.requestId === requestId
      && message.metadata?.taskVersion === 1 && message.metadata?.taskFyiReceipt) {
      const stored = message.metadata.taskFyiReceipt as {
        routeKind: ScoutDeliverRouteKind; receipt: ReturnType<typeof buildDeliveryReceipt>;
        conversationId?: string; conversation?: ConversationDefinition;
      };
      // Read old embedded receipts too; new records retain only the stable id.
      const conversation = stored.conversation ?? this.options.runtimeSnapshot().conversations[stored.conversationId ?? message.conversationId];
      if (!conversation) throw new Error("FYI receipt conversation is unavailable; do not redispatch this request");
      return { kind: "delivery", accepted: true, routeKind: stored.routeKind, receipt: stored.receipt, conversation, message };
    }
    return recoverSessionInputDelivery(message, requesterId, requestId) ?? recoverAcceptedDelivery(message, requesterId, requestId);
  }

  /**
   * What became of a delivery, without running it: its receipt, or null when
   * none was reserved. An unsettled one is first checked against what was
   * accepted. `close` also fences a delivery that never ran, so no late
   * attempt can run it.
   */
  async deliveryReceipt(requesterId: string, requestId: string, close?: NonNullable<RequestReceipt["failure"]>): Promise<RequestReceipt | null> {
    const receipts = this.options.requestReceipts;
    if (!receipts) throw new Error("this runtime keeps no delivery receipts");
    const reconcile = () => this.recoverReceipt(requesterId, requestId);
    if (close) return receipts.closeIfAbsent(requesterId, requestId, "deliver", close, reconcile);
    const receipt = await receipts.get(requesterId, requestId, "deliver");
    const recovered = receipt?.state === "unknown" ? await reconcile() : null;
    return recovered ? receipts.recover(requesterId, requestId, "deliver", recovered) : receipt;
  }

  private async acceptCommand(
    payload: ScoutDeliverRequest,
    options: Pick<AcceptanceOptions, "signal" | "handoffActorId"> = {},
  ): Promise<ScoutDeliverResponse> {
    // A message into an agent thread holds that thread's lock from planning
    // through routing, so an archive lands wholly before or after it.
    const threads = this.options.agentThreads;
    const channel = payload.channel?.trim();
    const threadId = threads?.withThreadLock && channel && threads.conversations()[channel]?.kind === "thread"
      ? channel
      : undefined;
    if (!threadId) return this.acceptCommandUnlocked(payload, options);
    return threads!.withThreadLock!(threadId, () => this.acceptCommandUnlocked(payload, options));
  }

  private async acceptCommandUnlocked(
    payload: ScoutDeliverRequest,
    options: Pick<AcceptanceOptions, "signal" | "handoffActorId"> = {},
  ): Promise<ScoutDeliverResponse> {
    const reviewGuard = (payload as ScoutDeliverRequest & { [manualReviewDeliveryGuard]?: () => void })[manualReviewDeliveryGuard];
    const allowFreshCardlessCompletion = (payload as ScoutDeliverRequest & { [workRetryFreshCardlessCompletion]?: boolean })[workRetryFreshCardlessCompletion] === true;
    try { reviewGuard?.(); }
    catch (error) {
      // The reservation exists but this command has not performed any effects.
      throw new RetryablePreEffectFailure(error instanceof Error ? error.message : "The Board review grant changed.");
    }
    // acceptCommand runs only after the caller's original command is fingerprinted
    // and reserved. Inject native-reply policy into a private execution copy:
    // old receipts with an absent/false flag must keep replaying the same bytes.
    // Ordinary exact asks retain their park-until-released behavior.
    if (payload.sessionDelivery && payload.target?.kind === "session_id" && payload.target.harness === "codex") {
      payload = { ...payload, target: { ...payload.target, forkIfLive: true } };
    }
    const skillSelector = payload.task?.skill;
    let selectedSkill: ScoutSkillSummary | undefined, skillNodeId: string | undefined;
    const lookupSkill = (host?: string) => {
      if (!skillSelector || !this.options.resolveTaskSkill) throw new Error("This broker cannot resolve skills; update the runtime.");
      return this.options.resolveTaskSkill(skillSelector, host);
    };
    // This catalog read precedes any launch, wake or delivery. A missing skill
    // is safe to fix and retry with the same request id, not an unknown outcome.
    if (skillSelector && payload.target?.kind === "project_path") {
      try { selectedSkill = await lookupSkill(projectHostRouteTarget(payload)); }
      catch (error) { throw new RetryablePreEffectFailure(error instanceof Error ? error.message : String(error), { cause: error }); }
    }
    const requestId = payload.requestId?.trim() || payload.id?.trim() || this.options.createId("deliver");
    const createdAt = typeof payload.createdAt === "number" && Number.isFinite(payload.createdAt)
      ? payload.createdAt
      : this.now();
    const { requesterId, requesterNodeId } = callerContextForDelivery(payload, {
      operatorActorId: this.options.operatorActorId,
      nodeId: this.options.nodeId,
    });
    if (payload.sessionDelivery) {
      const submitted = await acceptSessionInput(payload, { requesterId, requesterNodeId, createdAt }, this.options);
      if (submitted) return submitted;
    }
    if (payload.task) {
      const special = await this.options.taskAsk?.(payload);
      if (special) return special;
      // A card's labels are the task's options and its default is the task's
      // default action, so every older reader of those fields agrees with it.
      // Long fields are clipped here, once, so the stored card and the task agree.
      if (payload.task.decision) {
        const decision = normalizeDecisionCard(payload.task.decision);
        payload = { ...payload, task: applyDecisionToTask({ ...payload.task, decision }, decision) };
      }
      const task = payload.task!;
      const policy = task.operator ? taskNotificationPolicy(task) : undefined;
      payload = { ...payload, intent: task.fyi ? "tell" : "consult", ensureAwake: task.fyi ? false : payload.ensureAwake,
        ...(task.fyi ? { workItem: undefined, collaborationRecordId: undefined, execution: undefined, invocationMetadata: undefined } :
          { workItem: payload.workItem ?? { title: defaultTaskWorkItemTitle(payload.body) } }),
        messageMetadata: { ...payload.messageMetadata, taskVersion: 1, ...(policy ? { notificationPolicy: policy } : {}),
          ...(task.because ? { because: task.because } : {}), ...(task.subject ? { subject: task.subject } : {}) },
        ...(task.operator ? { operatorSignal: task.fyi
          ? { kind: "notify", blocking: false, replyExpectation: "none", notificationPolicy: policy }
          : task.defaultAction ? { kind: "consult", blocking: false, replyExpectation: "optional", defaultAction: task.defaultAction, notificationPolicy: policy }
          : { kind: "need", blocking: true, replyExpectation: "required", question: payload.body,
            options: task.options, blockedReason: task.because, requestKind: task.permission ? "permission" : undefined, notificationPolicy: policy } } : {}) };
    }
    // An agent thread is planned here and written only once routing has
    // accepted its fork (see `commitAgentThread` below).
    let pendingAgentThread: PendingAgentThread | undefined;
    let unthreadedPayload: ScoutDeliverRequest | undefined;
    let agentThreadSkipped: string | undefined;
    // A message in an archived thread reopens it, once routing has accepted it.
    let archivedThreadToReopen: ConversationDefinition | undefined;
    const skipThreading = (payload as ScoutDeliverRequest & { [skipAgentThreadPlanning]?: string })[skipAgentThreadPlanning];
    if (skipThreading) {
      agentThreadSkipped = skipThreading;
    } else if (!options.handoffActorId && this.options.agentThreads) {
      const plan = await planAgentThreadDelivery(payload, requesterId, this.options.agentThreads);
      if (plan.kind === "opening") unthreadedPayload = payload;
      if (plan.kind !== "unchanged") payload = plan.payload;
      if (plan.kind === "not_forked") {
        this.options.warn?.(`[openscout-runtime] agent thread not opened: ${plan.reason}`);
        agentThreadSkipped = plan.reason;
      }
      if (plan.kind === "opening") pendingAgentThread = plan.pending;
      if (plan.kind === "continued" && threadArchivedAt(plan.thread) !== undefined) archivedThreadToReopen = plan.thread;
    }
    const initialSnapshot = this.options.runtimeSnapshot();
    let completionEndpointId: string | undefined;
    let deferFreshCardlessCompletion = false;
    if (payload.completion || payload.relation) {
      // Before resolution can wake/start any session. Public callers may target
      // only exact known local identities, never aliases, fresh projects or mesh.
      // Internal failed-work retry may provision and pin a fresh local cardless
      // endpoint before admitting its preserved explicit completion contract.
      const target = payload.target;
      const canProvisionFreshRetryEndpoint = allowFreshCardlessCompletion
        && payload.completion?.mode === "explicit"
        && !payload.relation
        && payload.intent === "consult"
        && Boolean(payload.requestId?.trim())
        && requesterNodeId === this.options.nodeId
        && !payload.channel
        && !payload.sessionDelivery
        && !payload.projectAgent
        && target?.kind === "project_path"
        && Boolean(target.projectPath?.trim())
        && !target.host?.trim()
        && !payload.targetAgentId?.trim()
        && !payload.targetLabel?.trim()
        && !payload.targetSessionId?.trim()
        && (payload.execution?.session ?? "new") === "new"
        && !payload.execution?.targetSessionId?.trim()
        && !payload.execution?.forkFromSessionId
        && !payload.execution?.forkFromStateId
        && !this.options.metadataStringValue(payload.invocationMetadata, "targetSessionId")
        && !this.options.metadataStringValue(payload.messageMetadata, "targetSessionId")
        && Boolean(this.options.createCardlessProjectSession);
      if (canProvisionFreshRetryEndpoint) {
        deferFreshCardlessCompletion = true;
      } else {
        const agentId = target?.kind === "agent_id" ? target.agentId : payload.targetAgentId;
        const sessionId = target?.kind === "session_id" ? target.sessionId : payload.targetSessionId;
        const sessionSelector = target?.kind === "session_id" && target.host ? `${sessionId}@${target.host}` : sessionId;
        const matches = sessionSelector ? Object.values(initialSnapshot.endpoints).filter(item =>
          endpointMatchesTargetSessionAddress(initialSnapshot, item, sessionSelector) && (!agentId || item.agentId === agentId)) : [];
        const endpoint = sessionId ? matches.length === 1 ? matches[0] : undefined
          : agentId ? this.options.homeEndpointForAgent(initialSnapshot, agentId) : null;
        if (payload.intent !== "consult" || !payload.requestId?.trim() || requesterNodeId !== this.options.nodeId
          || payload.channel || payload.sessionDelivery || payload.execution?.session === "fork"
          || payload.execution?.harness || payload.execution?.model || payload.execution?.reasoningEffort
          || payload.execution?.placement || payload.execution?.executionMode || payload.execution?.workload || payload.execution?.sandbox || payload.projectAgent
          || payload.execution?.forkFromSessionId || payload.execution?.forkFromStateId
          || (payload.completion && payload.completion.mode !== "explicit") || (target && target.kind !== "agent_id" && target.kind !== "session_id")
          || (target?.kind === "session_id" && target.forkIfLive)
          || !isExplicitCompletionEndpointSupported(endpoint, this.options.nodeId)) {
          throw new Error("completion_route_unsupported: use a stable requestId and an exact existing local agent id or session");
        }
        completionEndpointId = endpoint.id;
      }
    }
    const clientMessageId = this.options.metadataStringValue(
      payload.messageMetadata,
      "clientMessageId",
    );
    const existingMessage = clientMessageId
      ? await firstMatchingMessage(initialSnapshot.messages, (message) => message.actorId === requesterId
        && this.options.metadataStringValue(message.metadata, "clientMessageId") === clientMessageId, { actorId: requesterId, clientMessageId })
      : undefined;

    // A bridge acknowledgement can be lost after the broker commits the
    // message and flight. Stable client/request ids make the retry a read of the
    // original transaction instead of a second delivery.
    if (
      existingMessage
      && this.options.metadataStringValue(existingMessage.metadata, "deliveryRequestId") === requestId
    ) {
      const conversation = initialSnapshot.conversations[existingMessage.conversationId];
      if (conversation) {
        const invocation = Object.values(initialSnapshot.invocations)
          .find((candidate) => candidate.messageId === existingMessage.id);
        const flight = invocation
          ? Object.values(initialSnapshot.flights)
              .find((candidate) => candidate.invocationId === invocation.id)
          : undefined;
        const targetAgentId = invocation?.targetAgentId
          ?? this.options.metadataStringValue(existingMessage.metadata, "relayTarget")
          ?? existingMessage.mentions?.[0]?.actorId;
        const targetSessionId = this.options.metadataStringValue(
          existingMessage.metadata,
          "targetSessionId",
        ) ?? undefined;
        const routeKind = this.options.brokerRouteKind(conversation);
        const targetLabel = targetAgentId
          ? this.options.brokerActorDisplayName(initialSnapshot, targetAgentId)
          : "target";
        const bindingRef = flight?.id.slice(-8);
        const sessionAlias = targetAgentId
          ? sessionActorAlias(initialSnapshot, targetAgentId) ?? undefined
          : undefined;
        return {
          kind: "delivery",
          accepted: true,
          routeKind,
          receipt: buildDeliveryReceipt({
            requestId,
            routeKind,
            requesterId,
            requesterNodeId,
            targetAgentId,
            targetSessionId,
            targetSessionAddress: runtimeSessionAddressForSessionId(this.options.runtimeSnapshot(), targetSessionId) ?? undefined,
            targetLabel,
            sessionAlias,
            bindingRef,
            conversationId: conversation.id,
            messageId: existingMessage.id,
            flightId: flight?.id,
          }),
          conversation,
          message: existingMessage,
          ...(targetAgentId ? { targetAgentId } : {}),
          ...(targetSessionId ? { targetSessionId } : {}),
          ...(sessionAlias ? { sessionAlias } : {}),
          ...(bindingRef ? { bindingRef } : {}),
          ...(flight ? { flight } : {}),
        };
      }
    }
    const operatorSignal = payload.operatorSignal
      ? brokerOperatorSignalSchema.parse(payload.operatorSignal)
      : undefined;
    // These validations precede registration sync, work creation and all delivery effects.
    if (operatorSignal && !payload.task) {
      if (!this.options.isOperatorDeliveryTarget(payload)) {
        throw new RetryablePreEffectFailure("operator signals must target the operator directly");
      }
      if (payload.intent !== "tell") {
        throw new RetryablePreEffectFailure("operator signals must use tell intent");
      }
      if (
        payload.channel?.trim()
        || payload.target?.kind === "channel"
        || payload.target?.kind === "broadcast"
      ) {
        throw new RetryablePreEffectFailure("operator signals cannot use channels or broadcast routing");
      }
      if (
        payload.ensureAwake !== undefined
        || payload.execution !== undefined
        || payload.workItem !== undefined
        || payload.collaborationRecordId !== undefined
        || payload.projectAgent !== undefined
        || payload.invocationMetadata !== undefined
      ) {
        throw new RetryablePreEffectFailure("operator signals cannot carry work or invocation lifecycle fields");
      }
    }
    const isLocalScoutProductTarget = this.options.isLocalScoutProductTarget(payload);
    if (!isLocalScoutProductTarget && !options.handoffActorId) {
      await this.options.syncRegisteredLocalAgentsIfChanged("delivery");
    }
    throwIfAborted(options.signal);
    const askedLabel = askedLabelForRouteTarget(payload);
    const routeExecution = executionWithRouteParams(payload);
    const requestedTargetSessionId =
      payload.target?.kind === "session_id"
        ? payload.target.sessionId.trim()
        : payload.targetSessionId?.trim()
        || payload.execution?.targetSessionId?.trim()
        || this.options.metadataStringValue(payload.invocationMetadata, "targetSessionId")
        || this.options.metadataStringValue(payload.messageMetadata, "targetSessionId")
        || undefined;
    const runtimeCatalogSnapshot = await this.options.readRuntimeCatalog?.().catch(() => null);
    const normalizedModel = routeExecution?.harness && routeExecution.model
      ? normalizeScoutRuntimeModel(routeExecution.harness, routeExecution.model, runtimeCatalogSnapshot?.catalog)
      : null;
    if (normalizedModel && !normalizedModel.ok) {
      throw new Error(`invalid_model: ${normalizedModel.error}`);
    }
    const execution = routeExecution
      ? {
          ...routeExecution,
          ...(normalizedModel?.ok ? { model: normalizedModel.resolved } : {}),
        }
      : undefined;
    const runtimeIssues = validateScoutRuntimeTuple(
      { ...execution, ...(requestedTargetSessionId ? { targetSessionId: requestedTargetSessionId } : {}) },
      undefined,
      runtimeCatalogSnapshot?.catalog ?? undefined,
    );
    if (runtimeIssues.length > 0) {
      const issue = runtimeIssues[0]!;
      throw new Error(`${issue.code}: ${issue.message}`);
    }
    const isProfileExecution = payload.target?.kind === "runtime_profile";
    const executionSourceFor = (dimension: "harness" | "model" | "reasoningEffort"): "profile" | "flag" => (
      payload.executionSource?.[dimension] === "literal"
        ? "flag"
        : isProfileExecution && !payload.execution?.[dimension] ? "profile" : "flag"
    );
    const executionResolution = createScoutExecutionResolution({
      requested: payload.execution,
      resolved: execution,
      source: {
        ...(execution?.harness ? { harness: payload.executionSource?.harness ?? executionSourceFor("harness") } : {}),
        ...(execution?.model ? { model: payload.executionSource?.model ?? executionSourceFor("model") } : {}),
        ...(execution?.reasoningEffort ? { reasoningEffort: payload.executionSource?.reasoningEffort ?? executionSourceFor("reasoningEffort") } : {}),
      },
      resolvedAt: createdAt,
    });
    const deliveryChannel = routeChannelForTarget(payload) ?? payload.channel?.trim();
    const attachments = normalizeDeliveryAttachments(payload.attachments, this.options.createId);
    const requesterSessionId =
      this.options.metadataStringValue(payload.invocationMetadata, "requesterSessionId")
      || this.options.metadataStringValue(payload.messageMetadata, "requesterSessionId")
      || undefined;
    const replyToSessionId =
      payload.replyToSessionId?.trim()
      || this.options.metadataStringValue(payload.invocationMetadata, "replyToSessionId")
      || this.options.metadataStringValue(payload.messageMetadata, "replyToSessionId")
      || undefined;
    const labels = normalizeScoutLabels(payload.labels);
    const typedChannelTarget = payload.target?.kind === "channel" || payload.target?.kind === "broadcast";
    const hasAgentTarget = Boolean(
      payload.target?.kind === "agent_id"
        || payload.target?.kind === "agent_label"
        || payload.target?.kind === "existing_handle"
        || payload.target?.kind === "runtime_profile"
        || payload.target?.kind === "route_alias"
        || payload.target?.kind === "target_handle"
        || payload.target?.kind === "session_id"
        || payload.target?.kind === "project_path",
    ) || (!payload.target && Boolean(payload.targetSessionId?.trim() || payload.targetAgentId?.trim() || payload.targetLabel?.trim()));

    const messageRef = this.options.messageRefCandidateForRouteTarget(payload);
    const replyTarget = messageRef
      ? await this.options.resolveBrokerMessageRef(this.options.runtimeSnapshot(), messageRef)
      : null;
    throwIfAborted(options.signal);
    if (payload.task?.skill && (replyTarget || isLocalScoutProductTarget || this.options.isOperatorDeliveryTarget(payload))) {
      throw new Error("--skill requires an agent or project target.");
    }
    if (replyTarget) {
      await this.options.ensureBrokerActorForDelivery(requesterId);
      await this.options.ensureBrokerActorForDelivery(replyTarget.actorId);
      const snapshot = this.options.runtimeSnapshot();
      const conversation = snapshot.conversations[replyTarget.conversationId];
      if (conversation) {
        const messageId = payload.requestId ? deliveryRequestMessageId(requesterId, payload.requestId) : this.options.createId("msg");
        const routeKind = this.options.brokerRouteKind(conversation);
        const notifyTargets = replyTarget.actorId !== requesterId ? [replyTarget.actorId] : [];
        const message: MessageRecord = {
          id: messageId,
          conversationId: conversation.id,
          actorId: requesterId,
          originNodeId: requesterNodeId,
          class: conversation.kind === "system" ? "system" : "agent",
          body: payload.body.trim(),
      ...(attachments ? { attachments } : {}),
          replyToMessageId: replyTarget.id,
          ...(payload.speechText?.trim() ? { speech: { text: payload.speechText.trim() } } : {}),
          audience: {
            reason: "thread_reply",
            ...(notifyTargets.length > 0 ? { notify: notifyTargets } : {}),
          },
          visibility: this.options.messageVisibilityForConversation(conversation),
          policy: "durable",
          createdAt,
          metadata: {
            ...(conversation.kind === "channel"
              ? sessionSenderMetadata(snapshot, requesterId, requesterNodeId, payload.messageMetadata)
              : payload.messageMetadata),
          ...(payload.task && payload.requestId ? { requestId: payload.requestId, requestIntent: payload.task.fyi ? "tell" : "consult" } : {}),
            ...(labels.length ? { labels } : {}),
            relayChannel: conversation.kind === "direct" ? "dm" : conversation.id.replace(/^channel\./, ""),
            relayMessageId: messageId,
            relayTarget: replyTarget.actorId,
            relayTargetIds: notifyTargets,
            returnAddress: this.options.buildBrokerReturnAddressForActor(snapshot, requesterId, {
              conversationId: conversation.id,
              replyToMessageId: messageId,
              sessionId: replyToSessionId,
            }),
          },
        };
        await this.postMessage(message, payload);
        throwIfAborted(options.signal);
        return {
          kind: "delivery",
          accepted: true,
          routeKind,
          receipt: buildDeliveryReceipt({
            requestId,
            routeKind,
            requesterId,
            requesterNodeId,
            targetLabel: `ref:${replyTarget.id}`,
            conversationId: conversation.id,
            messageId,
          }),
          conversation,
          message,
        };
      }
    }

    if (this.options.isOperatorDeliveryTarget(payload)) {
      await this.options.ensureBrokerActorForDelivery(requesterId);
      await this.options.ensureBrokerActorForDelivery(this.options.operatorActorId);
      const conversation = await this.options.ensureBrokerDeliveryConversation({
        requesterId,
        targetAgentId: this.options.operatorActorId,
        channel: deliveryChannel,
      });
      const snapshot = this.options.runtimeSnapshot();
      const messageId = payload.requestId ? deliveryRequestMessageId(requesterId, payload.requestId) : this.options.createId("msg");
      const routeKind = this.options.brokerRouteKind(conversation);
      const notifyTargets = requesterId !== this.options.operatorActorId ? [this.options.operatorActorId] : [];
      const message: MessageRecord = {
        id: messageId,
        conversationId: conversation.id,
        actorId: requesterId,
        originNodeId: requesterNodeId,
        class: conversation.kind === "system" ? "system" : "agent",
        body: payload.body.trim(),
      ...(attachments ? { attachments } : {}),
        ...(payload.replyToMessageId?.trim() ? { replyToMessageId: payload.replyToMessageId.trim() } : {}),
        mentions: [{ actorId: this.options.operatorActorId, label: "@operator" }],
        ...(payload.speechText?.trim() ? { speech: { text: payload.speechText.trim() } } : {}),
        audience: {
          reason: conversation.kind === "direct" ? "direct_message" : "mention",
          ...(notifyTargets.length > 0 ? { notify: notifyTargets } : {}),
        },
        visibility: this.options.messageVisibilityForConversation(conversation),
        policy: "durable",
        createdAt,
        metadata: {
          ...(payload.messageMetadata ?? {}),
          ...(payload.task && payload.requestId ? { requestId: payload.requestId, requestIntent: payload.task.fyi ? "tell" : "consult" } : {}),
          ...(labels.length ? { labels } : {}),
          ...(operatorSignal
            ? { operatorSignal, operatorSignalId: messageId }
            : {}),
          ...(payload.task?.decision && !payload.task.fyi
            ? { decisionCard: bindDecisionCard(payload.task.decision, messageId, payload.decisionImages ?? []) }
            : {}),
          relayChannel: deliveryChannel || (conversation.kind === "direct" ? "dm" : "shared"),
          relayTarget: this.options.operatorActorId,
          relayTargetIds: notifyTargets,
          relayMessageId: messageId,
          returnAddress: this.options.buildBrokerReturnAddressForActor(snapshot, requesterId, {
            conversationId: conversation.id,
            replyToMessageId: messageId,
            sessionId: replyToSessionId,
          }),
        },
      };
      let flight: FlightRecord | undefined;
      const operatorAcceptance: DeliveryAcceptanceEnvelope = {
        version: 1, requesterId, requestId,
        response: { kind: "delivery", accepted: true, routeKind, conversation, targetAgentId: this.options.operatorActorId },
        receiptInput: { requestId, routeKind, requesterId, requesterNodeId, targetAgentId: this.options.operatorActorId,
          targetLabel: "@operator", conversationId: conversation.id, messageId },
      };
      if (payload.task && !payload.task.fyi) {
        const work = await (this.options.prepareDeliveryWorkItemIfNeeded ?? this.options.recordDeliveryWorkItemIfNeeded)({
          payload, requestId, requesterId, targetAgentId: this.options.operatorActorId, conversationId: conversation.id, createdAt });
        const invocation: InvocationRequest = {
          origin: { source: "unknown" },
          traceparent: payload.traceparent,
          id: deliveryRequestInvocationId(requesterId, requestId), requestId, requesterId, requesterNodeId,
          targetAgentId: this.options.operatorActorId, targetNodeId: this.options.nodeId, action: "consult", task: payload.body,
          conversationId: conversation.id, messageId, ensureAwake: false, stream: false, createdAt,
          collaborationRecordId: work.collaborationRecordId,
          metadata: { ...payload.invocationMetadata, taskVersion: 1, humanOwned: true, taskHomeNodeId: this.options.nodeId,
            ...(payload.task.defaultAction ? { operatorAnswerDeadline: createdAt + (payload.task.window ?? 1800) * 1000 } : {}),
            defaultAction: payload.task.defaultAction, options: payload.task.options, permission: payload.task.permission,
            because: payload.task.because, notificationPolicy: taskNotificationPolicy(payload.task),
            ...(payload.task.subject ? { subject: payload.task.subject } : {}),
            replyToSessionId, replyMode: payload.invocationMetadata?.replyMode ?? "notify" },
        };
        message.metadata = { ...message.metadata, scoutAcceptance: operatorAcceptance };
        flight = await this.acceptInvocation(invocation, message, payload, work.pendingCreation);
      } else await this.postMessage(message, payload);
      if (operatorSignal) {
        // A need and a consult (an ask with a default) get a question record,
        // which holds their decision card. An FYI waits on nobody.
        if (operatorSignal.kind !== "notify") await this.options.recordOperatorNeed?.(message, operatorSignal);
        const requesterAgent = snapshot.agents[requesterId];
        const requesterActor = snapshot.actors[requesterId];
        const requesterEndpoint = Object.values(snapshot.endpoints)
          .find((endpoint) => endpoint.agentId === requesterId && (endpoint.projectRoot || endpoint.cwd));
        const requesterProjectRoot = requesterEndpoint?.projectRoot ?? requesterEndpoint?.cwd;
        this.options.queueOperatorSignal({
          signal: operatorSignal,
          messageId,
          conversationId: conversation.id,
          requesterId,
          requesterNodeId,
          body: message.body,
          // The name the operator sees in the app first: a handle may be a raw session id.
          requesterName: [this.options.brokerActorDisplayName(snapshot, requesterId)]
            .find((name) => name && name !== requesterId)
            ?? requesterAgent?.handle
            ?? requesterActor?.handle
            ?? requesterId,
          ...(requesterProjectRoot ? { projectRoot: requesterProjectRoot } : {}),
          createdAt,
        });
      }
      throwIfAborted(options.signal);
      if (flight) return acceptedDeliveryResponse(message, operatorAcceptance, flight);
      return {
        kind: "delivery",
        accepted: true,
        routeKind,
        receipt: buildDeliveryReceipt({
          requestId,
          routeKind,
          requesterId,
          requesterNodeId,
          targetAgentId: this.options.operatorActorId,
          targetLabel: "@operator",
          conversationId: conversation.id,
          messageId,
        }),
        conversation,
        message,
        ...(flight ? { flight } : {}),
        targetAgentId: this.options.operatorActorId,
      };
    }

    if (isLocalScoutProductTarget) {
      // An unassigned Scout target only *fails* when the caller is blocked on a
      // reply nobody is going to write. A `tell` is fire-and-forget: the message
      // lands durably in the Scout thread and the next operator session to
      // attach reads it, so it stays an accepted delivery and carries none of
      // the failure lifecycle metadata.
      const expectsReply = payload.intent === "consult";
      await this.options.ensureBrokerActorForDelivery(requesterId);
      await this.options.ensureBrokerActorForDelivery(SCOUT_DISPATCHER_AGENT_ID);
      const conversation = await this.options.ensureBrokerDeliveryConversation({
        requesterId,
        targetAgentId: SCOUT_DISPATCHER_AGENT_ID,
        channel: deliveryChannel,
      });
      const snapshot = this.options.runtimeSnapshot();
      const messageId = payload.requestId ? deliveryRequestMessageId(requesterId, payload.requestId) : this.options.createId("msg");
      const routeKind = this.options.brokerRouteKind(conversation);
      const detail = `${this.options.titleCaseName(requesterId)} sent a ${
        expectsReply ? "request" : "message"
      } to Scout, but no operator session accepted it.`;
      const rejection = expectsReply
        ? (await this.options.recordScoutDispatch(
          buildDispatchEnvelope(
            {
              kind: "unknown",
              label: askedLabel || "Scout",
              detail,
            },
            askedLabel || "Scout",
            this.options.nodeId,
            snapshot,
            { homeEndpointFor: this.options.homeEndpointForAgent },
          ),
          { requesterId, request: dispatchRequest(payload) },
        )).record
        : null;
      throwIfAborted(options.signal);
      const message: MessageRecord = {
        id: messageId,
        conversationId: conversation.id,
        actorId: requesterId,
        originNodeId: requesterNodeId,
        class: conversation.kind === "system" ? "system" : "agent",
        body: payload.body.trim(),
      ...(attachments ? { attachments } : {}),
        ...(payload.replyToMessageId?.trim() ? { replyToMessageId: payload.replyToMessageId.trim() } : {}),
        mentions: [{ actorId: SCOUT_DISPATCHER_AGENT_ID, label: "@scout" }],
        ...(payload.speechText?.trim() ? { speech: { text: payload.speechText.trim() } } : {}),
        audience: {
          notify: [],
          reason: conversation.kind === "direct" ? "direct_message" : "mention",
        },
        visibility: this.options.messageVisibilityForConversation(conversation),
        policy: "durable",
        createdAt,
        metadata: {
          ...(payload.messageMetadata ?? {}),
          ...(payload.task && payload.requestId ? { requestId: payload.requestId, requestIntent: payload.task.fyi ? "tell" : "consult" } : {}),
          ...(labels.length ? { labels } : {}),
          requestId,
          ...(rejection
            ? {
              dispatchId: rejection.id,
              replyExpectation: "required",
              routingState: "failed",
            }
            : {}),
          relayChannel: deliveryChannel || (conversation.kind === "direct" ? "dm" : "shared"),
          relayTarget: SCOUT_DISPATCHER_AGENT_ID,
          relayTargetIds: [SCOUT_DISPATCHER_AGENT_ID],
          relayMessageId: messageId,
          returnAddress: this.options.buildBrokerReturnAddressForActor(snapshot, requesterId, {
            conversationId: conversation.id,
            replyToMessageId: messageId,
            sessionId: replyToSessionId,
          }),
        },
      };
      await this.postMessage(message, payload);
      throwIfAborted(options.signal);
      this.options.queueOperatorDeliveryIssue({
        kind: "unassigned_scout",
        requestId,
        requesterId,
        requesterNodeId,
        targetLabel: askedLabel || "Scout",
        detail,
        // Only mirror a failure back into the thread when the delivery actually
        // failed; an accepted `tell` would otherwise be contradicted in place.
        ...(rejection
          ? { originConversationId: conversation.id, originMessageId: messageId }
          : {}),
      });
      if (rejection) {
        return {
          kind: "rejected",
          accepted: false,
          reason: "unknown_target",
          rejection,
          remediation: remediationForDispatch(rejection),
        };
      }
      return {
        kind: "delivery",
        accepted: true,
        routeKind,
        receipt: buildDeliveryReceipt({
          requestId,
          routeKind,
          requesterId,
          requesterNodeId,
          targetAgentId: SCOUT_DISPATCHER_AGENT_ID,
          targetLabel: "Scout",
          conversationId: conversation.id,
          messageId,
        }),
        conversation,
        message,
        targetAgentId: SCOUT_DISPATCHER_AGENT_ID,
      };
    }

    if (deliveryChannel && (typedChannelTarget || !hasAgentTarget) && payload.intent === "tell") {
      await this.options.ensureBrokerActorForDelivery(requesterId);
      const conversation = await this.options.ensureBrokerDeliveryConversation({
        requesterId,
        channel: deliveryChannel,
      });
      const snapshot = this.options.runtimeSnapshot();
      const messageId = payload.requestId ? deliveryRequestMessageId(requesterId, payload.requestId) : this.options.createId("msg");
      const routeKind = this.options.brokerRouteKind(conversation);
      const notifyTargets = conversation.kind === "direct"
        ? []
        : this.options.onlineConversationNotifyTargets(conversation, requesterId);
      const message: MessageRecord = {
        id: messageId,
        conversationId: conversation.id,
        actorId: requesterId,
        originNodeId: requesterNodeId,
        class: conversation.kind === "system" ? "system" : "agent",
        body: payload.body.trim(),
      ...(attachments ? { attachments } : {}),
        ...(payload.replyToMessageId?.trim() ? { replyToMessageId: payload.replyToMessageId.trim() } : {}),
        ...(payload.speechText?.trim() ? { speech: { text: payload.speechText.trim() } } : {}),
        audience: {
          reason: conversation.kind === "direct" ? "direct_message" : "conversation_visibility",
          ...(notifyTargets.length > 0 ? { notify: notifyTargets } : {}),
        },
        visibility: this.options.messageVisibilityForConversation(conversation),
        policy: "durable",
        createdAt,
        metadata: {
          ...sessionSenderMetadata(snapshot, requesterId, requesterNodeId, payload.messageMetadata),
          ...(payload.task && payload.requestId ? { requestId: payload.requestId, requestIntent: payload.task.fyi ? "tell" : "consult" } : {}),
          ...(labels.length ? { labels } : {}),
          relayChannel: deliveryChannel,
          relayMessageId: messageId,
          returnAddress: this.options.buildBrokerReturnAddressForActor(snapshot, requesterId, {
            conversationId: conversation.id,
            replyToMessageId: messageId,
            sessionId: replyToSessionId,
          }),
        },
      };
      await this.postMessage(message, payload);
      throwIfAborted(options.signal);
      return {
        kind: "delivery",
        accepted: true,
        routeKind,
        receipt: buildDeliveryReceipt({
          requestId,
          routeKind,
          requesterId,
          requesterNodeId,
          targetLabel: deliveryChannel,
          conversationId: conversation.id,
          messageId,
        }),
        conversation,
        message,
      };
    }

    const projectPath = projectPathRouteTarget(payload);
    const projectHost = projectHostRouteTarget(payload);
    const projectEnvironment = projectEnvironmentRouteTarget(payload);
    const validRuntimeProfileRoute = payload.target?.kind !== "runtime_profile"
      || Boolean(executionForBrokerRuntimeProfile({
        profileId: payload.target.profile,
        reasoningEffort: payload.target.reasoningEffort,
      }));
    const isSandboxAsk = Boolean(
      (execution?.sandbox
        && (execution.sandbox.profile !== "none" || execution.sandbox.require !== undefined))
      || execution?.placement === "sandboxed",
    );
    const isFreshSandboxProjectAsk =
      isSandboxAsk
      && !projectHost
      && Boolean(projectPath)
      && validRuntimeProfileRoute
      && payload.intent === "consult"
      && !payload.targetAgentId?.trim()
      && !requestedTargetSessionId;
    const shouldCreateCardlessProjectSession =
      Boolean(projectPath)
      && validRuntimeProfileRoute
      && (!isSandboxAsk || Boolean(projectHost))
      && payload.intent === "consult"
      && !payload.targetAgentId?.trim()
      && !requestedTargetSessionId
      && ((execution?.session ?? "new") === "new" || execution?.session === "fork")
      && Boolean(this.options.createCardlessProjectSession);
    if (reviewGuard && !shouldCreateCardlessProjectSession) {
      throw new RetryablePreEffectFailure("A Board review requires a fresh local native session.");
    }
    if (deferFreshCardlessCompletion && !shouldCreateCardlessProjectSession) {
      throw new Error("completion_route_unsupported: use a stable requestId and an exact existing local agent id or session");
    }
    if (projectHost && !shouldCreateCardlessProjectSession) {
      throw new Error(
        `--on ${projectHost} starts a fresh session in ${projectPath}; it cannot continue or target an existing session or agent. `
        + "Drop --to/--session to start fresh there, or address the existing session as sess.<token>@<host>.",
      );
    }
    reviewGuard?.();
    let authorizedSandboxProjectRoot: string | undefined;
    let resolved: Awaited<ReturnType<BrokerDeliveryAcceptanceServiceOptions["resolveBrokerDeliveryTargetWithImplicitProjectAgent"]>>;
    if (options.handoffActorId) {
      const pinned = resolveHandoffTarget(this.options.runtimeSnapshot(), this.options.nodeId, options.handoffActorId, payload.target);
      if (!pinned) throw new RetryablePreEffectFailure("The handoff recipient is no longer available on this runtime.");
      resolved = pinned;
    } else if (isFreshSandboxProjectAsk) {
      if (!this.options.upsertSessionInputActor) {
        throw new Error("sandbox_project_target_unsupported: broker cannot persist a fresh sandbox project target.");
      }
      const canonicalRoot = existsSync(projectPath!) ? realpathSync(projectPath!) : "";
      if (!canonicalRoot || !statSync(canonicalRoot).isDirectory()) {
        throw new Error(`Sandbox project directory does not exist: ${projectPath}`);
      }
      authorizedSandboxProjectRoot = canonicalRoot;
      const rootHash = createHash("sha256").update(canonicalRoot).digest("hex").slice(0, 12);
      const sandboxActorId = `sbx.project.${rootHash}`;
      const projectLabel = basename(canonicalRoot) || "sandbox";
      // Keep the shared project actor's sandbox policy immutable and profile-agnostic
      // so concurrent asks for the same checkout never overwrite each other's chosen
      // profile; each ask binds its selected profile strictly on its own invocation.
      const immutableProjectSandboxPolicy = {
        require: { boundary: ["container", "vm", "remote_vm"] as const },
      };
      // Persist a durable, local, sandbox-only actor before accepting the invocation so
      // BrokerInvocationDispatchService resolves the target cleanly even across restarts.
      await this.options.upsertSessionInputActor({
        id: sandboxActorId,
        kind: "agent",
        displayName: `${projectLabel} (sandbox)`,
        labels: ["sandbox"],
        metadata: {
          source: "broker-sandbox-project",
          sandboxTarget: true,
          projectRoot: canonicalRoot,
          nodeId: this.options.nodeId,
          sandbox: immutableProjectSandboxPolicy,
        },
      });
      const syntheticAgent: AgentDefinition = {
        id: sandboxActorId,
        kind: "agent",
        definitionId: sandboxActorId,
        displayName: `${projectLabel} (sandbox)`,
        authorityNodeId: this.options.nodeId,
        agentClass: "general",
        capabilities: ["invoke", "execute"],
        wakePolicy: "on_demand",
        homeNodeId: this.options.nodeId,
        advertiseScope: "local",
        metadata: {
          sandboxTarget: true,
          projectRoot: canonicalRoot,
          sandbox: immutableProjectSandboxPolicy,
        },
      };
      resolved = {
        kind: "resolved",
        agent: syntheticAgent,
        label: syntheticAgent.displayName,
        source: "project_sandbox",
      } as unknown as typeof resolved;
    } else {
      resolved = shouldCreateCardlessProjectSession
        ? await this.options.createCardlessProjectSession!({
            projectPath: projectPath!,
            // Explicitly name this node to prevent the project resolver from
            // falling back to a mesh peer if the local directory disappears.
            ...(reviewGuard || deferFreshCardlessCompletion || payload.runContract || (skillSelector && !projectHost) ? { host: this.options.nodeId } : projectHost ? { host: projectHost } : {}),
            ...(projectEnvironment ? { environment: projectEnvironment } : {}),
            ...(payload.target?.kind === "runtime_profile" ? { profile: payload.target.profile } : {}),
            execution,
            projectAgent: payload.projectAgent,
            ...(askWorkspaceFromPayload(payload) === "new_worktree" ? { workspace: "new_worktree" as const } : {}),
            ...(crewRoleFromPayload(payload) ? { crewRole: crewRoleFromPayload(payload) } : {}),
            ...(isWatchPassRequest(payload) ? { readOnly: true } : {}),
            requesterId,
            createdAt,
          })
        : await this.options.resolveBrokerDeliveryTargetWithImplicitProjectAgent({
            ...payload,
            execution,
          }, {
            requesterId,
            currentDirectory: payload.caller?.currentDirectory?.trim() || projectPath,
            projectPath,
            reason: "project delivery target",
          });
    }
    throwIfAborted(options.signal);

    if (pendingAgentThread && unthreadedPayload && resolved.kind !== "resolved" && resolved.kind !== "resolved_session") {
      // A new thread whose fork could not be made goes to the agent's main
      // session, as if threading were off, and says so in the DM. Nothing of
      // the thread has been written yet.
      const detail = "detail" in resolved && typeof resolved.detail === "string" ? resolved.detail : resolved.kind;
      const reason = `could not fork ${pendingAgentThread.agentId}'s session for a new thread (${detail}); sent to its main session instead`;
      this.options.warn?.(`[openscout-runtime] agent thread not opened: ${reason}`);
      const fallback: ScoutDeliverRequest = {
        ...unthreadedPayload,
        messageMetadata: { ...unthreadedPayload.messageMetadata, agentThreadSkipped: reason },
      };
      Object.defineProperty(fallback, skipAgentThreadPlanning, { value: reason });
      return this.acceptCommand(fallback, options);
    }

    if (resolved.kind !== "resolved" && resolved.kind !== "resolved_session") {
      const { record } = await this.options.recordScoutDispatch(
        buildDispatchEnvelope(
          resolved,
          askedLabel,
          this.options.nodeId,
          this.options.runtimeSnapshot(),
          { homeEndpointFor: this.options.homeEndpointForAgent },
        ),
        {
          requesterId,
          request: dispatchRequest(payload),
        },
      );
      throwIfAborted(options.signal);
      this.options.queueOperatorDeliveryIssue({
        kind: "rejected",
        requestId,
        requesterId,
        requesterNodeId,
        targetLabel: askedLabel || "Scout",
        detail: `Scout could not route ${askedLabel || "the requested target"} from ${this.options.titleCaseName(requesterId)}: ${record.detail}`,
      });
      return {
        kind: "rejected",
        accepted: false,
        reason: resolved.kind === "ambiguous"
          ? "ambiguous_target"
          : resolved.kind === "unknown"
          ? "unknown_target"
          : askedLabel.trim().length > 0
          ? "invalid_target"
          : "missing_target",
        rejection: record,
        remediation: remediationForDispatch(record),
      };
    }

    // SCO-070: a cardless session resolves to an endpoint, not an agent card.
    // Read identity/label off `target`; branch availability on endpoint state.
    const target = resolved.kind === "resolved"
      ? {
          actorId: resolved.agent.id,
          label: this.options.brokerTargetLabel(resolved.agent),
          endpoint: undefined as AgentEndpoint | undefined,
        }
      : {
          actorId: resolved.session.actorId,
          label: resolved.session.label,
          endpoint: resolved.session.endpoint as AgentEndpoint | undefined,
        };
    if (payload.runContract) {
      if (payload.runContract.writer.ownerId && payload.runContract.writer.ownerId !== target.actorId) {
        throw new RetryablePreEffectFailure("runContract writer.ownerId must match the resolved target");
      }
      const node = target.endpoint?.nodeId ?? (resolved.kind === "resolved" ? resolved.agent.authorityNodeId : undefined)
        ?? this.options.homeEndpointForAgent(this.options.runtimeSnapshot(), target.actorId)?.nodeId;
      if (node && node !== this.options.nodeId) throw new Error("runContract requires a local writer");
    }
    if (reviewGuard && (!target.endpoint || target.endpoint.nodeId !== this.options.nodeId || isExternalSessionEndpoint(target.endpoint))) {
      throw new Error("A Board review requires a local native session that can read its pinned source file.");
    }
    if (deferFreshCardlessCompletion) {
      if (!isExplicitCompletionEndpointSupported(target.endpoint, this.options.nodeId)) {
        throw new Error("completion_route_unsupported: use a stable requestId and an exact existing local agent id or session");
      }
      completionEndpointId = target.endpoint.id;
    }
    if (payload.task) {
      const snapshot = this.options.runtimeSnapshot();
      const endpoint = target.endpoint ?? this.options.homeEndpointForAgent(snapshot, target.actorId);
      const peer = endpoint && snapshot.nodes[endpoint.nodeId];
      if (endpoint && endpoint.nodeId !== this.options.nodeId && !peer?.capabilities?.includes(SCOUT_TASKS_CAPABILITY))
        throw new Error(`target runtime requires ${SCOUT_TASKS_CAPABILITY}; upgrade it before dispatch`);
      if (skillSelector) {
        // Match the node that plans the invocation. A card's preferred endpoint
        // can differ from its authority, while an exact session has its own node.
        skillNodeId = resolved.kind === "resolved" ? resolved.agent.authorityNodeId ?? endpoint?.nodeId : endpoint?.nodeId;
        if (!skillNodeId) throw new Error("Cannot locate the skill without a target machine. Specify a project or an exact session.");
        if (!selectedSkill || !shouldCreateCardlessProjectSession) {
          selectedSkill = await lookupSkill(skillNodeId === this.options.nodeId ? undefined : skillNodeId);
        }
        const reference = { skill: selectedSkill.name, skillPath: selectedSkill.path };
        payload = { ...payload, messageMetadata: { ...payload.messageMetadata, ...reference }, invocationMetadata: { ...payload.invocationMetadata, ...reference } };
      }
    }
    const aliasResolution = resolved.aliasResolution;
    const sessionFork = resolved.kind === "resolved_session" ? resolved.sessionFork : undefined;
    const receiptSessionId = sessionFork?.sessionId
      ?? requestedTargetSessionId
      ?? (aliasResolution?.target.kind === "session" ? aliasResolution.target.sessionId : undefined)
      ?? (resolved.kind === "resolved_session" ? resolved.session.sessionId : undefined);

    // SCO-098: a resolved session endpoint is never refused for being
    // offline right now. The resolver already dropped terminal/stale
    // endpoints, so "unavailable" here means the harness exited — exactly the
    // store-and-forward case: record the message, dispatch, and let the
    // invocation path wake the session or park the flight as
    // queued_until_online until an attach/retry trigger delivers it.
    const unavailable = resolved.kind === "resolved" && !isFreshSandboxProjectAsk
      ? this.options.describeUnavailableDeliveryTarget(
          this.options.runtimeSnapshot(),
          resolved.agent,
          requestedTargetSessionId,
        )
      : null;
    if (unavailable) {
      const targetLabel = askedLabel || target.label;
      const { record } = await this.options.recordScoutDispatch(
        this.options.buildUnavailableDispatchEnvelope(targetLabel, unavailable),
        {
          requesterId,
          request: dispatchRequest(payload),
        },
      );
      throwIfAborted(options.signal);
      this.options.queueOperatorDeliveryIssue({
        kind: "unavailable",
        requestId,
        requesterId,
        requesterNodeId,
        targetLabel,
        detail: `Scout could not reach ${targetLabel} for ${this.options.titleCaseName(requesterId)}: ${record.detail}`,
      });
      return {
        kind: "question",
        accepted: false,
        question: record,
        remediation: remediationForDispatch(record),
      };
    }

    if (pendingAgentThread && this.options.agentThreads) {
      payload = (await commitAgentThread(pendingAgentThread, payload, requesterId, this.options.agentThreads)).payload;
    }
    if (archivedThreadToReopen && this.options.agentThreads) {
      if (this.options.agentThreads.reopenThread) {
        // From the latest stored record, so nothing written since planning is lost.
        await this.options.agentThreads.reopenThread(archivedThreadToReopen.id);
      } else {
        const metadata = { ...archivedThreadToReopen.metadata };
        delete metadata[THREAD_ARCHIVED_AT_METADATA_KEY];
        await this.options.agentThreads.upsertConversation({ ...archivedThreadToReopen, metadata });
      }
    }
    await this.options.ensureBrokerActorForDelivery(requesterId);
    const conversation = await this.options.ensureBrokerDeliveryConversation({
      requesterId,
      targetAgentId: target.actorId,
      channel: deliveryChannel,
    });
    if ((payload.completion || payload.relation) && conversation.authorityNodeId !== this.options.nodeId) {
      throw new Error("completion_remote_conversation_unsupported");
    }

    const workResolution = payload.intent === "consult"
      ? await (this.options.prepareDeliveryWorkItemIfNeeded ?? this.options.recordDeliveryWorkItemIfNeeded)({
          payload: aliasResolution && payload.workItem
            ? {
                ...payload,
                workItem: {
                  ...payload.workItem,
                  metadata: {
                    ...(payload.workItem.metadata ?? {}),
                    aliasResolution,
                  },
                },
              }
            : payload,
          requestId,
          requesterId,
          targetAgentId: target.actorId,
          conversationId: conversation.id,
          createdAt,
        })
      : this.options.deliveryWorkItemResolutionForTell(payload);
    throwIfAborted(options.signal);
    const workRecord = workResolution.record;
    if (payload.runContract && (workRecord?.kind !== "work_item" || !workRecord.runContract)) {
      throw new Error("Contracted work could not be created; check for a conflicting work id");
    }
    const collaborationRecordId = workResolution.collaborationRecordId;
    const snapshot = this.options.runtimeSnapshot();
    // A routing-recoverable mobile message is already durable in this direct
    // conversation. Once its target becomes available, reuse that record and
    // attach the invocation instead of posting a duplicate bubble.
    const reusableMessage = existingMessage?.conversationId === conversation.id
      ? existingMessage
      : undefined;
    const messageId = reusableMessage?.id ?? (payload.requestId ? deliveryRequestMessageId(requesterId, payload.requestId) : this.options.createId("msg"));
    const targetLabel = target.label;
    const routeKind = this.options.brokerRouteKind(conversation);
    const message: MessageRecord = {
      ...(reusableMessage ?? {}),
      id: messageId,
      conversationId: conversation.id,
      actorId: requesterId,
      originNodeId: requesterNodeId,
      class: conversation.kind === "system" ? "system" : "agent",
      body: payload.body.trim(),
      ...(attachments ? { attachments } : {}),
      ...(payload.replyToMessageId?.trim() ? { replyToMessageId: payload.replyToMessageId.trim() } : {}),
      mentions: [{ actorId: target.actorId, label: targetLabel }],
      ...(payload.speechText?.trim() ? { speech: { text: payload.speechText.trim() } } : {}),
      audience: {
        notify: [target.actorId],
        reason: conversation.kind === "direct" ? "direct_message" : "mention",
      },
      visibility: this.options.messageVisibilityForConversation(conversation),
      policy: "durable",
      createdAt: reusableMessage?.createdAt ?? createdAt,
      metadata: {
        ...(reusableMessage?.metadata ?? {}),
        ...(conversation.kind === "channel"
          ? sessionSenderMetadata(snapshot, requesterId, requesterNodeId, payload.messageMetadata)
          : payload.messageMetadata),
        deliveryRequestId: requestId,
        ...(payload.requestId ? { requestId: payload.requestId, requestIntent: payload.intent } : {}),
        ...(labels.length ? { labels } : {}),
        ...(receiptSessionId ? { targetSessionId: receiptSessionId } : {}),
        ...(aliasResolution ? { aliasResolution } : {}),
        requesterDisplayName: this.options.brokerActorDisplayName(snapshot, requesterId),
        targetDisplayName: this.options.brokerActorDisplayName(snapshot, target.actorId),
        relayChannel: deliveryChannel || (conversation.kind === "direct" ? "dm" : "shared"),
        relayTarget: target.actorId,
        relayTargetIds: [target.actorId],
        relayMessageId: messageId,
        ...(collaborationRecordId ? { collaborationRecordId, workId: collaborationRecordId } : {}),
        returnAddress: this.options.buildBrokerReturnAddressForActor(snapshot, requesterId, {
          conversationId: conversation.id,
          replyToMessageId: messageId,
          sessionId: replyToSessionId,
        }),
      },
    };
    const postAttentionPointer = async () => { if (deliveryChannel) {
      await this.postChannelAttentionPointerBestEffort({
        requesterId,
        requesterNodeId,
        targetAgentId: target.actorId,
        targetLabel,
        channel: deliveryChannel,
        intent: payload.intent,
        conversation,
        message,
        createdAt,
        replyToSessionId,
        collaborationRecordId,
      });
    }
    if (agentThreadSkipped) await this.postAgentThreadSkippedNote(agentThreadSkipped, conversation, message, target.actorId);
    };

    const shouldDispatchTargetTurn =
      payload.intent === "consult"
      || (payload.intent === "tell"
        // An agent thread stands in for its DM, so a tell there wakes the fork.
        && (conversation.kind === "direct"
          || (conversation.kind === "thread" && readAgentThreadPin(conversation.metadata) !== undefined))
        && payload.ensureAwake !== false);

    if (!shouldDispatchTargetTurn) {
      throwIfAborted(options.signal);
      await this.postMessage(message, payload);
      await postAttentionPointer();
      const receipt = buildDeliveryReceipt({
        requestId,
        routeKind,
        requesterId,
        requesterNodeId,
        targetAgentId: target.actorId,
        targetSessionId: receiptSessionId,
        targetSessionAddress: runtimeSessionAddressForSessionId(this.options.runtimeSnapshot(), receiptSessionId) ?? undefined,
        targetLabel,
        aliasResolution,
        conversationId: conversation.id,
        ...(conversation.kind === "thread" && conversation.parentConversationId
          ? { parentConversationId: conversation.parentConversationId }
          : {}),
        messageId,
        executionResolution,
      });
      return {
        kind: "delivery",
        accepted: true,
        routeKind,
        receipt,
        conversation,
        message,
        targetAgentId: target.actorId,
        ...(receiptSessionId ? { targetSessionId: receiptSessionId } : {}),
        ...(aliasResolution ? { aliasResolution } : {}),
        ...(workRecord?.kind === "work_item" ? { workItem: workRecord } : {}),
      };
    }

    // A managed Claude terminal can yield at an interim turn boundary (for
    // example, while background work is running). Only a task reply may
    // finish a local structured ask to that session.
    const managedClaudeEndpoint = target.endpoint;
    const needsTaskReply = payload.task && payload.intent === "consult"
      && requesterNodeId === this.options.nodeId && conversation.authorityNodeId === this.options.nodeId
      && managedClaudeEndpoint?.nodeId === this.options.nodeId
      && managedClaudeEndpoint.harness === "claude" && managedClaudeEndpoint.transport === "tmux"
      && managedClaudeEndpoint.metadata?.cardless === true
      && !isExternalSessionEndpoint(managedClaudeEndpoint) && !sessionFork
      && execution?.session !== "fork";
    const completion = payload.completion ?? (needsTaskReply ? { mode: "explicit" as const } : undefined);
    if (needsTaskReply && !completionEndpointId) completionEndpointId = managedClaudeEndpoint.id;

    const {
      brokerAuthorizedProjectRoot: _strippedAuthorizedRoot,
      ...safePayloadInvocationMetadata
    } = stripClientApprovalMetadata((payload.invocationMetadata ?? {}) as Record<string, unknown>);
    const invocationMetadata = {
      ...(typeof payload.messageMetadata?.source === "string" && safePayloadInvocationMetadata.source === undefined
        ? { source: payload.messageMetadata.source }
        : {}),
      ...safePayloadInvocationMetadata,
      ...(payload.requestId ? { requestId: payload.requestId } : {}),
      ...(receiptSessionId ? { targetSessionId: receiptSessionId } : {}),
      ...(aliasResolution ? { aliasResolution } : {}),
      ...(payload.intent === "tell" && safePayloadInvocationMetadata.sourceIntent === undefined
        ? { sourceIntent: "direct_message" }
        : {}),
    };
    const baseInvocationExecution = execution ?? {};
    // A cardless spawn may normalize the requested harness (e.g. grok runs as
    // grok-acp). The invocation must ask for the harness the spawned endpoint
    // actually runs, or endpoint filtering never matches and the ask parks.
    const spawnedHarness = shouldCreateCardlessProjectSession ? target.endpoint?.harness : undefined;
    const invocationExecution = {
      ...baseInvocationExecution,
      ...(spawnedHarness && baseInvocationExecution.harness && spawnedHarness !== baseInvocationExecution.harness
        ? { harness: spawnedHarness }
        : {}),
      ...(receiptSessionId
        ? { session: "existing" as const, targetSessionId: receiptSessionId }
        : baseInvocationExecution.session
        ? {}
        : { session: "new" as const }),
    };
    const invocation: InvocationRequest = {
      origin: { source: "unknown" },
      traceparent: payload.traceparent,
      id: payload.requestId ? deliveryRequestInvocationId(requesterId, payload.requestId) : this.options.createId("inv"),
      ...(payload.requestId ? { requestId: payload.requestId } : {}),
      requesterId,
      requesterNodeId,
      targetAgentId: target.actorId,
      ...((completion || payload.relation || options.handoffActorId) ? { targetNodeId: this.options.nodeId } : skillNodeId ? { targetNodeId: skillNodeId } : {}),
      action: payload.intent === "tell" ? "wake" : "consult",
      task: (selectedSkill ? skillBrief(selectedSkill, payload.body) : payload.body.trim())
        + (workRecord?.kind === "work_item" && workRecord.runContract ? "\n\n" + contractBrief(workRecord) : ""),
      ...(collaborationRecordId ? { collaborationRecordId } : {}),
      conversationId: conversation.id,
      messageId,
      ...(Object.keys(invocationExecution).length > 0 ? { execution: invocationExecution } : {}),
      executionResolution,
      ensureAwake: payload.ensureAwake ?? true,
      stream: false,
      createdAt,
      ...(labels.length ? { labels } : {}),
      // The asker's reason rides to the worker: invocation context is part
      // of the prompt every harness adapter builds.
      ...(payload.task?.because ? { context: { because: payload.task.because } } : {}),
      metadata: {
        ...invocationMetadata,
        ...(authorizedSandboxProjectRoot ? { brokerAuthorizedProjectRoot: authorizedSandboxProjectRoot } : {}),
        ...(payload.task ? { taskVersion: 1, taskHomeNodeId: this.options.nodeId } : {}),
        // notify on a task ask: the operator wants to hear when it is done (Ready).
        ...(payload.task?.notify && !payload.task.operator && !payload.task.fyi
          ? { [TASK_READY_NOTIFY_KEY]: { on: true, byId: requesterId, at: createdAt } } : {}),
        ...(payload.task?.because ? { because: payload.task.because } : {}),
        ...(payload.task?.callback ? { callback: payload.task.callback } : {}),
        ...(requesterSessionId ? { requesterSessionId } : {}),
        ...(replyToSessionId ? { replyToSessionId } : {}),
        completion,
        completionRelation: payload.relation,
        completionLocalNodeId: completion || payload.relation ? this.options.nodeId : undefined,
        completionEndpointId,
        ...(labels.length ? { labels } : {}),
        ...(receiptSessionId ? { targetSessionId: receiptSessionId } : {}),
        ...(aliasResolution ? { aliasResolution } : {}),
        requesterDisplayName: this.options.brokerActorDisplayName(snapshot, requesterId),
        targetDisplayName: this.options.brokerActorDisplayName(snapshot, target.actorId),
        relayChannel: deliveryChannel || (conversation.kind === "direct" ? "dm" : "shared"),
        relayTarget: target.actorId,
        ...(collaborationRecordId ? { collaborationRecordId, workId: collaborationRecordId } : {}),
        returnAddress: this.options.buildBrokerReturnAddressForActor(snapshot, requesterId, {
          conversationId: conversation.id,
          replyToMessageId: messageId,
          sessionId: replyToSessionId,
        }),
      },
    };
    const sessionAlias = sessionActorAlias(snapshot, target.actorId) ?? undefined;
    const acceptance: DeliveryAcceptanceEnvelope = {
      version: 1, requesterId, requestId,
      response: {
        kind: "delivery", accepted: true, routeKind, conversation, targetAgentId: target.actorId,
        ...(receiptSessionId ? { targetSessionId: receiptSessionId } : {}),
        ...(aliasResolution ? { aliasResolution } : {}),
        ...(sessionAlias ? { sessionAlias } : {}),
        ...(workRecord?.kind === "work_item" ? { workItem: workRecord } : {}),
      },
      receiptInput: {
        requestId, routeKind, requesterId, requesterNodeId, targetAgentId: target.actorId,
        targetSessionId: receiptSessionId,
        targetSessionAddress: runtimeSessionAddressForSessionId(this.options.runtimeSnapshot(), receiptSessionId) ?? undefined,
        targetLabel, sessionAlias, conversationId: conversation.id, messageId, aliasResolution, executionResolution,
        ...(conversation.kind === "thread" && conversation.parentConversationId
          ? { parentConversationId: conversation.parentConversationId }
          : {}),
      },
    };
    if (payload.requestId) message.metadata = { ...message.metadata, scoutAcceptance: acceptance };
    // The original receipt and initial flight are recoverable from the same
    // atomic journal frame, even if the process dies before receipt-file save.
    throwIfAborted(options.signal);
    if (reviewGuard) Object.defineProperty(invocation, manualReviewDeliveryGuard, { value: reviewGuard });
    const flight = await this.acceptInvocation(invocation, message, payload, workResolution.pendingCreation);
    if (completion) invocation.metadata = { ...invocation.metadata, completionFlightId: flight.id };
    this.options.dispatchAcceptedInvocation(invocation).catch((error) => {
      this.options.warn?.(`[openscout-runtime] background dispatch failed for invocation ${invocation.id}:`, error);
    });
    void postAttentionPointer();
    return acceptedDeliveryResponse(message, acceptance, flight);
  }

  /**
   * The quiet line a DM gets when threading is on but a message went to the
   * agent's main session, so the operator sees why no thread opened. It wakes
   * no one; a failure to post it does not fail the delivery.
   */
  private async postAgentThreadSkippedNote(
    reason: string,
    conversation: ConversationDefinition,
    message: MessageRecord,
    agentId: string,
  ): Promise<void> {
    try {
      await this.options.postConversationMessage({
        id: `msg-agent-thread-skipped-${message.id}`,
        conversationId: conversation.id,
        actorId: agentId,
        originNodeId: this.options.nodeId,
        class: "status",
        body: `No thread opened: ${reason}.`,
        replyToMessageId: message.id,
        audience: { notify: [], delivery: "none" },
        visibility: "private",
        policy: "durable",
        createdAt: Date.now(),
        metadata: { agentThreadSkipped: { reason, messageId: message.id } },
      });
    } catch (error) {
      this.options.warn?.(`[openscout-runtime] could not post the agent thread note for ${message.id}:`, error);
    }
  }

  private async postMessage(message: MessageRecord, payload: ScoutDeliverRequest): Promise<unknown> {
    if (payload.task?.fyi) {
      const conversation = this.options.runtimeSnapshot().conversations[message.conversationId];
      if (conversation) {
        const routeKind = this.options.brokerRouteKind(conversation);
        const receipt = buildDeliveryReceipt({ requestId: payload.requestId!, routeKind,
          requesterId: message.actorId, requesterNodeId: message.originNodeId!, targetLabel: this.options.metadataStringValue(message.metadata, "relayTarget") ?? "", conversationId: conversation.id, messageId: message.id });
        message.metadata = { ...message.metadata, taskFyiReceipt: { kind: "delivery", accepted: true, routeKind, conversationId: conversation.id, receipt } };
      }
    }
    return this.withImages(message, payload, () => this.options.postConversationMessage(message));
  }
  private async acceptInvocation(invocation: InvocationRequest, message: MessageRecord, payload: ScoutDeliverRequest,
    work: DeliveryWorkItemResolution["pendingCreation"]): Promise<FlightRecord> {
    return this.withImages(message, payload, () => this.options.acceptInvocation(invocation, message, work));
  }
  private withImages<T>(message: MessageRecord, payload: ScoutDeliverRequest, commit: () => Promise<T>): Promise<T> {
    const pictures = message.metadata?.decisionCard ? payload.decisionImages ?? [] : [];
    if (pictures.length) {
      if (!this.options.withTaskImages) throw new Error("decision picture uploads are unavailable");
      return this.options.withTaskImages(message, [
        ...(payload.image ? [{ id: `${message.id}.image`, upload: payload.image }] : []),
        ...pictures.map((upload, index) => ({ id: decisionPictureAttachmentId(message.id, index), upload })),
      ], commit);
    }
    if (payload.image) {
      if (!this.options.withTaskImage) throw new Error("task image uploads are unavailable");
      return this.options.withTaskImage(message, payload.image, commit);
    }
    return commit();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

async function firstMatchingMessage(records: Record<string, MessageRecord>, predicate: (record: MessageRecord) => boolean, selection?: import("./broker-message-records.js").MessageSelection): Promise<MessageRecord | undefined> {
  for await (const record of iterateMessageRecordsAsync(records, { selection })) if (predicate(record)) return record;
  return undefined;
}

/** Before receipt reservation, route resolution, registration, or delivery. */
export function validateTaskDelivery(payload: ScoutDeliverRequest, operatorActorId = "operator"): void {
  const task = payload.task;
  if (!task) return;
  if (task.skill && payload.sessionDelivery) throw new Error("--skill requires a new agent ask, not direct session input");
  if (payload.image) {
    const upload = postWithAttachmentsSchema.shape.attachments.element.parse(payload.image);
    if (!imageMimes.has(upload.mediaType)) throw new Error("task evidence must be an image");
    validateAttachmentBytes(decodeAttachment(upload.data), upload.mediaType);
  }
  if (payload.decisionImages !== undefined) {
    if (!task.decision) throw new Error("decision images need a --decision card");
    if (!Array.isArray(payload.decisionImages) || payload.decisionImages.length > 3) throw new Error("a decision card carries at most 3 pictures");
    for (const image of payload.decisionImages) {
      const upload = postWithAttachmentsSchema.shape.attachments.element.parse(image);
      if (!imageMimes.has(upload.mediaType)) throw new Error("a decision picture must be an image");
      validateAttachmentBytes(decodeAttachment(upload.data), upload.mediaType);
    }
  }
  // The ask client always sends the rendered label of this same ref (`ref:<id>`).
  // That label is the route itself. A different label, agent, session, channel,
  // or project is a second recipient and still fails.
  if ((task.ref || task.continue) && (targetIsNotTaskRef(payload.target) || payload.targetAgentId || payload.targetSessionId || payload.channel || payload.projectAgent || !taskRefSharesItsRoute(payload)))
    throw new Error("--ref and --continue cannot be combined with another recipient route");
  if (task.operator && (!isOperatorDeliveryTarget(payload, operatorActorId)
    || (payload.targetAgentId && payload.targetAgentId !== operatorActorId)
    || (payload.targetLabel && !isOperatorDeliveryTarget({ targetLabel: payload.targetLabel }, operatorActorId))
    || payload.targetSessionId))
    throw new Error("--operator must target the operator, not another recipient route");
  if ((payload.completion || payload.relation) && (task.fyi || task.operator || task.ref || task.continue))
    throw new Error("completion contracts require a new agent task");
  if (task.version !== 1 || !payload.requestId?.trim()) throw new Error("task asks require version 1 and a stable requestId");
  const target = payload.target;
  validateTaskAsk(task, {
    to: !task.operator && !task.ref && !task.continue && target && !["channel", "broadcast", "project_path", "runtime_profile"].includes(target.kind) ? "recipient" : undefined,
    channel: target?.kind === "channel" ? target.channel : payload.channel,
    capability: target?.kind === "project_path" || target?.kind === "runtime_profile",
    execution: Boolean(payload.execution?.harness || payload.execution?.model || payload.execution?.reasoningEffort || payload.execution?.placement
      || payload.execution?.executionMode || payload.execution?.workload || payload.execution?.sandbox
      || payload.projectAgent || payload.execution?.targetSessionId || payload.execution?.session),
    relation: Boolean(payload.relation),
    decisionImages: payload.decisionImages?.length ?? 0,
  });
}

function targetIsNotTaskRef(target: ScoutDeliverRequest["target"]): boolean {
  return Boolean(target && target.kind !== "binding_ref");
}

function sameTaskRef(taskRef: string, value: string): boolean {
  const left = taskRef.trim().toLowerCase();
  const right = value.trim().toLowerCase();
  return right === left || right === `ref:${left}` || left === `ref:${right}`;
}

function taskRefSharesItsRoute(payload: ScoutDeliverRequest): boolean {
  const taskRef = payload.task?.ref ?? payload.task?.continue ?? "";
  if (!taskRef.trim()) return false;
  if (payload.targetLabel && !sameTaskRef(taskRef, payload.targetLabel)) return false;
  if (payload.target?.kind === "binding_ref" && !sameTaskRef(taskRef, payload.target.ref)) return false;
  return true;
}

/**
 * The ask's `workspace` choice. Ask clients carry it as `askWorkspace` in the
 * invocation and message metadata; the deliver contract has no typed field.
 */
export function askWorkspaceFromPayload(
  payload: Pick<ScoutDeliverRequest, "invocationMetadata" | "messageMetadata">,
): "same" | "new_worktree" | undefined {
  for (const value of [payload.invocationMetadata?.askWorkspace, payload.messageMetadata?.askWorkspace]) {
    if (value === "same" || value === "new_worktree") return value;
  }
  return undefined;
}

export function crewRoleFromPayload(
  payload: Pick<ScoutDeliverRequest, "invocationMetadata" | "messageMetadata">,
): string | undefined {
  for (const value of [payload.invocationMetadata?.crewRole, payload.messageMetadata?.crewRole]) {
    if (typeof value === "string" && isValidCrewKey(value)) {
      return normalizeCrewKey(value);
    }
  }
  return undefined;
}

import type { ScoutCompletionRequest, ScoutCompletionRelation } from "./completion.js";
import type { ConversationDefinition } from "./conversations.js";
import type { MetadataMap, ScoutId } from "./common.js";
import type {
  CollaborationAcceptanceState,
  CollaborationPriority,
  WorkItemRecord,
} from "./collaboration.js";
import type { HostMachineReading } from "./host-machine.js";
import type { FlightRecord, InvocationExecutionPreference } from "./invocations.js";
import type { MessageAttachment, MessageRecord } from "./messages.js";
import type {
  ScoutCallerContext,
  ScoutDispatchRecord,
  ScoutRoutePolicy,
  ScoutRouteTarget,
} from "./scout-dispatch.js";
import type { RouteAliasResolutionProof } from "./route-aliases.js";
import type {
  ScoutExecutionResolution,
  ScoutRuntimeResolutionSource,
} from "./runtime-execution.js";

export type ScoutDeliverIntent = "tell" | "consult";

export type ScoutOperatorSignalKind = "notify" | "consult" | "need";

/**
 * An agent-authored signal for its human operator.
 *
 * The three kinds are separated by what the agent does next, which is the only
 * distinction the operator actually acts on:
 *
 *   notify  — FYI. The agent keeps going and expects nothing back.
 *   consult — input would help, and the agent has already decided what it will
 *             do without it (`defaultAction`). Silence is a valid answer.
 *   need    — the agent cannot proceed. Silence is NOT an answer, so this is
 *             the only kind that is blocking, and the only one that raises the
 *             operator's requests surface.
 *
 * `notify` and `consult` stay conversational side effects: they never create a
 * flight and never imply the agent is waiting. `need` is the exception on
 * purpose — it is the agent declaring that the next move is yours.
 *
 * This is the declared counterpart to harness-level attention inference. An
 * inferred stall says "something looks stuck"; a `need` says "here is exactly
 * what I want from you", authored by the agent, and cannot be created without
 * a question (enforced at the CLI boundary, not filtered downstream).
 */
export type ScoutOperatorSignal = { notificationPolicy?: import("./tasks.js").ScoutNotificationPolicy } & (
  | {
      kind: "notify";
      blocking: false;
      replyExpectation: "none";
    }
  | {
      kind: "consult";
      blocking: false;
      replyExpectation: "optional";
      defaultAction: string;
    }
  | {
      kind: "need";
      blocking: true;
      replyExpectation: "required";
      /** What the agent is asking for. Never empty — that is the whole point. */
      question: string;
      requestKind?: "permission";
      /** Optional discrete choices, when the answer is a selection. */
      options?: string[];
      /** Why the agent cannot continue without it. */
      blockedReason?: string;
    });

export type ScoutDeliverRouteKind = "dm" | "channel" | "broadcast";

export type ScoutProjectAgentPersistence = "one_time" | "sticky";

export interface ScoutProjectAgentSpec {
  persistence?: ScoutProjectAgentPersistence;
  /** Human-addressable handle, without requiring the caller to include "@". */
  handle?: string;
}

export type ScoutDeliveryRemediationKind =
  | "choose_target"
  | "register_target"
  | "wake_target"
  | "retry_later"
  | "use_current_registration"
  | "session_reference_not_attachable"
  /** @deprecated use use_current_registration or session_reference_not_attachable */
  | "stale_reference";

export type ScoutDeliverRejectReason =
  | "unknown_target"
  | "ambiguous_target"
  | "invalid_target"
  | "missing_target";

/**
 * Request header that asks a dispatch for more than its recorded answer.
 * `machine` adds how the machines it lands on are right now. It is a header, not
 * a body field, so a retry with the same `requestId` stays the same request, and
 * a caller that does not ask gets the recorded receipt back unchanged.
 */
export const SCOUT_INCLUDE_HEADER = "x-scout-include";

/** Advertised by /v1/node before clients may request live session input. */
export const SCOUT_SESSION_INPUT_RECEIPTS_CAPABILITY = "session-input-receipts/1";

/** Advertised by /v1/node when this host answers GET /v1/mesh/knowledge/search for its own index. */
export const SCOUT_SESSION_SEARCH_CAPABILITY = "session-search/1";

/**
 * Broker capability: a signed `/v1/mesh/node-state` answer states the tier the
 * asking machine holds here (`callerTier`), so an ask check needs no second request.
 */
export const SCOUT_NODE_STATE_CALLER_TIER_CAPABILITY = "node-state-caller-tier/1";

/** Input submission is not an invocation or proof of execution completion. */
export interface ScoutSessionInputReceipt {
  kind: "in_place";
  state: "submitted";
  sessionId: ScoutId;
  harness: "claude" | "codex" | "antigravity";
  /** "lattices" is the old name of "scout-computer", kept so older receipts still parse. */
  via: "codex-daemon" | "codex-queue" | "antigravity-app" | "herdr" | "orca" | "tmux" | "rex" | "t3" | "claude-channel" | "claude-attach" | "scout-computer" | "lattices" | "scout-app";
  location: string;
}

export interface ScoutDeliverRequest {
  runContract?: import("./run-contract.js").AskRunContractInput;
  task?: import("./tasks.js").ScoutTaskAsk;
  image?: import("./attachments.js").AttachmentUpload;
  /** Pictures for `task.decision`, indexed by each option's `picture.image`. */
  decisionImages?: import("./attachments.js").AttachmentUpload[];
  completion?: ScoutCompletionRequest;
  relation?: ScoutCompletionRelation;
  /** Caller-supplied, requester-scoped idempotency key. */
  requestId?: string;
  id?: ScoutId;
  caller?: ScoutCallerContext;
  requesterId?: ScoutId;
  requesterNodeId?: ScoutId;
  body: string;
  attachments?: MessageAttachment[];
  intent: ScoutDeliverIntent;
  /** Operator reply to an exact native session; requires the advertised capability and requestId. */
  sessionDelivery?: "in_place_or_resume";
  target?: ScoutRouteTarget;
  targetLabel?: string;
  targetAgentId?: ScoutId;
  targetSessionId?: ScoutId;
  routePolicy?: ScoutRoutePolicy;
  channel?: string;
  replyToMessageId?: ScoutId;
  replyToSessionId?: ScoutId;
  /** W3C caller context; correlation only. */
  traceparent?: string;
  speechText?: string;
  ensureAwake?: boolean;
  execution?: InvocationExecutionPreference;
  executionSource?: Partial<Record<"harness" | "model" | "reasoningEffort", ScoutRuntimeResolutionSource>>;
  projectAgent?: ScoutProjectAgentSpec;
  labels?: string[];
  createdAt?: number;
  collaborationRecordId?: ScoutId;
  workItem?: {
    id?: ScoutId;
    title: string;
    summary?: string;
    priority?: CollaborationPriority;
    labels?: string[];
    parentId?: ScoutId;
    acceptanceState?: CollaborationAcceptanceState;
    metadata?: MetadataMap;
  };
  messageMetadata?: MetadataMap;
  invocationMetadata?: MetadataMap;
  operatorSignal?: ScoutOperatorSignal;
}

/** HTTP intent discriminant fences older brokers before any session-input side effect.
 * The current boundary normalizes session_input to the consult command above.
 */
export type ScoutDeliverHttpRequest = Omit<ScoutDeliverRequest, "intent"> & {
  intent: ScoutDeliverIntent | "session_input" | "explicit_consult" | "task_ask";
};

export interface ScoutDeliveryReceipt {
  requestId: ScoutId;
  routeKind: ScoutDeliverRouteKind;
  requesterId: ScoutId;
  requesterNodeId: ScoutId;
  targetAgentId?: ScoutId;
  targetSessionId?: ScoutId;
  /** Copyable `sess.<token>@<host>` for exact continuation of the target session. */
  targetSessionAddress?: string;
  targetLabel?: string;
  /** Provisional routable pointer (e.g. project-chopin) when target is cardless. */
  sessionAlias?: string;
  bindingRef?: string;
  conversationId: ScoutId;
  /**
   * Set when the message landed in a thread, such as an agent thread the
   * send opened or continued: `conversationId` is the thread, and this is the
   * conversation it sits under (the DM the requester sent from).
   */
  parentConversationId?: ScoutId;
  messageId: ScoutId;
  flightId?: ScoutId;
  /** Per-dimension requested/resolved launch truth available at acceptance. */
  executionResolution?: ScoutExecutionResolution;
  acceptedAt: number;
  aliasResolution?: RouteAliasResolutionProof;
  inputSubmitted?: ScoutSessionInputReceipt;
}

export interface ScoutDeliveryRemediationAction {
  kind: ScoutDeliveryRemediationKind;
  detail: string;
  targetAgentId?: ScoutId;
  targetLabel?: string;
  dispatchId?: ScoutId;
}

export interface ScoutDeliverAcceptedResponse {
  kind: "delivery";
  accepted: true;
  routeKind: ScoutDeliverRouteKind;
  receipt: ScoutDeliveryReceipt;
  conversation: ConversationDefinition;
  message: MessageRecord;
  targetAgentId?: ScoutId;
  targetSessionId?: ScoutId;
  sessionAlias?: string;
  bindingRef?: string;
  aliasResolution?: RouteAliasResolutionProof;
  flight?: FlightRecord;
  workItem?: WorkItemRecord;
  /** Work was recorded, but the broker’s work-page projection is unavailable. */
  workPageUnavailable?: true;
  /** The machine this work landed on, as it is now. Only with `x-scout-include: machine`, and never recorded. */
  machine?: HostMachineReading;
}

/**
 * A routing clarification: delivery was not accepted and the caller is asked to
 * clarify or re-route the carried {@link ScoutDispatchRecord}. This is unrelated to
 * the collaboration `question` kind ({@link QuestionRecord}) — the `question` field
 * here carries the dispatch, and the wire `kind` discriminant stays `"question"` for
 * backward compatibility.
 */
export interface ScoutDeliverClarificationResponse {
  kind: "question";
  accepted: false;
  question: ScoutDispatchRecord;
  remediation?: ScoutDeliveryRemediationAction;
}

/**
 * @deprecated Renamed to {@link ScoutDeliverClarificationResponse}. This routing
 * clarification is distinct from the collaboration `question` kind. Retained as an
 * alias for backward compatibility.
 */
export type ScoutDeliverQuestionResponse = ScoutDeliverClarificationResponse;

export interface ScoutDeliverRejectedResponse {
  kind: "rejected";
  accepted: false;
  reason: ScoutDeliverRejectReason;
  rejection: ScoutDispatchRecord;
  remediation?: ScoutDeliveryRemediationAction;
}

export type ScoutDeliverResponse =
  | ScoutDeliverAcceptedResponse
  | ScoutDeliverClarificationResponse
  | ScoutDeliverRejectedResponse;

import type { AgentHarness, ExecutionMode, SandboxRequest, ScoutCompletionRequest, ScoutCompletionRelation, ScoutCompletionState, RouteAliasScope, ScoutExecutionResolution, SessionPlacement } from "@openscout/protocol";
import type { ScoutErrorOrigin } from "./broker-capability.ts";
import type { ContextSpliceSummary } from "./context-splice.ts";

export type ScoutAskWorkspace = "same" | "new_worktree";
export type ScoutAskSession = "reuse" | "new" | "fork";
export type ScoutAskReplyMode = "inline" | "notify" | "none";

export type ScoutAskSenderContext = {
  agentId?: string;
  project?: string;
  cwd?: string;
  worktree?: "same" | "isolated" | "unknown";
  lastTargetId?: string;
};

type ScoutAskCommandBase = {
  task?: import("@openscout/protocol").ScoutTaskAsk;
  image?: import("@openscout/protocol").AttachmentUpload;
  /** Pictures for task.decision, in the order its options index them. */
  decisionImages?: import("@openscout/protocol").AttachmentUpload[];
  attachments?: import("./service.ts").OutgoingAttachmentInput[];
  runContract?: import("@openscout/protocol").AskRunContractInput;
  requestId?: string;
  completion?: ScoutCompletionRequest;
  relation?: ScoutCompletionRelation;
  senderId: string;
  /** Exact IDs are sent directly; legacy mode resolves explicit --as names locally. */
  senderResolution?: "exact" | "legacy";
  body: string;
  harness?: AgentHarness;
  model?: string;
  reasoningEffort?: string;
  placement?: SessionPlacement;
  executionMode?: ExecutionMode;
  workload?: string;
  sandbox?: SandboxRequest;
  runtimeLiteral?: string;
  crewRole?: string;
  executionSource?: Partial<Record<"harness" | "model" | "reasoningEffort", "flag" | "literal">>;
  workspace?: ScoutAskWorkspace;
  session?: ScoutAskSession;
  senderContext?: ScoutAskSenderContext;
  workItem?: {
    title: string;
    summary?: string;
    priority?: "low" | "normal" | "high" | "urgent";
    labels?: string[];
    parentId?: string;
    acceptanceState?: "none" | "pending" | "accepted" | "reopened";
    metadata?: Record<string, unknown>;
  };
  labels?: string[];
  /** Originating caller session id (distinct from reply destination). */
  requesterSessionId?: string;
  replyToSessionId?: string;
  replyToSessionHarness?: AgentHarness;
  replyToRootSessionId?: string;
  traceparent?: string;
  replyMode?: ScoutAskReplyMode;
  channel?: string;
  shouldSpeak?: boolean;
  currentDirectory?: string;
  source?: string;
  aliasScope?: RouteAliasScope;
  /**
   * Optional working-directory hint on the owning host when `to` addresses an
   * exact `session_id` route, distinct from `projectPath` capability launches.
   */
  sessionProjectPath?: string;
  /**
   * The mesh machine to start the session on (`--on archie`), or the owning
   * machine qualifier for an exact `session_id` route.
   */
  host?: string;
};

type ScoutAskTargetInput =
  | { to: string; projectPath?: never; runtimeProfile?: never; existingHandle?: never }
  | { to?: never; projectPath: string; runtimeProfile?: never; existingHandle?: never }
  | { to?: never; projectPath?: string; runtimeProfile: string; existingHandle?: never }
  | { to?: never; projectPath?: never; runtimeProfile?: never; existingHandle: string }
  | { to?: undefined; projectPath?: undefined; runtimeProfile?: undefined; existingHandle?: undefined };

export type ScoutAskCommand = ScoutAskCommandBase & ScoutAskTargetInput;

export type ScoutAskState =
  | "queued"
  | "completed"
  | "failed"
  | "ambiguous";

export type ScoutAskNextCall = {
  tool: "agent_resolve" | "agent_search" | "agent_start";
  arguments: Record<string, unknown>;
  reason: string;
};

// Radar exposes native UUIDs. Only bare v4/v7 IDs are shorthand here, so
// @<label>, agent:<label> and id:<agent> remain explicit agent selectors.
const NATIVE_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function nativeSessionUuid(to: string | undefined): string | undefined {
  const value = to?.trim();
  return value && NATIVE_SESSION_UUID.test(value) ? value : undefined;
}

export const ASK_ERROR_CODES = [
  "broker_unreachable", "invalid_request", "preflight_failed", "target_unroutable",
  "task_followup_not_sent", "task_followup_unauthorized",
  "flight_failed", "wait_transport_failed",
] as const;

// Kept here, in a leaf module, so option parsing can bound --timeout without
// pulling the broker service (and its runtime facades) into every command.
export const DEFAULT_INLINE_ASK_TIMEOUT_SECONDS = 30;
export const MAX_INLINE_ASK_TIMEOUT_SECONDS = 90;

export const INLINE_ASK_WAIT_STATUSES = [
  "completed",
  "acknowledged",
  "timed_out",
  "terminal_failure",
  "transport_error",
] as const;

export type ScoutAskWaitStatus = (typeof INLINE_ASK_WAIT_STATUSES)[number];

export type ScoutAskWaitSummary = {
  status: ScoutAskWaitStatus;
  timeoutSeconds: number;
  flightState?: string;
  taskOpen: boolean;
  handedOffFromFlightId?: string;
  error?: string;
};

export type ScoutAskError = {
  code: (typeof ASK_ERROR_CODES)[number];
  message: string;
  /**
   * The runtime's own refusal code, such as session_live_unbound, when it gave
   * one. `connection_refused` with `broker_unreachable` means nothing listens.
   */
  reason?: string;
  errorOrigin?: ScoutErrorOrigin;
  retryable?: boolean;
};

export type ScoutAskReceiptCandidate = {
  /** Directly copyable, unambiguous selector for `ask --to` / MCP `ask({ to })`. */
  selector: string;
  agentId: string;
  label?: string;
};

export type ScoutAskReceipt = {
  ok: boolean;
  state: ScoutAskState;
  ids: {
    targetAgentId?: string;
    sessionId?: string;
    invocationId?: string;
    flightId?: string;
    conversationId?: string;
    messageId?: string;
    workId?: string;
    bindingRef?: string;
    sessionAlias?: string;
  };
  delivery?: "none" | "inline" | "mcp_notification";
  wait?: ScoutAskWaitSummary;
  executionResolution?: ScoutExecutionResolution;
  workerInterrupted?: boolean;
  recording?: "recorded";
  workPageUnavailable?: true;
  notificationStatus?: "not_requested" | "requested_unconfirmed";
  completion?: ScoutCompletionState & { invocationId: string; flightId: string };
  parentCompletion?: { flightId: string; revision: number };
  notification?: {
    method: "notifications/scout/reply";
    status: "scheduled" | "not_scheduled";
  };
  /** Up to 3 directly copyable selectors returned when `state === "ambiguous"`. */
  candidates?: ScoutAskReceiptCandidate[];
  /** Caller-side SHA-256 sealed context splice summary (`+diff` / `+file`). */
  contextSplice?: ContextSpliceSummary;
  /** Exact zero-stop reactive CLI wait command for long-running asks (>90s). */
  waitCommand?: string;
  /** Concise hint pointing host agents to reactive background `scout wait`. */
  waitHint?: string;
  /** Present when a local ask fell back directly to the local harness CLI after transient broker failure. */
  mode?: "direct_fallback";
  fallbackReason?: string;
  reply?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  harness?: string;
  model?: string;
  projectPath?: string;
  receiptPath?: string;
  next?: ScoutAskNextCall;
  errorOrigin?: ScoutErrorOrigin;
  retryable?: boolean;
  error?: ScoutAskError;
};

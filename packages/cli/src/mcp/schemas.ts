import type { searchScoutAgentsForMcp } from "./agent-directory.ts";
import {
  type AgentRosterTag,
  type ScoutTaskReply,
  type WorkPlanSpec,
  type WorkStartResponse,
  FLIGHT_WAITING_ON_KINDS,
  type ScoutCompletionReply,
  SCOUT_LAUNCHABLE_HARNESSES,
  validateScoutAgentNameForWrite,
  type AgentState,
  type AgentHarness,
  type ScoutAgentCard,
  type ScoutDeliverRequest,
  type CrewWhoAmISummary,
  type NormalizedSession,
  type SessionRawRef,
  type SessionRawSlice,
  type ObservedSessionBrief,
  type ObservedSessionFleetRadar,
  type ObservedSessionRadar,
  type ProviderExecutionIdentity,
} from "@openscout/protocol";
import type { readBrokerDecisions } from "../lib/core/decisions.ts";
import { SCOUT_ERROR_ORIGINS } from "../lib/core/broker/broker-capability.ts";
import type { DirectHarnessRunner, FallbackRunReporter } from "../lib/core/broker/direct-fallback.ts";
import type { AskRuntimeRetryOptions } from "../lib/core/broker/ask-runtime-retry.ts";
import type { lookupScoutAskRequestReceipt } from "../lib/core/broker/request-receipt.ts";
import type { ScoutMeshOverview } from "../lib/core/mesh/overview.ts";
import type { CrewRoleAskResolution } from "@openscout/runtime/crew";
import type { LiveTerminalDetection, LiveTerminalSession } from "@openscout/runtime/harnesses";
import type { DiagnosticOptions, DiagnosticReceipt } from "@openscout/runtime/setup";
import * as z from "zod/v4";
import type { ScoutAgentStatus } from "../lib/core/agents.ts";
import type {
  OutgoingAttachmentInput,
  ScoutManagedLocalSessionAttachment,
  ScoutAskByIdResult,
  ScoutAskResult,
  ScoutMessagePostResult,
  ScoutReplyPostResult,
  ScoutStructuredMessagePostResult,
} from "../lib/core/broker/service.ts";
import type { ScoutInvocationLifecycleRecord } from "../lib/core/broker/flights.ts";
import type {
  moveScoutWorkItem,
  claimScoutWorkItem,
  planScoutWorkSwarm,
  readScoutWorkSwarm,
  checkpointScoutWorkItem,
  readScoutBoard,
  retryScoutWorkItem,
  planScoutBoardTasks,
  reviewScoutWorkMove,
  readScoutWorkLifecycles,
  readScoutDerivedRecord,
  writeScoutDerivedRecord,
  readScoutDerivedPending,
  ScoutTrackedWorkItem,
  ScoutWorkItemUpdate,
  ScoutWorkItemInput,
} from "../lib/core/broker/board.ts";
import type {
  applyScoutWorkHandoff,
  listScoutWorkHandoffs,
  readScoutWorkHandoff,
} from "../lib/core/broker/handoff.ts";
import type {
  ScoutAgentBrokerFeed,
  ScoutFlightRecord,
  ScoutBrokerMessageRecord,
} from "../lib/core/broker/transport.ts";
import type { ScoutFlightHandoffEvent } from "@openscout/runtime/client";
import type {
  ScoutLabelBrief,
  ScoutLabelCancelTarget,
  ScoutLabelFeed,
} from "../lib/core/broker/labels.ts";
import type { ScoutTailRecentResult, TailEventKind } from "../lib/core/tail.ts";
import type { ScoutAskHandler } from "../lib/core/broker/ask.ts";
import {
  ASK_ERROR_CODES,
  DEFAULT_INLINE_ASK_TIMEOUT_SECONDS,
  INLINE_ASK_WAIT_STATUSES,
  type ScoutAskReplyMode,
  type ScoutAskReceipt,
} from "../lib/core/broker/ask-types.ts";
import type {
  ReadNormalizedSessionOptions,
  ReadObservedSessionBriefOptions,
  ReadObservedSessionFleetRadarOptions,
  ReadObservedSessionRadarOptions,
} from "../lib/core/runtime-read.ts";
import type { ProviderUsageReport } from "../lib/core/providers/usage-report.ts";
import type { FleetProviderUsageReport, MachineProviderUsageResult } from "../lib/core/mesh/provider-quotas.ts";
import type { LedgerReads } from "./apps/ledger-source.ts";
import type { AddressQueryServiceDeps } from "./address-service.ts";
import type { ToolUseCodeModeDeps } from "./code-mode.ts";

export const AGENT_STATE_VALUES = [
  "offline",
  "idle",
  "active",
  "waiting",
  "discovered",
] as const;
export const REGISTRATION_KIND_VALUES = [
  "broker",
  "configured",
  "discovered",
] as const;
export const RESOLVE_KIND_VALUES = ["resolved", "ambiguous", "unresolved"] as const;
export const MESSAGE_ROUTE_KIND_VALUES = ["dm", "channel", "broadcast"] as const;
export const MESSAGE_ROUTING_ERROR_VALUES = [
  "missing_destination",
  "multi_target_requires_explicit_channel",
] as const;
export const REPLY_MODE_VALUES = ["none", "inline", "notify"] as const;
export const REPLY_DELIVERY_VALUES = ["none", "inline", "mcp_notification"] as const;
export const LOCAL_AGENT_HARNESS_VALUES = SCOUT_LAUNCHABLE_HARNESSES;
export const TAIL_EVENT_KIND_VALUES = [
  "user",
  "assistant",
  "tool",
  "tool-result",
  "system",
  "other",
] as const;
export const DEFAULT_ASK_ACK_TIMEOUT_SECONDS = DEFAULT_INLINE_ASK_TIMEOUT_SECONDS;
export const SCOUT_MCP_UI_META_KEY = "openscout/ui";

export const scoutAgentNameInputSchema = z.string().min(1).superRefine((value, context) => {
  const result = validateScoutAgentNameForWrite(value);
  if (!result.ok) {
    context.addIssue({ code: "custom", message: result.message });
  }
});

export type SearchableAgentState = (typeof AGENT_STATE_VALUES)[number];
export type SearchRegistrationKind = (typeof REGISTRATION_KIND_VALUES)[number];

export function normalizeSearchableAgentState(
  state: AgentState | SearchableAgentState | null | undefined,
  fallback: SearchableAgentState,
): SearchableAgentState {
  if (!state || state === "registered") {
    return fallback;
  }
  return AGENT_STATE_VALUES.includes(state as SearchableAgentState)
    ? state as SearchableAgentState
    : fallback;
}

export type ScoutMcpToolIconMeta = {
  kind: "semantic";
  name: "agent";
  fallbackGlyph: "@";
};

export type ScoutMcpAgentAvatarMeta = {
  kind: "agent-avatar";
  monogramField: "displayName";
  fallbackField: "handle";
  colorSeedField: "agentId";
  fallbackGlyph: "@";
};

export type ScoutMcpAgentPickerFieldMeta = {
  kind: "agent-picker";
  selection: "single" | "multiple";
  sourceTool: "agent_search";
  resolveTool?: "agent_resolve";
  sourceArguments: {
    query: { from: "value" };
    currentDirectory: { fromToolArgument: "currentDirectory" };
  };
  resultPath: ["structuredContent", "candidates"];
  valueField: "label" | "agentId" | "sessionId";
  labelField: "label";
  descriptionField: "displayName";
  badgeFields: ["harness", "model", "workspace", "node"];
  icon: ScoutMcpAgentAvatarMeta;
  search: {
    minQueryLength: 0;
    debounceMs: 100;
    cacheBy: ["currentDirectory"];
  };
};

export type ScoutMcpToolUiMeta = {
  icon: ScoutMcpToolIconMeta;
  fields?: Record<string, ScoutMcpAgentPickerFieldMeta>;
};

export type ScoutMcpReplyMode = (typeof REPLY_MODE_VALUES)[number];

export type ScoutFollowPreferredView = "tail" | "session" | "chat" | "work";

export type ScoutFollowIds = {
  flightId: string | null;
  invocationId: string | null;
  conversationId: string | null;
  workId: string | null;
  sessionId?: string | null;
  targetAgentId: string | null;
};

export type ScoutFollowLinks = {
  /** Open this live permission request in Inbox. Visiting it makes no decision. */
  approval?: string;
  follow: string | null;
  tail: string | null;
  session: string | null;
  chat: string | null;
  work: string | null;
  agent: string | null;
  observe: string | null;
  /** The swarm board view, present when the ask or plan belongs to a swarm. */
  swarm?: string | null;
};

export type ScoutReplyNotificationParams = {
  status: "completed" | "failed";
  currentDirectory: string;
  senderId: string;
  targetAgentId: string | null;
  targetLabel: string | null;
  conversationId: string | null;
  messageId: string | null;
  bindingRef?: string | null;
  flightId: string;
  flight: ScoutFlightRecord | null;
  output: string | null;
  error: string | null;
  workItem: ScoutTrackedWorkItem | null;
  workId: string | null;
  workUrl: string | null;
  ids?: ScoutFollowIds;
  links?: ScoutFollowLinks;
  followUrl?: string | null;
};

export const scoutAgentToolIconMeta: ScoutMcpToolIconMeta = {
  kind: "semantic",
  name: "agent",
  fallbackGlyph: "@",
};

export const scoutAgentAvatarMeta: ScoutMcpAgentAvatarMeta = {
  kind: "agent-avatar",
  monogramField: "displayName",
  fallbackField: "handle",
  colorSeedField: "agentId",
  fallbackGlyph: "@",
};

// Host UIs can use this private extension to power live agent pickers until
// MCP standardizes dynamic completion directly on tool arguments.
export function createAgentPickerFieldMeta(input: {
  selection: "single" | "multiple";
  valueField: "label" | "agentId" | "sessionId";
  resolveTool?: "agent_resolve";
}): ScoutMcpAgentPickerFieldMeta {
  return {
    kind: "agent-picker",
    selection: input.selection,
    sourceTool: "agent_search",
    resolveTool: input.resolveTool,
    sourceArguments: {
      query: { from: "value" },
      currentDirectory: { fromToolArgument: "currentDirectory" },
    },
    resultPath: ["structuredContent", "candidates"],
    valueField: input.valueField,
    labelField: "label",
    descriptionField: "displayName",
    badgeFields: ["harness", "model", "workspace", "node"],
    icon: scoutAgentAvatarMeta,
    search: {
      minQueryLength: 0,
      debounceMs: 100,
      cacheBy: ["currentDirectory"],
    },
  };
}

export function createToolUiMeta(fields?: Record<string, ScoutMcpAgentPickerFieldMeta>) {
  const value: ScoutMcpToolUiMeta = {
    icon: scoutAgentToolIconMeta,
  };
  if (fields && Object.keys(fields).length > 0) {
    value.fields = fields;
  }
  return {
    [SCOUT_MCP_UI_META_KEY]: value,
  } satisfies Record<string, unknown>;
}

export const targetLabelInputSchema = z
  .string()
  .describe("Scout agent handle to contact when a specific target is known, such as @talkie, or a saved situated target such as target:talkie or ⌖talkie. For fresh capability work prefer projectPath plus optional harness; do not guess generic handles like claude.main. Treat harness/model/profile as instance constraints, not the base agent identity.")
  .optional();

export const targetAgentIdInputSchema = z
  .string()
  .describe("Exact Scout agent/card id when already known, such as talkie.master.mini. This is not a session target; use targetSessionId for exact prior context.")
  .optional();

export const targetSessionIdInputSchema = z
  .string()
  .describe("Exact Scout session to continue: a canonical session ref (<nodeId>/<harness>/<sessionId> from search/session_radar/session_peek), a copyable session address (sess.<token>@<host>), or a session id. Pair with session='fork' to branch a live terminal session without interrupting it. An address never falls back to a fresh session.")
  .optional();

export const projectPathInputSchema = z
  .string()
  .min(1)
  .describe("Project root to ask when you do not have a specific agent in mind; pair with harness when the capability matters. Scout resolves or creates the concrete worker and returns durable follow-up handles.")
  .optional();

export const mentionAgentIdsInputSchema = z
  .array(z.string())
  .describe("Exact Scout agent ids to target directly when you already know them")
  .optional();

export const attachmentsInputSchema = z
  .array(
    z.object({
      mediaType: z
        .string()
        .describe("MIME type, e.g. image/png or image/jpeg"),
      url: z
        .string()
        .describe("HTTP(S) URL where the attachment can be fetched"),
      fileName: z.string().optional(),
    }),
  )
  .describe(
    "Link-backed attachments (e.g. images). Each needs a mediaType and a fetchable url; agents should pass URLs they already have rather than uploading bytes.",
  )
  .optional();

export type ScoutMcpAgentCandidate = {
  agentId: string;
  label: string;
  defaultLabel: string | null;
  displayName: string;
  handle: string | null;
  selector: string | null;
  defaultSelector: string | null;
  state: SearchableAgentState;
  registrationKind: SearchRegistrationKind;
  routable: boolean;
  harness: string | null;
  model: string | null;
  workspace: string | null;
  node: string | null;
  projectRoot: string | null;
  transport: string | null;
  sessionId?: string | null;
  /** The agent's roster code (`OS-003`), when it holds a roster number. */
  roster?: AgentRosterTag;
};

export type ScoutMcpResolveResult = {
  kind: (typeof RESOLVE_KIND_VALUES)[number];
  candidate: ScoutMcpAgentCandidate | null;
  candidates: ScoutMcpAgentCandidate[];
};

export type InternalAgentDirectoryEntry = {
  agentId: string;
  definitionId: string;
  displayName: string;
  handle: string | null;
  selector: string | null;
  defaultSelector: string | null;
  state: SearchableAgentState;
  registrationKind: SearchRegistrationKind;
  routable: boolean;
  harness: string | null;
  model: string | null;
  workspace: string | null;
  node: string | null;
  projectRoot: string | null;
  transport: string | null;
  sessionId: string | null;
};

export type ScoutMcpDependencies = {
  openWorkPage: (url: string) => Promise<boolean>;
  replyTask: (input: ScoutTaskReply) => Promise<unknown>;
  /** Files a note with the OpenScout team (local copy first, then upload). */
  submitFeedback: (options: DiagnosticOptions) => Promise<DiagnosticReceipt>;
  resolveSenderId: (
    senderId: string | null | undefined,
    currentDirectory: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<string>;
  resolveBrokerUrl: () => string;
  loadMessages: (input: {
    channel?: string;
    conversationId?: string;
    participantId?: string;
    inboxOnly?: boolean;
    since?: number;
    limit?: number;
    baseUrl?: string;
  }) => Promise<ScoutBrokerMessageRecord[]>;
  readBrokerFeed: (input: {
    agentId: string;
    since?: number | null;
    limit?: number;
    includeAcknowledged?: boolean;
    baseUrl?: string;
  }) => Promise<ScoutAgentBrokerFeed | null>;
  readTailEvents: (input: {
    limit?: number;
    sources?: string[];
    kinds?: TailEventKind[];
    sessionId?: string;
    project?: string;
    cwd?: string;
    query?: string;
    transcripts?: boolean;
    nodeId?: string;
    baseUrl?: string;
  }) => Promise<ScoutTailRecentResult>;
  searchAgents: typeof searchScoutAgentsForMcp;
  resolveAgent: (input: {
    brokerUrl?: string;
    label: string;
    currentDirectory: string;
  }) => Promise<ScoutMcpResolveResult>;
  createAgentCard: (input: {
    projectPath: string;
    agentName?: string;
    displayName?: string;
    harness?: (typeof LOCAL_AGENT_HARNESS_VALUES)[number];
    model?: string;
    provider?: string;
    reasoningEffort?: string;
    permissionProfile?: string;
    currentDirectory: string;
    createdById?: string;
    oneTimeUse?: boolean;
    ttlMs?: number;
  }) => Promise<ScoutAgentCard>;
  startAgent: (input: {
    projectPath: string;
    agentName?: string;
    harness?: (typeof LOCAL_AGENT_HARNESS_VALUES)[number];
    model?: string;
    provider?: string;
    reasoningEffort?: string;
    permissionProfile?: string;
    currentDirectory: string;
  }) => Promise<ScoutAgentStatus>;
  attachCurrentLocalSession: (input: {
    externalSessionId: string;
    transport: "codex_app_server" | "antigravity_acp" | "tmux" | "ghostty" | "rex";
    currentDirectory: string;
    projectRoot?: string;
    agentId?: string;
    alias?: string;
    displayName?: string;
    liveTerminal?: LiveTerminalSession;
  }) => Promise<ScoutManagedLocalSessionAttachment>;
  detectCurrentLiveTerminalSession: () => Promise<LiveTerminalDetection>;
  sendMessage: (input: {
    requestId?: string;
    senderId: string;
    body: string;
    targetLabel?: string;
    channel?: string;
    shouldSpeak?: boolean;
    currentDirectory: string;
    source?: string;
    wake?: boolean;
    operatorSignal?: ScoutDeliverRequest["operatorSignal"];
    aliasScope?: import("@openscout/protocol").RouteAliasScope;
  }) => Promise<ScoutMessagePostResult>;
  sendMessageToAgentIds: (input: {
    senderId: string;
    body: string;
    targetAgentIds: string[];
    channel?: string;
    shouldSpeak?: boolean;
    currentDirectory: string;
    source?: string;
  }) => Promise<ScoutStructuredMessagePostResult>;
  replyMessage: (input: {
    requestId?: string;
    completion?: ScoutCompletionReply;
    senderId: string;
    body: string;
    conversationId: string;
    replyToMessageId: string;
    shouldSpeak?: boolean;
    attachments?: OutgoingAttachmentInput[];
    currentDirectory: string;
    source?: string;
  }) => Promise<ScoutReplyPostResult>;
  scoutAskHandler: ScoutAskHandler;
  askQuestion: (input: {
    senderId: string;
    targetLabel: string;
    body: string;
    workItem?: ScoutWorkItemInput;
    channel?: string;
    shouldSpeak?: boolean;
    labels?: string[];
    replyToSessionId?: string;
    replyToSessionHarness?: AgentHarness;
    replyToRootSessionId?: string;
    traceparent?: string;
    replyMode?: ScoutAskReplyMode;
    currentDirectory: string;
    source?: string;
    aliasScope?: import("@openscout/protocol").RouteAliasScope;
  }) => Promise<ScoutAskResult>;
  askAgentById: (input: {
    senderId: string;
    targetAgentId: string;
    body: string;
    workItem?: ScoutWorkItemInput;
    channel?: string;
    shouldSpeak?: boolean;
    labels?: string[];
    replyToSessionId?: string;
    replyToSessionHarness?: AgentHarness;
    replyToRootSessionId?: string;
    traceparent?: string;
    replyMode?: ScoutAskReplyMode;
    currentDirectory: string;
    source?: string;
  }) => Promise<ScoutAskByIdResult>;
  askSessionById: (input: {
    senderId: string;
    targetSessionId: string;
    body: string;
    workItem?: ScoutWorkItemInput;
    channel?: string;
    shouldSpeak?: boolean;
    labels?: string[];
    replyToSessionId?: string;
    replyToSessionHarness?: AgentHarness;
    replyToRootSessionId?: string;
    traceparent?: string;
    replyMode?: ScoutAskReplyMode;
    currentDirectory: string;
    source?: string;
  }) => Promise<ScoutAskByIdResult>;
  updateWorkItem: (
    input: ScoutWorkItemUpdate,
  ) => Promise<ScoutTrackedWorkItem | null>;
  moveWorkItem?: typeof moveScoutWorkItem;
  readBoard?: typeof readScoutBoard;
  claimWorkItem?: typeof claimScoutWorkItem;
  readWorkHandoff?: typeof readScoutWorkHandoff;
  listWorkHandoffs?: typeof listScoutWorkHandoffs;
  applyWorkHandoff?: typeof applyScoutWorkHandoff;
  planWorkSwarm?: typeof planScoutWorkSwarm;
  readWorkSwarm?: typeof readScoutWorkSwarm;
  checkpointWorkItem?: typeof checkpointScoutWorkItem;
  retryWorkItem?: typeof retryScoutWorkItem;
  planBoardTasks?: typeof planScoutBoardTasks;
  reviewWorkMove?: typeof reviewScoutWorkMove;
  readDerivedRecord?: typeof readScoutDerivedRecord;
  writeDerivedRecord?: typeof writeScoutDerivedRecord;
  readDerivedPending?: typeof readScoutDerivedPending;
  readWorkLifecycles?: typeof readScoutWorkLifecycles;
  waitForFlight: (
    baseUrl: string,
    flightId: string,
    options?: {
      timeoutSeconds?: number;
      pollIntervalMs?: number;
      signal?: AbortSignal;
      invocationId?: string;
      exactFlight?: boolean;
      waitUntil?: "acknowledged" | "waiting" | "completed";
      returnOnWaiting?: boolean;
      onHandoff?: (event: ScoutFlightHandoffEvent) => void;
      onUpdate?: (flight: ScoutFlightRecord, detail: string) => void;
    },
  ) => Promise<ScoutFlightRecord>;
  getFlight: (
    baseUrl: string,
    flightId: string,
  ) => Promise<ScoutFlightRecord | null>;
  getInvocationLifecycle?: (
    baseUrl: string,
    invocationId: string,
  ) => Promise<ScoutInvocationLifecycleRecord | null>;
  /** The prompt an invocation carried and the node it targets, for the inline tracker card. */
  getInvocationContext?: (
    baseUrl: string,
    invocationId: string,
  ) => Promise<{ prompt: string | null; targetNodeId: string | null } | null>;
  /** This broker's own node, used to label a target on this machine as `local`. */
  getLocalNode?: (
    baseUrl: string,
  ) => Promise<{ id: string | null; name: string | null; hostName: string | null } | null>;
  /** The runtime reads behind the Work card: one chat's tasks, their titles and what they wait on. */
  ledgerReads?: (baseUrl: string) => LedgerReads;
  readLabelBrief: (
    label: string,
    baseUrl: string,
  ) => Promise<ScoutLabelBrief | null>;
  readLabelFeed: (
    label: string,
    baseUrl: string,
    options?: { since?: number | null; limit?: number | null },
  ) => Promise<ScoutLabelFeed | null>;
  readLabelCancelTargets?: (
    label: string,
    requesterId: string,
    baseUrl: string,
  ) => Promise<ScoutLabelCancelTarget[] | null>;
  loadMeshOverview?: (
    machine?: string,
    options?: { requireUnique?: boolean; skipStale?: boolean },
  ) => Promise<ScoutMeshOverview>;
  readDecisions?: typeof readBrokerDecisions;
  resolveCrewRole?: (
    role: string,
    options: { currentDirectory: string; env: NodeJS.ProcessEnv },
  ) => Promise<CrewRoleAskResolution>;
  directFallbackRunner?: DirectHarnessRunner;
  runtimeRetry?: AskRuntimeRetryOptions;
  reportFallbackRun?: FallbackRunReporter;
  reconcileRequestReceipt?: (requestId: string, requesterId: string) => Promise<ScoutAskReceipt | null>;
  lookupRequestReceipt?: typeof lookupScoutAskRequestReceipt;
  progressHeartbeatMs?: number;
  loadCrewSummary?: (options: {
    currentDirectory: string;
    env: NodeJS.ProcessEnv;
  }) => Promise<CrewWhoAmISummary | null>;
  readSessionRadar?: (
    input: ReadObservedSessionRadarOptions & { signal?: AbortSignal },
    envOverride?: NodeJS.ProcessEnv,
  ) => Promise<ObservedSessionRadar>;
  readSessionFleetRadar?: (
    input: ReadObservedSessionFleetRadarOptions,
  ) => Promise<ObservedSessionFleetRadar>;
  readSessionBrief?: (
    input: ReadObservedSessionBriefOptions,
  ) => Promise<ObservedSessionBrief>;
  readNormalizedSession?: (
    input: ReadNormalizedSessionOptions & { signal?: AbortSignal },
  ) => Promise<NormalizedSession>;
  readSessionRawSlice?: (
    input: { rawRef: SessionRawRef; nodeId?: string; signal?: AbortSignal },
  ) => Promise<SessionRawSlice>;
  readSessionShareStatus?: (
    input: { sessionId: string },
  ) => Promise<Record<string, unknown>>;
  toolUseQueryDeps?: ToolUseCodeModeDeps;
  startWorkPlan?: (
    brokerUrl: string,
    spec: WorkPlanSpec,
  ) => Promise<WorkStartResponse>;
  listFlights?: (
    baseUrl: string,
    filter?: {
      requesterSessionId?: string;
      requesterId?: string;
      flightId?: string;
      state?: string;
      limit?: number;
      ownership?: "exact" | "causal";
      signal?: AbortSignal;
    },
  ) => Promise<{
    flights: ScoutFlightRecord[];
    totalMatched?: number;
    stateFiltered?: boolean;
    flightIdFiltered?: boolean;
    ownership?: "exact" | "causal";
  }>;
  readProviderUsage?: (options: { refresh?: boolean }) => Promise<ProviderUsageReport>;
  readProviderUsageOnMachine?: (machine: string, options: { refresh?: boolean }) => Promise<MachineProviderUsageResult>;
  readProviderUsageAllHosts?: (options: { refresh?: boolean }) => Promise<FleetProviderUsageReport>;
  providerQuotaWatchStorePath?: string;
  providerExecutionIdentity?: ProviderExecutionIdentity;
  providerNow?: () => number;
  addressServiceDeps?: AddressQueryServiceDeps;
};

export const flightSchema = z.object({
  id: z.string(),
  sessionId: z.string().optional(),
  waitingOn: z.object({
    kind: z.enum(FLIGHT_WAITING_ON_KINDS), summary: z.string(), since: z.number(),
    requestRef: z.string().optional(), replyMessageId: z.string().optional(),
    actionUrl: z.string().optional(),
  }).optional(),
  invocationId: z.string(),
  requesterId: z.string(),
  targetAgentId: z.string(),
  state: z.string(),
  summary: z.string().optional(),
  output: z.string().optional(),
  error: z.string().optional(),
  startedAt: z.number().optional(),
  completedAt: z.number().optional(),
  labels: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const invocationLifecycleSchema = z.object({
  invocationId: z.string(),
  flightId: z.string().optional(),
  state: z.string(),
  targetAgentId: z.string().optional(),
  targetEndpointId: z.string().optional(),
  peerNodeId: z.string().optional(),
  peerFlightId: z.string().optional(),
  workId: z.string().optional(),
  actionId: z.string().optional(),
  idempotencyKey: z.string().optional(),
  acknowledgedAt: z.number().optional(),
  startedAt: z.number().optional(),
  completedAt: z.number().optional(),
  expiresAt: z.number().optional(),
  lastProgressAt: z.number().optional(),
  terminal: z.object({}).catchall(z.unknown()).optional(),
  deliveries: z.array(z.object({}).catchall(z.unknown())).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).catchall(z.unknown());

export const labelBriefFlightSchema = z.object({
  id: z.string(),
  invocationId: z.string(),
  state: z.string(),
  requesterId: z.string(),
  targetAgentId: z.string(),
  summary: z.string().nullable(),
  output: z.string().nullable(),
  error: z.string().nullable(),
  labels: z.array(z.string()),
  conversationId: z.string().nullable(),
  messageId: z.string().nullable(),
  workId: z.string().nullable(),
  startedAt: z.number().nullable(),
  completedAt: z.number().nullable(),
  lastActivityAt: z.number().nullable(),
});

export const labelBriefWorkItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  state: z.string(),
  ownerId: z.string().nullable(),
  nextMoveOwnerId: z.string().nullable(),
  summary: z.string().nullable(),
  labels: z.array(z.string()),
  updatedAt: z.number(),
});

export const labelBriefSchema = z.object({
  label: z.string(),
  generatedAt: z.number(),
  lastActivityAt: z.number().nullable(),
  participants: z.array(z.string()),
  counts: z.object({
    flights: z.number(),
    activeFlights: z.number(),
    workItems: z.number(),
  }),
  flightsByState: z.record(z.string(), z.number()),
  activeFlights: z.array(labelBriefFlightSchema),
  recentFlights: z.array(labelBriefFlightSchema),
  workItems: z.array(labelBriefWorkItemSchema),
});

export const labelFeedEventSchema = z.object({
  id: z.string(),
  label: z.string(),
  at: z.number(),
  kind: z.enum([
    "message",
    "invocation_created",
    "flight_started",
    "flight_state",
    "flight_completed",
    "flight_failed",
    "flight_cancelled",
    "work_event",
    "work_snapshot",
  ]),
  category: z.enum(["message", "invocation", "flight", "work"]),
  actorId: z.string().nullable(),
  targetAgentId: z.string().nullable(),
  conversationId: z.string().nullable(),
  messageId: z.string().nullable(),
  invocationId: z.string().nullable(),
  flightId: z.string().nullable(),
  workId: z.string().nullable(),
  state: z.string().nullable(),
  eventKind: z.string().nullable(),
  summary: z.string(),
  labels: z.array(z.string()),
});

export const labelFeedSchema = z.object({
  label: z.string(),
  generatedAt: z.number(),
  cursor: z.string().nullable(),
  since: z.number().nullable(),
  counts: z.object({
    events: z.number(),
    messages: z.number(),
    invocations: z.number(),
    flights: z.number(),
    workEvents: z.number(),
  }),
  events: z.array(labelFeedEventSchema),
});

export const trackedWorkItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string().nullable(),
  state: z.enum(["open", "working", "waiting", "review", "done", "cancelled"]),
  acceptanceState: z.enum(["none", "pending", "accepted", "reopened"]),
  ownerId: z.string().nullable(),
  nextMoveOwnerId: z.string().nullable(),
  conversationId: z.string().nullable(),
  priority: z.enum(["low", "normal", "high", "urgent"]).nullable(),
  revision: z.number().int().nonnegative().optional(),
});

export const workItemInputSchema = z.object({
  title: z.string().min(1),
  summary: z.string().optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
  labels: z.array(z.string()).optional(),
  parentId: z.string().optional(),
  acceptanceState: z
    .enum(["none", "pending", "accepted", "reopened"])
    .optional()
    .describe("Omit to let finished work go straight to done. Set \"pending\" only when you want to review the result before it is done."),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const waitingOnSchema = z.object({
  kind: z.enum([
    "actor",
    "work_item",
    "approval",
    "artifact",
    "condition",
  ]),
  label: z.string().min(1),
  targetId: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const progressSchema = z.object({
  completedSteps: z.number().optional(),
  totalSteps: z.number().optional(),
  checkpoint: z.string().optional(),
  summary: z.string().optional(),
  percent: z.number().optional(),
});

export const workItemUpdateSchema = z.object({
  workId: z.string().min(1),
  title: z.string().optional(),
  summary: z.string().nullable().optional(),
  state: z
    .enum(["open", "working", "waiting", "review", "done", "cancelled"])
    .optional(),
  acceptanceState: z
    .enum(["none", "pending", "accepted", "reopened"])
    .optional(),
  ownerId: z.string().nullable().optional(),
  nextMoveOwnerId: z.string().nullable().optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]).nullable().optional(),
  labels: z.array(z.string()).optional(),
  waitingOn: waitingOnSchema.nullable().optional(),
  progress: progressSchema.nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  eventSummary: z.string().optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  requestId: z.string().min(1).max(256).optional(),
});

export const agentCandidateSchema = z.object({
  agentId: z.string(),
  label: z.string(),
  defaultLabel: z.string().nullable(),
  displayName: z.string(),
  handle: z.string().nullable(),
  selector: z.string().nullable(),
  defaultSelector: z.string().nullable(),
  state: z.enum(AGENT_STATE_VALUES),
  registrationKind: z.enum(REGISTRATION_KIND_VALUES),
  routable: z.boolean(),
  harness: z.string().nullable(),
  model: z.string().nullable(),
  workspace: z.string().nullable(),
  node: z.string().nullable(),
  projectRoot: z.string().nullable(),
  transport: z.string().nullable(),
  sessionId: z.string().nullable().optional(),
  roster: z.object({
    number: z.number().int(),
    numberText: z.string(),
    projectCode: z.string().nullable(),
    code: z.string(),
    label: z.string(),
  }).optional(),
});

export const scoutReturnAddressSchema = z.object({
  actorId: z.string(),
  handle: z.string(),
  displayName: z.string().optional(),
  selector: z.string().optional(),
  defaultSelector: z.string().optional(),
  conversationId: z.string().optional(),
  replyToMessageId: z.string().optional(),
  nodeId: z.string().optional(),
  projectRoot: z.string().optional(),
  sessionId: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const scoutAgentCardLifecycleSchema = z.object({
  kind: z.enum(["persistent", "one_time"]),
  createdAt: z.number().optional(),
  createdById: z.string().optional(),
  expiresAt: z.number().optional(),
  maxUses: z.number().optional(),
  inboxConversationId: z.string().optional(),
});

export const scoutAgentCardSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  definitionId: z.string(),
  displayName: z.string(),
  handle: z.string(),
  selector: z.string().optional(),
  defaultSelector: z.string().optional(),
  projectName: z.string().optional(),
  projectRoot: z.string(),
  currentDirectory: z.string(),
  harness: z.enum(LOCAL_AGENT_HARNESS_VALUES),
  transport: z.string(),
  sessionId: z.string().optional(),
  branch: z.string().optional(),
  createdAt: z.number(),
  createdById: z.string().optional(),
  brokerRegistered: z.boolean(),
  inboxConversationId: z.string().optional(),
  lifecycle: scoutAgentCardLifecycleSchema.optional(),
  returnAddress: scoutReturnAddressSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const localAgentStatusSchema = z.object({
  agentId: z.string(),
  definitionId: z.string(),
  projectName: z.string(),
  projectRoot: z.string(),
  sessionId: z.string(),
  startedAt: z.number(),
  harness: z.enum(LOCAL_AGENT_HARNESS_VALUES),
  transport: z.string(),
  isOnline: z.boolean(),
  source: z.string(),
});

export const crewSlotProfileSchema = z.object({
  id: z.string(),
  label: z.string(),
  economics: z.string(),
  posture: z.string(),
});

export const crewWhoAmISummarySchema = z.object({
  activePreset: z.string().optional(),
  activeSeat: z.object({
    role: z.string(),
    profile: crewSlotProfileSchema.nullable(),
    runtime: z.string().optional(),
    note: z.string().optional(),
  }).optional(),
  availableRoles: z.array(z.object({
    role: z.string(),
    runtime: z.string(),
    host: z.string().optional(),
    pool: z.number().int().min(1).optional(),
    usedFallback: z.boolean().optional(),
    economics: z.string().optional(),
  })),
});

export const whoAmISchema = z.object({
  currentDirectory: z.string(),
  brokerUrl: z.string(),
  defaultSenderId: z.string(),
  harness: z.string().optional(),
  harnessSignal: z.string().optional(),
  harnessHints: z.array(z.object({
    standard: z.enum(["env", "osc7501", "osc7577", "scout"]),
    signal: z.string(),
    example: z.string(),
    detail: z.string(),
  })).optional(),
  crew: crewWhoAmISummarySchema.optional(),
});

export const brokerMessageSchema = z
  .object({
    id: z.string(),
    conversationId: z.string(),
    actorId: z.string(),
    originNodeId: z.string(),
    class: z.enum(["agent", "log", "system", "status", "artifact"]),
    body: z.string(),
    replyToMessageId: z.string().optional(),
    threadConversationId: z.string().optional(),
    mentions: z
      .array(
        z.object({
          actorId: z.string(),
          label: z.string().optional(),
        }),
      )
      .optional(),
    attachments: z
      .array(
        z
          .object({
            id: z.string(),
            mediaType: z.string(),
            fileName: z.string().optional(),
            blobKey: z.string().optional(),
            url: z.string().optional(),
            metadata: z.record(z.string(), z.unknown()).optional(),
          })
          .catchall(z.unknown()),
      )
      .optional(),
    speech: z
      .object({
        text: z.string(),
        voice: z.string().optional(),
        interruptible: z.boolean().optional(),
      })
      .optional(),
    audience: z
      .object({
        visibleTo: z.array(z.string()).optional(),
        notify: z.array(z.string()).optional(),
        invoke: z.array(z.string()).optional(),
        reason: z.string().optional(),
      })
      .optional(),
    visibility: z.string(),
    policy: z.string(),
    createdAt: z.number(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .catchall(z.unknown());

export const messagesInboxResultSchema = z.object({
  currentDirectory: z.string(),
  brokerUrl: z.string(),
  senderId: z.string(),
  limit: z.number(),
  since: z.number().nullable(),
  messages: z.array(brokerMessageSchema),
});

export const channelReadFailure = "Channel history is unavailable. Try again.";

export const messagesChannelResultSchema = z.object({
  currentDirectory: z.string(),
  brokerUrl: z.string(),
  channel: z.string(),
  limit: z.number(),
  since: z.number().nullable(),
  readAs: z.string().optional(),
  nameRewritten: z.boolean().optional(),
  conversationId: z.string().optional(),
  messages: z.array(brokerMessageSchema),
});

export const brokerFeedRecordSchema = z.record(z.string(), z.unknown());

export const brokerFeedItemSchema = z.object({
  id: z.string(),
  kind: z.enum([
    "message",
    "status",
    "invocation",
    "flight",
    "delivery",
    "delivery_attempt",
    "dispatch",
    "unblock_request",
  ]),
  severity: z.enum(["info", "status", "warning", "error"]),
  at: z.number(),
  title: z.string(),
  summary: z.string(),
  agentId: z.string().optional(),
  actorId: z.string().optional(),
  targetAgentId: z.string().optional(),
  conversationId: z.string().optional(),
  messageId: z.string().optional(),
  invocationId: z.string().optional(),
  flightId: z.string().optional(),
  deliveryId: z.string().optional(),
  dispatchId: z.string().optional(),
  unblockRequestId: z.string().optional(),
  status: z.string().optional(),
  reason: z.string().optional(),
  source: z.enum(["activity", "snapshot", "delivery", "dispatch", "unblock_request"]),
  message: brokerFeedRecordSchema.optional(),
  invocation: brokerFeedRecordSchema.optional(),
  flight: brokerFeedRecordSchema.optional(),
  delivery: brokerFeedRecordSchema.optional(),
  deliveryAttempt: brokerFeedRecordSchema.optional(),
  dispatch: brokerFeedRecordSchema.optional(),
  unblockRequest: brokerFeedRecordSchema.optional(),
  metadata: brokerFeedRecordSchema.optional(),
}).catchall(z.unknown());

export const brokerFeedSchema = z.object({
  currentDirectory: z.string(),
  brokerUrl: z.string(),
  found: z.boolean(),
  agentId: z.string(),
  generatedAt: z.number(),
  since: z.number().nullable(),
  limit: z.number(),
  cursor: z.number().nullable(),
  status: z.object({
    agentId: z.string(),
    displayName: z.string().optional(),
    found: z.boolean(),
    agentState: z.string().optional(),
    endpoints: z.array(z.object({
      id: z.string(),
      nodeId: z.string(),
      harness: z.string(),
      transport: z.string(),
      state: z.string(),
      sessionId: z.string().optional(),
      projectRoot: z.string().optional(),
      cwd: z.string().optional(),
      lastError: z.string().optional(),
      lastFailureStage: z.string().optional(),
      updatedAt: z.number().optional(),
    }).catchall(z.unknown())),
    activeFlightIds: z.array(z.string()),
    pendingDeliveryIds: z.array(z.string()),
    errorCount: z.number(),
    warningCount: z.number(),
    lastError: z.string().optional(),
    lastActivityAt: z.number().optional(),
  }).catchall(z.unknown()),
  counts: z.object({
    items: z.number(),
    messages: z.number(),
    statuses: z.number(),
    invocations: z.number(),
    flights: z.number(),
    deliveries: z.number(),
    deliveryAttempts: z.number(),
    dispatches: z.number(),
    errors: z.number(),
    warnings: z.number(),
  }),
  items: z.array(brokerFeedItemSchema),
});

export const tailEventSchema = z.object({
  id: z.string(),
  ts: z.number(),
  source: z.string(),
  sessionId: z.string(),
  pid: z.number(),
  parentPid: z.number().nullable(),
  project: z.string(),
  cwd: z.string(),
  harness: z.string(),
  kind: z.enum(TAIL_EVENT_KIND_VALUES),
  summary: z.string(),
  raw: z.unknown().optional(),
});

export const tailEventsResultSchema = z.object({
  currentDirectory: z.string(),
  brokerUrl: z.string(),
  generatedAt: z.number(),
  limit: z.number(),
  cursor: z.string().nullable(),
  filters: z.object({
    sources: z.array(z.string()),
    kinds: z.array(z.enum(TAIL_EVENT_KIND_VALUES)),
    sessionId: z.string().nullable(),
    project: z.string().nullable(),
    cwd: z.string().nullable(),
    query: z.string().nullable(),
    transcripts: z.boolean(),
  }),
  counts: z.object({
    events: z.number(),
    sources: z.number(),
    sessions: z.number(),
  }),
  events: z.array(tailEventSchema),
});

export const searchResultSchema = z.object({
  currentDirectory: z.string(),
  query: z.string(),
  candidates: z.array(agentCandidateSchema),
  /**
   * Set when the query names a mesh machine: whether it answers, what it
   * holds, and the ask that starts fresh work there. Agent cards on a machine
   * can all be offline while the machine itself is up.
   */
  machine: z.record(z.string(), z.unknown()).optional(),
});

export const resolveResultSchema = z.object({
  currentDirectory: z.string(),
  label: z.string(),
  kind: z.enum(RESOLVE_KIND_VALUES),
  candidate: agentCandidateSchema.nullable(),
  candidates: z.array(agentCandidateSchema),
});

export const startSuggestionSchema = z.object({
  tool: z.literal("agent_start"),
  targetLabel: z.string().nullable(),
  agentName: z.string().nullable(),
  harness: z.enum(LOCAL_AGENT_HARNESS_VALUES).nullable(),
  model: z.string().nullable(),
  projectPath: z.string(),
  currentDirectory: z.string(),
});

export const followIdsSchema = z.object({
  flightId: z.string().nullable(),
  invocationId: z.string().nullable(),
  conversationId: z.string().nullable(),
  workId: z.string().nullable(),
  sessionId: z.string().nullable(),
  targetAgentId: z.string().nullable(),
});

export const followLinksSchema = z.object({
  follow: z.string().nullable().describe("Share this URL with the user as 'Follow the task'. Opens the work ticket when available."),
  tail: z.string().nullable().describe("Secondary diagnostic view of session events; use the work ticket for task progress."),
  session: z.string().nullable(),
  chat: z.string().nullable(),
  work: z.string().nullable().describe("Durable work ticket: request, status, progress, and results. Preferred user-facing task link."),
  agent: z.string().nullable(),
  observe: z.string().nullable(),
  swarm: z.string().nullable().optional().describe("Swarm board view for a plan envelope or a parent's fanned-out children. Share it as 'Follow the swarm'."),
});

export const sendRoutingAdviceSchema = z.object({
  code: z.enum(MESSAGE_ROUTING_ERROR_VALUES),
  summary: z.string(),
  nextAction: z.string(),
});

export const sendResultSchema = z.object({
  currentDirectory: z.string(),
  senderId: z.string(),
  mode: z.enum(["body_mentions", "explicit_targets", "target_label"]),
  interaction: z.enum(["work", "message"]).optional(),
  usedBroker: z.boolean(),
  conversationId: z.string().nullable(),
  messageId: z.string().nullable(),
  flightId: z.string().nullable().optional(),
  invocationId: z.string().nullable().optional(),
  workId: z.string().nullable().optional(),
  replyMode: z.enum(["notify", "none"]).nullable().optional(),
  notification: z.object({
    method: z.literal("notifications/scout/reply"),
    status: z.enum(["scheduled", "not_scheduled"]),
  }).nullable().optional(),
  wake: z.boolean().optional(),
  invokedTargetIds: z.array(z.string()),
  unresolvedTargetIds: z.array(z.string()),
  targetDiagnostic: z.object({}).catchall(z.unknown()).nullable(),
  startSuggestion: startSuggestionSchema.nullable().optional(),
  routingAdvice: sendRoutingAdviceSchema.nullable().optional(),
  routeKind: z.enum(MESSAGE_ROUTE_KIND_VALUES).nullable(),
  routingError: z.enum(MESSAGE_ROUTING_ERROR_VALUES).nullable(),
  ids: followIdsSchema.optional(),
  links: followLinksSchema.optional(),
  followUrl: z.string().nullable().optional(),
  waitCommand: z.string().optional(),
  waitHint: z.string().optional(),
});

export const operatorSignalResultSchema = z.object({
  currentDirectory: z.string(),
  senderId: z.string(),
  kind: z.enum(["notify", "consult"]),
  status: z.enum(["recorded", "not_recorded"]),
  blocking: z.literal(false),
  replyExpectation: z.enum(["none", "optional"]),
  notificationDelivery: z.enum(["unconfirmed", "not_attempted"]),
  defaultAction: z.string().nullable(),
  conversationId: z.string().nullable(),
  messageId: z.string().nullable(),
  signalId: z.string().nullable(),
  routingError: z.string().nullable(),
});

export const nonBlankToolStringSchema = z.string().refine(
  (value) => value.trim().length > 0,
  { message: "Must contain non-whitespace text" },
).transform((value) => value.trim());

export const completionIdentitySchema = z.object({
  invocationId: z.string().min(1).regex(/\S/),
  flightId: z.string().min(1).regex(/\S/),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export const completionReplySchema = completionIdentitySchema.extend({ kind: z.enum(["progress", "final"]) });
export const completionRequestSchema = z.object({ mode: z.literal("explicit") });
export const completionRelationSchema = z.object({
  parentFlightId: nonBlankToolStringSchema,
  kind: z.enum(["joined", "continuation"]),
});
export const completionStateSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().min(0),
  obligations: z.array(z.object({
    invocationId: z.string(), flightId: z.string(), kind: z.enum(["joined", "continuation"]),
  })),
  awaitingFinal: z.boolean().optional(),
});

export const replyContextSchema = z.object({
  completion: completionIdentitySchema.optional(),
  mode: z.literal("broker_reply"),
  fromAgentId: z.string(),
  toAgentId: z.string(),
  conversationId: z.string(),
  messageId: z.string(),
  replyToMessageId: z.string(),
  replyPath: z.enum(["final_response", "mcp_reply"]),
  action: z.string().optional(),
});

export const currentReplyContextResultSchema = z.object({
  active: z.boolean(),
  context: replyContextSchema.nullable(),
});

export const replyResultSchema = z.object({
  currentDirectory: z.string(),
  senderId: z.string(),
  usedBroker: z.boolean(),
  conversationId: z.string().nullable(),
  messageId: z.string().nullable(),
  replyToMessageId: z.string().nullable(),
  notifiedActorIds: z.array(z.string()),
  routingError: z
    .enum([
      "missing_reply_context",
      "unknown_conversation",
      "unknown_reply_target",
      "reply_target_conversation_mismatch",
    ])
    .nullable(),
});

export const cardCreateResultSchema = z.object({
  currentDirectory: z.string(),
  senderId: z.string(),
  card: scoutAgentCardSchema,
});

export const agentStartResultSchema = z.object({
  currentDirectory: z.string(),
  requestedLabel: z.string().nullable(),
  agentName: z.string().nullable(),
  projectPath: z.string(),
  harness: z.enum(LOCAL_AGENT_HARNESS_VALUES).nullable(),
  model: z.string().nullable(),
  provider: z.string().nullable(),
  agent: localAgentStatusSchema,
  exactTargetAgentId: z.string(),
  nextTargetLabel: z.string(),
});

export const currentSessionAttachResultSchema = z.object({
  currentDirectory: z.string(),
  externalSessionId: z.string(),
  transport: z.enum(["codex_app_server", "antigravity_acp", "tmux", "ghostty"]),
  harness: z.string().optional(),
  surface: z.string().optional(),
  agentId: z.string(),
  selector: z.string().nullable(),
  endpointId: z.string(),
  sessionId: z.string(),
});

export const askResultSchema = z.object({
  currentDirectory: z.string(),
  senderId: z.string(),
  targetAgentId: z.string().nullable(),
  targetSessionId: z.string().nullable().optional(),
  targetLabel: z.string().nullable(),
  replyToSessionId: z.string().nullable().optional(),
  usedBroker: z.boolean(),
  awaited: z.boolean(),
  waitStatus: z.enum(["not_requested", "acknowledged", "completed", "terminal", "pending"]).optional(),
  replyMode: z.enum(REPLY_MODE_VALUES).optional(),
  delivery: z.enum(REPLY_DELIVERY_VALUES).optional(),
  notification: z
    .object({
      method: z.literal("notifications/scout/reply"),
      status: z.enum(["scheduled", "not_scheduled"]),
    })
    .nullable()
    .optional(),
  conversationId: z.string().nullable(),
  messageId: z.string().nullable(),
  flight: flightSchema.nullable(),
  flightId: z.string().nullable(),
  output: z.string().nullable(),
  unresolvedTargetId: z.string().nullable(),
  unresolvedTargetLabel: z.string().nullable(),
  workItem: trackedWorkItemSchema.nullable(),
  workId: z.string().nullable(),
  workUrl: z.string().nullable(),
  ids: followIdsSchema.optional(),
  links: followLinksSchema.optional(),
  followUrl: z.string().nullable().optional(),
  targetDiagnostic: z.object({}).catchall(z.unknown()).nullable(),
  startSuggestion: startSuggestionSchema.nullable().optional(),
});

export const askReceiptSchema = z.object({
  recording: z.literal("recorded").optional(),
  workPageUnavailable: z.literal(true).optional(),
  machine: z.object({ host: z.string(), concerns: z.array(z.string()), running: z.string().optional() }).optional(),
  notificationStatus: z.enum(["not_requested", "requested_unconfirmed"]).optional(),
  workerInterrupted: z.boolean().optional(),
  executionResolution: z.object({ schemaVersion: z.literal("openscout.execution-resolution.v1") }).catchall(z.unknown()).optional(),
  completion: completionStateSchema.extend({ invocationId: z.string(), flightId: z.string() }).optional(),
  parentCompletion: z.object({ flightId: z.string(), revision: z.number().int().min(0) }).optional(),
  links: followLinksSchema.optional(),
  followUrl: z.string().nullable().optional(),
  ok: z.boolean(),
  state: z.enum(["queued", "completed", "failed", "ambiguous"]),
  ids: z.object({
    targetAgentId: z.string().optional(),
    sessionId: z.string().optional(),
    sessionAlias: z.string().optional(),
    invocationId: z.string().optional(),
    flightId: z.string().optional(),
    conversationId: z.string().optional(),
    messageId: z.string().optional(),
    workId: z.string().optional(),
    bindingRef: z.string().optional(),
  }),
  delivery: z.enum(REPLY_DELIVERY_VALUES).optional(),
  wait: z
    .object({
      status: z.enum(INLINE_ASK_WAIT_STATUSES),
      timeoutSeconds: z.number().positive(),
      flightState: z.string().optional(),
      taskOpen: z.boolean(),
      handedOffFromFlightId: z.string().optional(),
      error: z.string().optional(),
    })
    .optional(),
  notification: z
    .object({
      method: z.literal("notifications/scout/reply"),
      status: z.enum(["scheduled", "not_scheduled"]),
    })
    .optional(),
  candidates: z
    .array(
      z.object({
        selector: z.string(),
        agentId: z.string(),
        label: z.string().optional(),
      }),
    )
    .max(3)
    .optional(),
  contextSplice: z
    .object({
      bundleSha256: z.string(),
      totalBytes: z.number().int().nonnegative(),
      truncated: z.boolean(),
      items: z.array(
        z.object({
          kind: z.enum(["diff", "file"]),
          label: z.string(),
          sha256: z.string(),
          bytes: z.number().int().nonnegative(),
          originalBytes: z.number().int().nonnegative(),
          truncated: z.boolean(),
        }),
      ),
    })
    .optional(),
  waitCommand: z.string().optional(),
  waitHint: z.string().optional(),
  mode: z.literal("direct_fallback").optional(),
  fallbackReason: z.string().optional(),
  reply: z.string().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  exitCode: z.number().int().optional(),
  harness: z.string().optional(),
  model: z.string().optional(),
  projectPath: z.string().optional(),
  receiptPath: z.string().optional(),
  nativeSessionId: z.string().optional(),
  next: z
    .object({
      tool: z.enum(["agent_resolve", "agent_search", "agent_start"]),
      arguments: z.record(z.string(), z.unknown()),
      reason: z.string(),
    })
    .optional(),
  errorOrigin: z.enum(SCOUT_ERROR_ORIGINS).optional(),
  retryable: z.boolean().optional(),
  error: z
    .object({
      code: z.enum(ASK_ERROR_CODES),
      message: z.string(),
      reason: z.string().optional(),
      errorOrigin: z.enum(SCOUT_ERROR_ORIGINS).optional(),
      retryable: z.boolean().optional(),
    })
    .optional(),
});

export const invocationLookupResultSchema = z.object({
  currentDirectory: z.string(),
  flightId: z.string(),
  found: z.boolean(),
  waitStatus: z.enum(["not_requested", "completed", "terminal", "pending"]).optional(),
  terminal: z.boolean(),
  supersededByFlightId: z.string().optional(),
  flight: flightSchema.nullable(),
  /** The harness prompt that holds a waiting flight. Only the operator can answer it. */
  pendingPermission: z.object({
    requestId: z.string(),
    version: z.string().optional(),
    sessionId: z.string().optional(),
    decisions: z.array(z.string()).optional(),
    summary: z.string().optional(),
    auth: z.boolean(),
    actionUrl: z.string().optional(),
  }).optional(),
  lifecycle: invocationLifecycleSchema.nullable().optional(),
  output: z.string().nullable(),
  error: z.string().nullable(),
  errorOrigin: z.enum(SCOUT_ERROR_ORIGINS).optional(),
  retryable: z.boolean().optional(),
  ids: followIdsSchema.optional(),
  links: followLinksSchema.optional(),
  followUrl: z.string().nullable().optional(),
  waitCommand: z.string().optional(),
  waitHint: z.string().optional(),
});

export const workUpdateResultSchema = z.object({
  currentDirectory: z.string(),
  senderId: z.string(),
  usedBroker: z.boolean(),
  workItem: trackedWorkItemSchema.nullable(),
  workId: z.string().nullable(),
  workUrl: z.string().nullable(),
});

/**
 * The connection a tool call belongs to, when one server's tools serve many
 * connections (the shared HTTP server). Reply notifications go to that
 * connection, its flights are tracked per connection, and they stop when it
 * closes. Without a scope the server itself is the connection.
 */
export type ScoutMcpSessionScope = {
  notify: (params: ScoutReplyNotificationParams) => Promise<void>;
  lifetime: AbortSignal;
  flights: Set<string>;
};

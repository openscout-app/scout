import { registerOperatorHubTools } from "./operator-hub.ts";
import { boardInstructions, registerBoardApp } from "./apps/board-app.ts";
import { installScoutMcpToolAliases } from "./tool-aliases.ts";
import { installScoutMcpAppResultMeta, resolveScoutBuildChannel } from "./app-result-meta.ts";
import {
  buildScoutQueryDescription,
  deriveScoutQueryGrantsFromToolFilter,
  LOCAL_MCP_TOOL_GROUPS,
  resolveLocalMcpProfile,
  type LocalMcpProfile,
  type ScoutQueryGrant,
} from "./local-tool-profile.ts";
import {
  appendContextSpliceToBody,
  buildCallerContextSplice,
  ContextSpliceError,
} from "../lib/core/broker/context-splice.ts";
import { isRemoteA2AUrl } from "../lib/core/a2a/outbound.ts";
import { claimedSessionHarness, claimedSessionId, directoryAgentSenderId, isOperatorSenderId } from "../lib/core/broker/sender.js";
import { createHash, randomUUID } from "node:crypto";
import { CHECKPOINT_SHOW_MEDIA_TYPE, extractScoutSearchFilters, matchAndScoreSearchCandidate, normalizeScoutSearchScopes, normalizeScoutSearchTerms, parseRosterAddress, parseScoutSearchSinceMs, projectFlightBriefSummary, REPLY_POINTS_CAPABILITY, REPLY_POINT_LIMITS, REPLY_POINT_STANCES, resolveRuntimeProfileFromTo, SCOUT_ASSISTANT_WAKE_MODES, SCOUT_SEARCH_STATES, SCOUT_SEARCH_TRANSPORTS, sortScoutSearchResults, validateTaskAsk, validateTaskReply, WORK_PLAN_MODES, type AgentRosterTag, type ScoutSearchResultItem, type ScoutSearchScope, type ScoutSearchScopeStatus, type ScoutTaskReply, type WorkPlanSpec, type WorkRunSummary, type WorkStartResponse } from "@openscout/protocol";
import { execSystemFile } from "@openscout/runtime/setup";
import { isLoopbackProofOrigin, requestScoutBrokerJson, ScoutBrokerHttpError, type BrokerBriefPayload } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";
import { readTaskImage } from "../cli/task-image.ts";
import { prepareDecision, readDecisionFile } from "../cli/decision-file.ts";
import { readBrokerDecisions, renderDecisionView } from "../cli/commands/decision.ts";
import { readTaskCallbackFile, resolveMcpPromptBody } from "../cli/input-file.ts";
import {
  assertBrokerNodeCapability,
  BrokerTransientError,
  classifyAskReceiptErrorOrigin,
  formatTargetHarnessError,
  isBrokerTransientFailure,
  SCOUT_ERROR_ORIGINS,
} from "../lib/core/broker/broker-capability.ts";
import {
  executeDirectHarnessFallback,
  canRetryLocalAsk,
  resolveDirectHarnessFallbackPlan,
  type DirectHarnessRunner,
  type FallbackRunReporter,
} from "../lib/core/broker/direct-fallback.ts";
import { askRuntimeWithRetry, type AskRuntimeRetryOptions } from "../lib/core/broker/ask-runtime-retry.ts";
import {
  lookupScoutAskRequestReceipt,
  recoverScoutAskRequestReceipt,
  resolveEffectiveAskRequesterId,
  resolveWaitReceiptRequesterCandidates,
} from "../lib/core/broker/request-receipt.ts";
import { reportFallbackRun, requireScoutDirectory, replyToScoutTask } from "../lib/core/broker/service.ts";
import { setShowVisibility, showVisibilityId } from "../lib/core/broker/show-visibility.ts";
import { skillClient, skillAskReceipt } from "../lib/core/broker/skill-client.ts";
import { registerFlightCancelTool } from "./flight-cancel.ts";
import { registerVercelBoardDispatcherTool, registerVercelBoardPlanTool } from "./vercel-board-plan.ts";
import { registerCodexCanvas } from "./codex-canvas.ts";
import { readBoardForTool, registerBoardTools, type BoardToolDeps } from "./board-tools.ts";
import { cancelScoutFlight } from "../lib/core/broker/service.ts";
import { createCliSpineClient } from "../lib/core/broker/spine-client.ts";
import { registerIntegrationTools } from "./integrations.ts";
import { registerDiffTools } from "./diff-tools.ts";
import { registerBrowserTools } from "./browser-tools.ts";
import { registerComputerTools } from "./computer-tools.ts";
import { registerMemoryTools } from "./memory-tools.ts";
import { registerWindowTools } from "./window-tools.ts";
import {
  deriveFlightLifecycle,
  detectBeforeAfterPairs,
  extractSafeFilePaths,
  isSafePreviewPath,
  mergeFlightTailEvents,
  readSafeArtifactPreview,
  registerScoutMcpApps,
  SCOUT_DECISION_TOOL_META,
  SCOUT_FLIGHT_TAIL_TOOL_META,
  SCOUT_RADAR_TOOL_META,
  SCOUT_ROOMS_TOOL_META,
  SCOUT_SHOW_PREVIEW_TOOL_META,
  synthesizeFlightLifecycleEvents,
  truncatePrompt,
  type ScoutMcpAppFlightSummary,
  type ScoutMcpAppWorkArtifact,
  type ScoutMcpAppWorkSnapshot,
} from "./mcp-apps.ts";
import { loadScoutMeshOverview, renderScoutMeshOverviewLines, type ScoutMeshMachine, type ScoutMeshOverview } from "../lib/core/mesh/overview.ts";
import { loadScoutMachineInventory } from "../lib/core/mesh/recent.ts";
import { resolveScoutMachines } from "../lib/core/mesh/machine-selector.ts";
import { loadCliCrewWhoAmISummary, resolveCliCrewRoleForAsk } from "../lib/core/crew/service.ts";
import type { CrewRoleAskResolution } from "@openscout/runtime/crew";
import {
  detectCurrentLiveTerminalSession,
  type LiveTerminalDetection,
  type LiveTerminalSession,
} from "@openscout/runtime/harnesses";
import { registerChatListeningTools } from "./chat-listening-tools.ts";
import { DEFINED_OPERATIONS } from "@openscout/runtime/operations";
import { registerOperationTools } from "./operation-tools.ts";
import { chatListeningRequest } from "../cli/commands/chat-listening.ts";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  BUILT_IN_AGENT_DEFINITION_IDS,
  deriveWorkTopology,
  diagnoseAgentIdentity,
  flightCompletion,
  flightSessionTrace,
  FLIGHT_WAITING_ON_KINDS,
  normalizeWorkTopologyPhase,
  type ScoutCompletionReply,
  type WorkTopologyMember,
  formatMinimalAgentIdentity,
  normalizeAgentSelectorSegment,
  parseScoutRuntimeSpec,
  parseAgentIdentity,
  parseScoutComposerRouteTarget,
  normalizeScoutLaunchableHarness,
  SCOUT_LAUNCHABLE_HARNESSES,
  SCOUT_RUNTIME_HARNESS_ALIASES,
  SCOUT_REASONING_EFFORTS,
  SCOUT_RESERVED_RUNTIME_PROFILE_IDS,
  validateScoutAgentNameForWrite,
  type AgentIdentityCandidate,
  type AgentState,
  type AgentHarness,
  type ScoutAgentCard,
  type ScoutDeliverRequest,
  type ScoutReplyContext,
  type RouteAliasBinding,
  type RouteAliasResolveResult,
  type CrewWhoAmISummary,
  NORMALIZED_SESSION_LIMITS,
  normalizedSessionJsonSchemas,
  OBSERVED_SESSION_BRIEF_SCHEMA,
  OBSERVED_SESSION_FLEET_RADAR_SCHEMA,
  OBSERVED_SESSION_RADAR_SCHEMA,
  ORCHESTRATION_ROLE_IDS,
  SessionRawRefSchema,
  type NormalizedSession,
  type SessionRawRef,
  type SessionRawSlice,
  type ObservedSessionBrief,
  type ObservedSessionFleetRadar,
  type ObservedSessionRadar,
  type ProviderExecutionIdentity,
} from "@openscout/protocol";
import {
  buildRelayAgentInstance,
  findNearestProjectRoot,
  loadResolvedRelayAgents,
  type ResolvedRelayAgentConfig,
  reporterHarness,
  submitDiagnosticReport,
  type DiagnosticOptions,
  type DiagnosticReceipt,
} from "@openscout/runtime/setup";
import {
  CODING_AGENT_DETECTION_HINTS,
  createScoutComputerClient,
  createScoutWindowManager,
  detectCodingAgentHost,
  detectRexBlockHarness,
} from "@openscout/runtime";
import { resolveHost, resolveOperatorName, resolveWebPort } from "@openscout/runtime/config";
import { hostname } from "node:os";
import { announcementInput, announcementResult } from "@openscout/runtime/client";
import { sendAnnouncement } from "../lib/announce.ts";
import { sendOperatorNotification } from "../lib/notify.ts";
import * as z from "zod/v4";

import {
  createScoutAgentCard,
  upScoutAgent,
  type ScoutAgentStatus,
} from "../lib/core/agents/service.ts";
import {
  askScoutAgentById,
  askScoutQuestion,
  askScoutSessionById,
  attachScoutManagedLocalSession,
  describeScoutChannelRead,
  listScoutAgents,
  loadScoutFlight,
  loadScoutInvocationLifecycle,
  loadScoutInvocationSnapshot,
  loadScoutBrokerContext,
  loadScoutMessages,
  readScoutBrokerFeed,
  readScoutLabelFeed,
  readScoutLabelBrief,
  readScoutLabelCancelTargets,
  resolveScoutBrokerUrl,
  loadScoutRosterTags,
  resolveScoutSenderId,
  sendScoutMessage,
  sendScoutMessageToAgentIds,
  replyToScoutMessage,
  type OutgoingAttachmentInput,
  type ScoutManagedLocalSessionAttachment,
  updateScoutWorkItem,
  moveScoutWorkItem,
  claimScoutWorkItem,
  planScoutWorkSwarm,
  checkpointScoutWorkItem,
  readScoutBoard,
  retryScoutWorkItem,
  planScoutBoardTasks,
  readScoutBoardDispatcher,
  explainScoutBoardDispatch,
  reviewScoutWorkMove,
  readScoutWorkLifecycles,
  readScoutDerivedRecord,
  writeScoutDerivedRecord,
  readScoutDerivedPending,
  isScoutFlightWaitTimeoutError,
  ScoutFlightWaitError,
  waitForScoutFlight,
  type ScoutAskByIdResult,
  type ScoutAskResult,
  type ScoutAgentBrokerFeed,
  type ScoutFlightHandoffEvent,
  type ScoutFlightRecord,
  type ScoutInvocationLifecycleRecord,
  type ScoutLabelBrief,
  type ScoutLabelCancelTarget,
  type ScoutLabelFeed,
  type ScoutBrokerMessageRecord,
  type ScoutMessagePostResult,
  type ScoutReplyPostResult,
  type ScoutTrackedWorkItem,
  type ScoutWorkItemUpdate,
  type ScoutWorkItemInput,
  type ScoutStructuredMessagePostResult,
  type ScoutWhoEntry,
} from "../lib/core/broker/service.ts";
import {
  readScoutTailEvents,
  type ScoutTailRecentResult,
  type TailEvent,
  type TailEventKind,
} from "../lib/core/tail/service.ts";
import {
  scoutAskHandler as defaultScoutAskHandler,
  type ScoutAskHandler,
} from "../lib/core/broker/ask.ts";
import {
  ASK_ERROR_CODES,
  INLINE_ASK_WAIT_STATUSES,
  nativeSessionUuid,
  type ScoutAskCommand,
  type ScoutAskReplyMode,
  type ScoutAskReceipt,
} from "../lib/core/broker/ask-types.ts";
import {
  DEFAULT_INLINE_ASK_TIMEOUT_SECONDS,
  MAX_INLINE_ASK_TIMEOUT_SECONDS,
  waitInlineForAskReceipt,
} from "../lib/core/broker/ask-inline.ts";
import { classifySendInteraction } from "../lib/core/broker/send-interaction.ts";
import { SCOUT_APP_VERSION } from "../lib/shared/product.ts";
import { MCP_FEEDBACK_GUIDE } from "../lib/shared/issue-feedback.ts";
import { registerAttachmentReaderTool } from "./attachment-reader.ts";
import { herdrWorkspacesDependencies, registerHerdrWorkspaceTools } from "./herdr-workspaces.ts";
import { registerRoutingTools, routingToolDependencies } from "./routing-tools.ts";
import { registerRouteContext } from "./route-context.ts";
import { routeContextDependencies } from "../lib/core/mesh/route-context.ts";
import { registerSessionSendTool, sessionSendDependencies } from "./session-send.ts";
import { registerSessionDiscoveryTools, sessionDiscoveryDependencies } from "./session-discovery.ts";
import { registerSessionRenameTools } from "./session-rename.ts";
import { waitForStdioServerClosure } from "./stdio-server-lifecycle.ts";
import {
  readNormalizedSession,
  readObservedSessionBrief,
  readObservedSessionFleetRadar,
  readObservedSessionRadar,
  readSessionRawSlice,
  type ReadNormalizedSessionOptions,
  type ReadObservedSessionBriefOptions,
  type ReadObservedSessionFleetRadarOptions,
  type ReadObservedSessionRadarOptions,
} from "../cli/runtime-read.ts";
import {
  readProviderUsage,
} from "../cli/commands/providers.ts";
import type { ProviderUsageReport } from "../lib/core/providers/usage-report.ts";
import {
  readProviderUsageAllHosts,
  readProviderUsageOnMachine,
  renderFleetProviderUsageText,
  type FleetProviderUsageReport,
  type MachineProviderUsageResult,
} from "../lib/core/mesh/provider-quotas.ts";
import {
  executeProvidersAction,
  readProvidersAdvice,
  readProvidersSnapshot,
  renderProvidersActionText,
  resolveExplicitSessionId,
  type ProvidersActionInput,
} from "../lib/core/providers/providers-service.ts";
import {
  addressListQueryInputSchema,
  addressPreviewGrantQueryInputSchema,
  addressPreviewSetQueryInputSchema,
  addressPreviewUngrantQueryInputSchema,
  addressPreviewUnlistQueryInputSchema,
  createAddressQueryService,
  type AddressQueryServiceDeps,
} from "./address-service.ts";
import {
  createToolUseQueryOperations,
  describeScoutQueryApi,
  runScoutQuery,
  SCOUT_QUERY_DESCRIBE_SECTIONS,
  ScoutQueryOperationError,
  type ScoutQueryOperation,
  type ToolUseCodeModeDeps,
} from "./code-mode.ts";
import { renderObservedSessionFleetRadar } from "../cli/commands/radar.ts";
import { renderSessionRadarText, sessionRadarRef } from "./radar-text.ts";
import { registerExecuteTool } from "./execute-tool.ts";
import { renderObservedSessionBrief } from "../cli/commands/peek.ts";
import { parseRadarSinceSeconds, resolveRadarProjectFilter } from "../cli/options.ts";

const AGENT_STATE_VALUES = [
  "offline",
  "idle",
  "active",
  "waiting",
  "discovered",
] as const;
const REGISTRATION_KIND_VALUES = [
  "broker",
  "configured",
  "discovered",
] as const;
const RESOLVE_KIND_VALUES = ["resolved", "ambiguous", "unresolved"] as const;
const MESSAGE_ROUTE_KIND_VALUES = ["dm", "channel", "broadcast"] as const;
const MESSAGE_ROUTING_ERROR_VALUES = [
  "missing_destination",
  "multi_target_requires_explicit_channel",
] as const;
const REPLY_MODE_VALUES = ["none", "inline", "notify"] as const;
const REPLY_DELIVERY_VALUES = ["none", "inline", "mcp_notification"] as const;
const LOCAL_AGENT_HARNESS_VALUES = SCOUT_LAUNCHABLE_HARNESSES;
const TAIL_EVENT_KIND_VALUES = [
  "user",
  "assistant",
  "tool",
  "tool-result",
  "system",
  "other",
] as const;
const DEFAULT_ASK_ACK_TIMEOUT_SECONDS = DEFAULT_INLINE_ASK_TIMEOUT_SECONDS;
export const SCOUT_MCP_UI_META_KEY = "openscout/ui";

const scoutAgentNameInputSchema = z.string().min(1).superRefine((value, context) => {
  const result = validateScoutAgentNameForWrite(value);
  if (!result.ok) {
    context.addIssue({ code: "custom", message: result.message });
  }
});

type SearchableAgentState = (typeof AGENT_STATE_VALUES)[number];
type SearchRegistrationKind = (typeof REGISTRATION_KIND_VALUES)[number];

function normalizeSearchableAgentState(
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

type ScoutMcpToolIconMeta = {
  kind: "semantic";
  name: "agent";
  fallbackGlyph: "@";
};

type ScoutMcpAgentAvatarMeta = {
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

type ScoutMcpReplyMode = (typeof REPLY_MODE_VALUES)[number];

type ScoutFollowPreferredView = "tail" | "session" | "chat" | "work";

type ScoutFollowIds = {
  flightId: string | null;
  invocationId: string | null;
  conversationId: string | null;
  workId: string | null;
  sessionId?: string | null;
  targetAgentId: string | null;
};

type ScoutFollowLinks = {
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

type ScoutReplyNotificationParams = {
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

const scoutAgentToolIconMeta: ScoutMcpToolIconMeta = {
  kind: "semantic",
  name: "agent",
  fallbackGlyph: "@",
};

const scoutAgentAvatarMeta: ScoutMcpAgentAvatarMeta = {
  kind: "agent-avatar",
  monogramField: "displayName",
  fallbackField: "handle",
  colorSeedField: "agentId",
  fallbackGlyph: "@",
};

// Host UIs can use this private extension to power live agent pickers until
// MCP standardizes dynamic completion directly on tool arguments.
function createAgentPickerFieldMeta(input: {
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

function createToolUiMeta(fields?: Record<string, ScoutMcpAgentPickerFieldMeta>) {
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

function defaultMcpSenderId(env: NodeJS.ProcessEnv): string | undefined {
  const replyContext = parseScoutReplyContextFromEnv(env);
  const activeAgentId = replyContext?.toAgentId?.trim();
  if (activeAgentId) {
    return activeAgentId;
  }

  // Defer to the shared sender resolver so MCP clients resolve to their
  // explicit OPENSCOUT_AGENT, nearest project agent, or non-person agent
  // identity rather than claiming "operator" without an operator key.
  return undefined;
}

const isMcpOperatorSender = isOperatorSenderId;
const mcpSessionAgentId = directoryAgentSenderId;

async function resolveMcpSenderId(
  deps: Pick<ScoutMcpDependencies, "resolveSenderId">,
  senderId: string | null | undefined,
  currentDirectory: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return deps.resolveSenderId(
    senderId ?? defaultMcpSenderId(env),
    currentDirectory,
    env,
  );
}

const targetLabelInputSchema = z
  .string()
  .describe("Scout agent handle to contact when a specific target is known, such as @talkie, or a saved situated target such as target:talkie or ⌖talkie. For fresh capability work prefer projectPath plus optional harness; do not guess generic handles like claude.main. Treat harness/model/profile as instance constraints, not the base agent identity.")
  .optional();

const targetAgentIdInputSchema = z
  .string()
  .describe("Exact Scout agent/card id when already known, such as talkie.master.mini. This is not a session target; use targetSessionId for exact prior context.")
  .optional();

const targetSessionIdInputSchema = z
  .string()
  .describe("Exact Scout session to continue: a copyable session address (sess.<token>@<host>, from `scout session address` or a receipt's targetSessionAddress / returnAddress.sessionAddress) or a session id. Agent-card targets create fresh sessions; pass targetSessionId only when you intentionally want prior context from a specific CODEX_THREAD_ID or attached runtime session. An address never falls back to a fresh session.")
  .optional();

const projectPathInputSchema = z
  .string()
  .min(1)
  .describe("Project root to ask when you do not have a specific agent in mind; pair with harness when the capability matters. Scout resolves or creates the concrete worker and returns durable follow-up handles.")
  .optional();

const mentionAgentIdsInputSchema = z
  .array(z.string())
  .describe("Exact Scout agent ids to target directly when you already know them")
  .optional();

const attachmentsInputSchema = z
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

type InternalAgentDirectoryEntry = {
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

type ScoutMcpDependencies = {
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
  planWorkSwarm?: typeof planScoutWorkSwarm;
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
      waitUntil?: "acknowledged" | "completed";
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

const flightSchema = z.object({
  id: z.string(),
  sessionId: z.string().optional(),
  waitingOn: z.object({
    kind: z.enum(FLIGHT_WAITING_ON_KINDS), summary: z.string(), since: z.number(),
    requestRef: z.string().optional(), replyMessageId: z.string().optional(),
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

const invocationLifecycleSchema = z.object({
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

const labelBriefFlightSchema = z.object({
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

const labelBriefWorkItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  state: z.string(),
  ownerId: z.string().nullable(),
  nextMoveOwnerId: z.string().nullable(),
  summary: z.string().nullable(),
  labels: z.array(z.string()),
  updatedAt: z.number(),
});

const labelBriefSchema = z.object({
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

const labelFeedEventSchema = z.object({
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

const labelFeedSchema = z.object({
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

const trackedWorkItemSchema = z.object({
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

const workItemInputSchema = z.object({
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

const waitingOnSchema = z.object({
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

const progressSchema = z.object({
  completedSteps: z.number().optional(),
  totalSteps: z.number().optional(),
  checkpoint: z.string().optional(),
  summary: z.string().optional(),
  percent: z.number().optional(),
});

const workItemUpdateSchema = z.object({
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

const agentCandidateSchema = z.object({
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

const scoutReturnAddressSchema = z.object({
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

const scoutAgentCardLifecycleSchema = z.object({
  kind: z.enum(["persistent", "one_time"]),
  createdAt: z.number().optional(),
  createdById: z.string().optional(),
  expiresAt: z.number().optional(),
  maxUses: z.number().optional(),
  inboxConversationId: z.string().optional(),
});

const scoutAgentCardSchema = z.object({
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

const localAgentStatusSchema = z.object({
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

const crewSlotProfileSchema = z.object({
  id: z.string(),
  label: z.string(),
  economics: z.string(),
  posture: z.string(),
});

const crewWhoAmISummarySchema = z.object({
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

const whoAmISchema = z.object({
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

const brokerMessageSchema = z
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

const messagesInboxResultSchema = z.object({
  currentDirectory: z.string(),
  brokerUrl: z.string(),
  senderId: z.string(),
  limit: z.number(),
  since: z.number().nullable(),
  messages: z.array(brokerMessageSchema),
});

const channelReadFailure = "Channel history is unavailable. Try again.";

const messagesChannelResultSchema = z.object({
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

const brokerFeedRecordSchema = z.record(z.string(), z.unknown());

const brokerFeedItemSchema = z.object({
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

const brokerFeedSchema = z.object({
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

const tailEventSchema = z.object({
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

const tailEventsResultSchema = z.object({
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

const searchResultSchema = z.object({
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

const resolveResultSchema = z.object({
  currentDirectory: z.string(),
  label: z.string(),
  kind: z.enum(RESOLVE_KIND_VALUES),
  candidate: agentCandidateSchema.nullable(),
  candidates: z.array(agentCandidateSchema),
});

const startSuggestionSchema = z.object({
  tool: z.literal("agent_start"),
  targetLabel: z.string().nullable(),
  agentName: z.string().nullable(),
  harness: z.enum(LOCAL_AGENT_HARNESS_VALUES).nullable(),
  model: z.string().nullable(),
  projectPath: z.string(),
  currentDirectory: z.string(),
});

const followIdsSchema = z.object({
  flightId: z.string().nullable(),
  invocationId: z.string().nullable(),
  conversationId: z.string().nullable(),
  workId: z.string().nullable(),
  sessionId: z.string().nullable(),
  targetAgentId: z.string().nullable(),
});

const followLinksSchema = z.object({
  follow: z.string().nullable().describe("Share this URL with the user as 'Follow the task'. Opens the work ticket when available."),
  tail: z.string().nullable().describe("Secondary diagnostic view of session events; use the work ticket for task progress."),
  session: z.string().nullable(),
  chat: z.string().nullable(),
  work: z.string().nullable().describe("Durable work ticket: request, status, progress, and results. Preferred user-facing task link."),
  agent: z.string().nullable(),
  observe: z.string().nullable(),
  swarm: z.string().nullable().optional().describe("Swarm board view for a plan envelope or a parent's fanned-out children. Share it as 'Follow the swarm'."),
});

const sendRoutingAdviceSchema = z.object({
  code: z.enum(MESSAGE_ROUTING_ERROR_VALUES),
  summary: z.string(),
  nextAction: z.string(),
});

const sendResultSchema = z.object({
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

const operatorSignalResultSchema = z.object({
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

const nonBlankToolStringSchema = z.string().refine(
  (value) => value.trim().length > 0,
  { message: "Must contain non-whitespace text" },
).transform((value) => value.trim());

const completionIdentitySchema = z.object({
  invocationId: z.string().min(1).regex(/\S/),
  flightId: z.string().min(1).regex(/\S/),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
const completionReplySchema = completionIdentitySchema.extend({ kind: z.enum(["progress", "final"]) });
const completionRequestSchema = z.object({ mode: z.literal("explicit") });
const completionRelationSchema = z.object({
  parentFlightId: nonBlankToolStringSchema,
  kind: z.enum(["joined", "continuation"]),
});
const completionStateSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().min(0),
  obligations: z.array(z.object({
    invocationId: z.string(), flightId: z.string(), kind: z.enum(["joined", "continuation"]),
  })),
  awaitingFinal: z.boolean().optional(),
});

const replyContextSchema = z.object({
  completion: completionIdentitySchema.optional(),
  mode: z.literal("broker_reply"),
  fromAgentId: z.string(),
  toAgentId: z.string(),
  conversationId: z.string(),
  messageId: z.string(),
  replyToMessageId: z.string(),
  replyPath: z.enum(["final_response", "mcp_reply"]),
  action: z.string().optional(),
  turn: z.object({ credential: z.string(), flightId: z.string(), expiresAt: z.number() }).optional()
    .describe("The runtime-issued turn credential. Present it with an action taken for the asker."),
});

const currentReplyContextResultSchema = z.object({
  active: z.boolean(),
  context: replyContextSchema.nullable(),
});

const replyResultSchema = z.object({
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

const cardCreateResultSchema = z.object({
  currentDirectory: z.string(),
  senderId: z.string(),
  card: scoutAgentCardSchema,
});

const agentStartResultSchema = z.object({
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

const currentSessionAttachResultSchema = z.object({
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

const askResultSchema = z.object({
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

const askReceiptSchema = z.object({
  recording: z.literal("recorded").optional(),
  workPageUnavailable: z.literal(true).optional(),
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

const invocationLookupResultSchema = z.object({
  currentDirectory: z.string(),
  flightId: z.string(),
  found: z.boolean(),
  waitStatus: z.enum(["not_requested", "completed", "terminal", "pending"]).optional(),
  terminal: z.boolean(),
  flight: flightSchema.nullable(),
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

const workUpdateResultSchema = z.object({
  currentDirectory: z.string(),
  senderId: z.string(),
  usedBroker: z.boolean(),
  workItem: trackedWorkItemSchema.nullable(),
  workId: z.string().nullable(),
  workUrl: z.string().nullable(),
});


function parseScoutReplyContextFromEnv(env: NodeJS.ProcessEnv): ScoutReplyContext | null {
  const contextFile = env.OPENSCOUT_REPLY_CONTEXT_FILE?.trim();
  if (contextFile) {
    try {
      const rawFileJson = readFileSync(contextFile, "utf8").trim();
      if (rawFileJson) {
        const parsed = JSON.parse(rawFileJson) as Partial<ScoutReplyContext>;
        if (isScoutReplyContext(parsed)) {
          return parsed;
        }
      }
    } catch {
      // A missing or partially-written reply context file just means there is no
      // active broker reply turn for this long-lived MCP server right now.
    }
  }

  const rawJson = env.OPENSCOUT_REPLY_CONTEXT?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as Partial<ScoutReplyContext>;
      if (isScoutReplyContext(parsed)) {
        return parsed;
      }
    } catch {
      return null;
    }
  }

  const mode = env.OPENSCOUT_REPLY_MODE?.trim();
  const fromAgentId = env.OPENSCOUT_REPLY_FROM_AGENT_ID?.trim();
  const toAgentId = env.OPENSCOUT_REPLY_TO_AGENT_ID?.trim();
  const conversationId = env.OPENSCOUT_REPLY_CONVERSATION_ID?.trim();
  const messageId = env.OPENSCOUT_REPLY_MESSAGE_ID?.trim();
  const replyToMessageId = env.OPENSCOUT_REPLY_TO_MESSAGE_ID?.trim() || messageId;
  const replyPath = env.OPENSCOUT_REPLY_PATH?.trim() || "mcp_reply";
  if (mode === "broker_reply" && fromAgentId && toAgentId && conversationId && messageId && replyToMessageId && (replyPath === "final_response" || replyPath === "mcp_reply")) {
    return {
      mode: "broker_reply",
      fromAgentId,
      toAgentId,
      conversationId,
      messageId,
      replyToMessageId,
      replyPath,
      ...(env.OPENSCOUT_REPLY_ACTION?.trim() ? { action: env.OPENSCOUT_REPLY_ACTION.trim() as ScoutReplyContext["action"] } : {}),
    };
  }

  return null;
}

function isScoutReplyContext(value: Partial<ScoutReplyContext>): value is ScoutReplyContext {
  return value.mode === "broker_reply"
    && typeof value.fromAgentId === "string"
    && value.fromAgentId.length > 0
    && typeof value.toAgentId === "string"
    && value.toAgentId.length > 0
    && typeof value.conversationId === "string"
    && value.conversationId.length > 0
    && typeof value.messageId === "string"
    && value.messageId.length > 0
    && typeof value.replyToMessageId === "string"
    && value.replyToMessageId.length > 0
    && (value.replyPath === "final_response" || value.replyPath === "mcp_reply");
}

function createTextContent(value: unknown): [{ type: "text"; text: string }] {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

function createPlainTextContent(
  text: string,
): [{ type: "text"; text: string }] {
  return [{ type: "text", text }];
}

type SendRoutingAdvice = z.infer<typeof sendRoutingAdviceSchema>;

function buildSendRoutingAdvice(
  routingError: string | null | undefined,
): SendRoutingAdvice | null {
  if (routingError === "missing_destination") {
    return {
      code: "missing_destination",
      summary: "no destination",
      nextAction:
        "Pass one targetAgentId or targetLabel for a DM, or pass channel for a group update.",
    };
  }
  if (routingError === "multi_target_requires_explicit_channel") {
    return {
      code: "multi_target_requires_explicit_channel",
      summary: "multiple targets need an explicit channel",
      nextAction:
        "Pass channel for group coordination, or send separate one-target DMs.",
    };
  }
  return null;
}

function isSessionObserveUrl(url: string | null | undefined): boolean {
  if (!url) {
    return false;
  }
  try {
    const pathname = new URL(url).pathname;
    return pathname.startsWith("/sessions/")
      || /\/agents\/[^/]+\/sessions\//.test(pathname);
  } catch {
    return url.startsWith("/sessions/")
      || /\/agents\/[^/]+\/sessions\//.test(url);
  }
}

function renderSwarmLinkText(links: ScoutFollowLinks | undefined): string {
  return links?.swarm ? ` Follow the swarm: ${links.swarm}` : "";
}

function renderFollowLinkText(result: {
  followUrl?: string | null;
  links?: ScoutFollowLinks;
}): string {
  return renderPrimaryFollowLinkText(result) + renderSwarmLinkText(result.links);
}

function renderPrimaryFollowLinkText(result: {
  followUrl?: string | null;
  links?: ScoutFollowLinks;
}): string {
  const workUrl = result.links?.work;
  if (workUrl) {
    return ` Follow the task: ${workUrl}`;
  }
  const observeUrl = result.links?.observe ?? result.followUrl ?? null;
  const tailUrl = result.links?.tail ?? null;
  const observeLabel = isSessionObserveUrl(observeUrl)
    ? "Observe session"
    : "Observe agent";
  if (observeUrl && tailUrl && tailUrl !== observeUrl) {
    return ` ${observeLabel}: ${observeUrl} Scout tail: ${tailUrl}`;
  }
  if (observeUrl) {
    return ` ${observeLabel}: ${observeUrl}`;
  }
  if (tailUrl) {
    return ` Scout tail: ${tailUrl}`;
  }
  return "";
}

function renderMcpSendSummary(result: {
  senderId?: string;
  interaction?: "work" | "message";
  usedBroker: boolean;
  conversationId: string | null;
  messageId: string | null;
  invokedTargetIds: string[];
  unresolvedTargetIds: string[];
  routingError: string | null;
  targetDiagnostic?: Record<string, unknown> | null;
  startSuggestion?: ScoutMcpStartSuggestion | null;
  routingAdvice?: SendRoutingAdvice | null;
  flightId?: string | null;
  invocationId?: string | null;
  replyMode?: "notify" | "none" | null;
  notification?: { status: string } | null;
  wake?: boolean;
  followUrl?: string | null;
}): string {
  if (!result.usedBroker) {
    return result.interaction === "work"
      ? "Scout broker is not reachable; tracked send was not created."
      : "Scout broker is not reachable; message was not sent.";
  }
  if (result.routingError) {
    const advice = result.routingAdvice ?? buildSendRoutingAdvice(result.routingError);
    if (advice) {
      return `Message was not sent: ${advice.summary}. ${advice.nextAction}`;
    }
    return `Message was not sent: ${result.routingError}.`;
  }
  if (result.unresolvedTargetIds.length > 0) {
    return renderUnroutedTargetSummary({
      kind: "Message",
      target: result.unresolvedTargetIds.join(", "),
      targetDiagnostic: result.targetDiagnostic,
      startSuggestion: result.startSuggestion,
    });
  }
  if (result.interaction === "work") {
    const target = result.invokedTargetIds[0] ?? "target";
    const details = [
      result.invocationId ? `invocation ${result.invocationId}` : null,
      result.flightId ? `flight ${result.flightId}` : null,
    ].filter(Boolean).join(", ");
    const detailText = details ? `; ${details}` : "";
    const route = result.conversationId ? ` in ${result.conversationId}` : "";
    const followText = renderFollowLinkText(result);
    const followHint = result.flightId
      ? ` Follow with wait flightId=${result.flightId}.`
      : "";
    if (result.replyMode === "none") {
      return `Tracked send to ${target}${detailText}${route}. Completion notifications suppressed; the result stays tracked.${followHint}${followText}`;
    }
    const notificationText = result.notification?.status === "scheduled"
      ? " An MCP reply notification is scheduled."
      : "";
    const requester = result.senderId ?? "the requester";
    return `Tracked send to ${target}${detailText}${route}. Completion will be reported back to ${requester}; a requested callback is not proof of receipt.${notificationText}${followHint}${followText}`;
  }
  const destination = result.invokedTargetIds.length > 0
    ? ` to ${result.invokedTargetIds.join(", ")}`
    : "";
  const route = result.conversationId ? ` in ${result.conversationId}` : "";
  const message = result.messageId ? ` (${result.messageId})` : "";
  const followText = renderFollowLinkText(result);
  const wakeText = result.wake && result.flightId
    ? ` Wake queued as ${result.flightId}.${followText}`
    : result.flightId
    ? ` Dispatch queued as ${result.flightId}.${followText}`
    : "";
  return `Message sent${destination}${route}${message}.${wakeText}`;
}

function renderMcpAskSummary(result: {
  usedBroker: boolean;
  targetAgentId: string | null;
  targetLabel: string | null;
  flightId: string | null;
  workId: string | null;
  unresolvedTargetId: string | null;
  unresolvedTargetLabel: string | null;
  output: string | null;
  delivery?: string;
  notification?: { status: string } | null;
  waitStatus?: string;
  flight?: ScoutFlightRecord | null;
  followUrl?: string | null;
  links?: ScoutFollowLinks;
  targetDiagnostic?: Record<string, unknown> | null;
  startSuggestion?: ScoutMcpStartSuggestion | null;
}): string {
  if (!result.usedBroker) {
    return "Scout broker is not reachable; ask was not sent.";
  }
  const unresolved = result.unresolvedTargetId ?? result.unresolvedTargetLabel;
  if (unresolved) {
    return renderUnroutedTargetSummary({
      kind: "Ask",
      target: unresolved,
      targetDiagnostic: result.targetDiagnostic,
      startSuggestion: result.startSuggestion,
    });
  }
  const target = result.targetAgentId ?? result.targetLabel ?? "target";
  const details = [
    result.flightId ? `flight ${result.flightId}` : null,
    result.workId ? `work ${result.workId}` : null,
  ].filter(Boolean);
  const detailText = details.length > 0 ? `; ${details.join(", ")}` : "";
  const followText = renderFollowLinkText(result);
  if (result.waitStatus === "pending" && result.flightId) {
    const state = result.flight?.state ? ` ${result.flight.state}` : "";
    return `Ask dispatch is still${state}; use wait with flightId=${result.flightId}.${followText}`;
  }
  if (result.waitStatus === "acknowledged" && result.flightId) {
    const state = result.flight?.state ? ` ${result.flight.state}` : "";
    return `Ask acknowledged${state}; use wait with flightId=${result.flightId}.${followText}`;
  }
  if (result.output) {
    return result.output;
  }
  if (result.notification?.status === "not_scheduled" && result.flightId) {
    return `Ask sent to ${target}${detailText}; MCP notification was not scheduled. Use wait with flightId=${result.flightId}.${followText}`;
  }
  if (result.delivery === "mcp_notification") {
    return `Ask sent to ${target}; reply will be delivered by MCP notification${detailText}.${followText}`;
  }
  return `Ask sent to ${target}${detailText}.${followText}`;
}

const DEFAULT_REACTIVE_WAIT_TIMEOUT_SECONDS = 1800;

function buildReactiveWaitGuidance(flightId: string): {
  waitCommand: string;
  waitHint: string;
} {
  const waitCommand = `scout wait ${flightId} --timeout ${DEFAULT_REACTIVE_WAIT_TIMEOUT_SECONDS}`;
  return {
    waitCommand,
    waitHint: `For waits >90s without polling loops, run \`${waitCommand}\` in the background (run_command / bash background) so your harness wakes you reactively on completion, or call wait again.`,
  };
}

function renderMcpAskPrimitiveSummary(receipt: ScoutAskReceipt): string {
  if (receipt.mode === "direct_fallback") {
    if (receipt.reply?.trim()) {
      return receipt.reply.trim();
    }
    if (receipt.stderr?.trim()) {
      return receipt.stderr.trim();
    }
    return `Direct local ${receipt.harness ?? "harness"} fallback ${receipt.ok ? "completed" : `exited with code ${receipt.exitCode ?? 1}`}.`;
  }
  const target = receipt.ids.targetAgentId
    ? ` to ${receipt.ids.targetAgentId}`
    : "";
  const flight = receipt.ids.flightId ? `; flight ${receipt.ids.flightId}` : "";
  const handoff = receipt.wait?.handedOffFromFlightId
    ? ` (handed off from ${receipt.wait.handedOffFromFlightId})`
    : "";
  const work = receipt.ids.workId ? `; work ${receipt.ids.workId}` : "";
  const workPage = receipt.workPageUnavailable ? " Work was recorded, but its page is unavailable on this broker." : "";
  const followHint = receipt.ids.flightId
    ? ` use wait with flightId=${receipt.ids.flightId}.`
    : "";

  if (receipt.wait) {
    const stateDetail = receipt.wait.flightState ? ` (${receipt.wait.flightState})` : "";
    switch (receipt.wait.status) {
      case "completed": {
        const header = `Ask completed${target}${flight}${handoff}${work}.${workPage}`;
        return receipt.reply?.trim() ? `${receipt.reply.trim()}\n\n${header}` : header;
      }
      case "acknowledged":
        return `Ask acknowledged${stateDetail}${target}${flight}${handoff}${work}.${workPage} Task remains open;${followHint || " follow by task handle."}`;
      case "timed_out":
        return `Ask accepted; inline wait timed out after ${receipt.wait.timeoutSeconds}s${stateDetail}${target}${flight}${handoff}${work}.${workPage} Task remains open;${followHint || " follow by task handle."}`;
      case "terminal_failure":
        return `Ask failed after acceptance${stateDetail}${target}${flight}${handoff}${work}: ${formatTargetHarnessError(receipt.wait.error ?? receipt.error?.message ?? "flight failed")}.${workPage}`;
      case "transport_error":
        return `Ask accepted, but inline wait failed due to transport error${stateDetail}${target}${flight}${handoff}${work}: ${receipt.wait.error ?? receipt.error?.message ?? "wait failed"} [origin=scout_transport; retryable=true].${workPage} Task may still be open;${followHint || " inspect before retrying."}`;
    }
  }

  if (receipt.ok) {
    let delivery = "";
    if (receipt.notification?.status === "not_scheduled") {
      delivery = receipt.ids.flightId
        ? ` MCP notification was not scheduled; use wait with flightId=${receipt.ids.flightId}.`
        : " MCP notification was not scheduled.";
    } else if (receipt.delivery === "mcp_notification") {
      delivery = receipt.notification?.status === "scheduled"
        ? " Reply will be delivered by MCP notification."
        : receipt.ids.flightId
          ? ` MCP notification was not scheduled; use wait with flightId=${receipt.ids.flightId}.`
          : " MCP notification was not scheduled.";
    }
    return `Ask ${receipt.state}${target}${flight}${work}.${workPage}${delivery}`;
  }
  if (receipt.state === "ambiguous" && receipt.candidates && receipt.candidates.length > 0) {
    const selectors = receipt.candidates.slice(0, 3).map((candidate) => candidate.selector);
    return `Ask was not sent: target is ambiguous. Retry with one of: ${selectors.join(", ")}.`;
  }
  if (receipt.next) {
    return `Ask was not sent: ${receipt.next.reason}`;
  }
  if (receipt.error) {
    const origin = receipt.errorOrigin ?? receipt.error.errorOrigin ?? classifyAskReceiptErrorOrigin(receipt.error.code).errorOrigin;
    const suffix = origin === "caller_input"
      ? " [origin=caller_input; Scout broker is healthy]"
      : origin === "scout_transport"
        ? " [origin=scout_transport; retryable=true]"
        : origin === "target_harness"
          ? " [origin=target_harness; Scout routing succeeded]"
          : "";
    const msg = receipt.error.message.includes("[origin=")
      ? receipt.error.message
      : `${receipt.error.message}${suffix}`;
    return `Ask was not sent: ${msg}`;
  }
  return "Ask was not sent.";
}

function resolveAskReplyMode(input: {
  awaitReply?: boolean;
  replyMode?: ScoutMcpReplyMode;
}): ScoutMcpReplyMode {
  if (input.replyMode) {
    return input.replyMode;
  }
  // Default to notify so an ask that omits replyMode still pushes its reply
  // back to the caller; "none" silently dropped replies. Callers opt out by
  // passing replyMode "none" (ids only) or "inline" explicitly.
  return input.awaitReply ? "inline" : "notify";
}

function areMcpReplyNotificationsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OPENSCOUT_MCP_ENABLE_NOTIFICATIONS?.trim() === "1";
}

function resolveMcpReplyToSessionId(
  explicitSessionId: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return explicitSessionId?.trim() || claimedSessionId(env);
}

function workUrlFor(
  workItem: ScoutTrackedWorkItem | null | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  return workItem
    ? buildScoutPath(resolveScoutWebOrigin(env), `/work/${encodeURIComponent(workItem.id)}`)
    : null;
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/g, "");
}

function resolveScoutWebOrigin(env: NodeJS.ProcessEnv): string {
  const publicOrigin = env.OPENSCOUT_WEB_PUBLIC_ORIGIN?.trim();
  if (publicOrigin) {
    return trimTrailingSlash(publicOrigin);
  }

  const configuredPort = Number.parseInt(
    env.OPENSCOUT_WEB_PORT?.trim() || env.SCOUT_WEB_PORT?.trim() || "",
    10,
  );
  const port = Number.isFinite(configuredPort)
    ? configuredPort
    : resolveWebPort();
  const rawHost =
    env.OPENSCOUT_WEB_HOST?.trim() ||
    env.SCOUT_WEB_HOST?.trim() ||
    resolveHost();
  const host = rawHost === "0.0.0.0" || rawHost === "::"
    ? "127.0.0.1"
    : rawHost;
  return `http://${host}:${port}`;
}

function buildScoutPath(origin: string, path: string): string {
  return `${origin}${path.startsWith("/") ? path : `/${path}`}`;
}

function buildScoutSwarmUrl(origin: string, swarmId: string): string {
  return buildScoutPath(origin, `/swarms/${encodeURIComponent(swarmId)}`);
}

const SCOUT_PLAN_LABEL_PREFIX = "scout.plan=";

/**
 * The swarm an ask belongs to. An explicit plan envelope (workItem.metadata.envelopeId
 * or a scout.plan=<id> label) wins; otherwise a child fanned out under a parent
 * (workItem.parentId, or a joined relation's parentFlightId) shares its parent's swarm.
 */
export function resolveAskSwarmId(input: {
  workItem?: { parentId?: string; labels?: string[]; metadata?: Record<string, unknown> } | null;
  labels?: string[] | null;
  relation?: { kind: "joined" | "continuation"; parentFlightId: string } | null;
}): string | null {
  const envelopeId = input.workItem?.metadata?.envelopeId;
  if (typeof envelopeId === "string" && envelopeId.trim()) {
    return envelopeId.trim();
  }
  for (const label of [...(input.labels ?? []), ...(input.workItem?.labels ?? [])]) {
    if (label.startsWith(SCOUT_PLAN_LABEL_PREFIX)) {
      const planId = label.slice(SCOUT_PLAN_LABEL_PREFIX.length).trim();
      if (planId) return planId;
    }
  }
  const parentWorkId = input.workItem?.parentId?.trim();
  if (parentWorkId) {
    return parentWorkId;
  }
  if (input.relation?.kind === "joined" && input.relation.parentFlightId.trim()) {
    return input.relation.parentFlightId.trim();
  }
  return null;
}

function buildFollowPath(
  ids: ScoutFollowIds,
  preferredView: ScoutFollowPreferredView,
): string | null {
  const params = new URLSearchParams();
  params.set("view", preferredView);
  if (ids.flightId) params.set("flightId", ids.flightId);
  if (ids.invocationId) params.set("invocationId", ids.invocationId);
  if (ids.conversationId) params.set("conversationId", ids.conversationId);
  if (ids.workId) params.set("workId", ids.workId);
  if (ids.sessionId) params.set("sessionId", ids.sessionId);
  if (ids.targetAgentId) params.set("targetAgentId", ids.targetAgentId);
  const query = params.toString();
  return query === `view=${preferredView}` ? null : `/follow?${query}`;
}

function buildScoutFollowArtifacts(
  input: {
    flight: ScoutFlightRecord | null;
    conversationId: string | null;
    workItem: ScoutTrackedWorkItem | null;
    workId?: string | null;
    workPageUnavailable?: true;
    flightId?: string | null;
    invocationId?: string | null;
    targetSessionId?: string | null;
    targetAgentId: string | null;
    swarmId?: string | null;
  },
  env: NodeJS.ProcessEnv,
  runtimeFollowUrl?: string,
): { ids: ScoutFollowIds; links: ScoutFollowLinks; followUrl: string | null } {
  const ids: ScoutFollowIds = {
    flightId: input.flight?.id ?? input.flightId ?? null,
    invocationId: input.flight?.invocationId ?? input.invocationId ?? null,
    conversationId: input.conversationId ?? metadataStringValue(input.flight?.metadata, "conversationId"),
    workId: input.workPageUnavailable ? null : input.workItem?.id
      ?? input.workId
      ?? metadataStringValue(input.flight?.metadata, "workId")
      ?? metadataStringValue(input.flight?.metadata, "collaborationRecordId"),
    sessionId: input.targetSessionId ?? null,
    targetAgentId: input.targetAgentId ?? input.flight?.targetAgentId ?? null,
  };
  const origin = runtimeFollowUrl ? new URL(runtimeFollowUrl).origin : resolveScoutWebOrigin(env);
  const observePath = ids.sessionId && ids.targetAgentId
    ? `/agents/${encodeURIComponent(ids.targetAgentId)}/sessions/${encodeURIComponent(ids.sessionId)}`
    : ids.sessionId
    ? `/sessions/${encodeURIComponent(ids.sessionId)}`
    : ids.targetAgentId
    ? `/agents/${encodeURIComponent(ids.targetAgentId)}?tab=observe`
    : null;
  const followPath = (ids.workId ? `/work/${encodeURIComponent(ids.workId)}` : null)
    ?? observePath
    ?? (ids.conversationId ? `/c/${encodeURIComponent(ids.conversationId)}` : null)
    ?? buildFollowPath(ids, "tail");

  const follow = runtimeFollowUrl ?? (followPath ? buildScoutPath(origin, followPath) : null);
  const tailPath = buildFollowPath(ids, "tail");
  const sessionPath = buildFollowPath(ids, "session");
  const observe = observePath ? buildScoutPath(origin, observePath) : null;
  const links: ScoutFollowLinks = {
    follow,
    tail: tailPath ? buildScoutPath(origin, tailPath) : null,
    session: sessionPath ? buildScoutPath(origin, sessionPath) : null,
    chat: ids.conversationId
      ? buildScoutPath(origin, `/c/${encodeURIComponent(ids.conversationId)}`)
      : null,
    work: ids.workId
      ? follow
      : null,
    agent: ids.targetAgentId
      ? buildScoutPath(origin, `/agents/${encodeURIComponent(ids.targetAgentId)}?tab=message`)
      : null,
    observe,
    ...(input.swarmId ? { swarm: buildScoutSwarmUrl(origin, input.swarmId) } : {}),
  };

  return { ids, links, followUrl: follow };
}

function isTerminalFlightState(state: string | null | undefined): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

type ScoutMcpFlightWaitStatus =
  | "not_requested"
  | "acknowledged"
  | "completed"
  | "terminal"
  | "pending";

async function loadInvocationLifecycleForFlight(input: {
  deps: ScoutMcpDependencies;
  brokerUrl: string;
  flight: ScoutFlightRecord | null;
}): Promise<ScoutInvocationLifecycleRecord | null> {
  if (!input.flight?.invocationId || !input.deps.getInvocationLifecycle) {
    return null;
  }
  return await input.deps.getInvocationLifecycle(
    input.brokerUrl,
    input.flight.invocationId,
  );
}

function isAcknowledgedFlightState(state: string | null | undefined): boolean {
  return state === "running" || state === "waiting";
}

async function waitForFlightForMcp(input: {
  deps: ScoutMcpDependencies;
  brokerUrl: string;
  flight: ScoutFlightRecord | null;
  timeoutSeconds?: number;
}): Promise<{ flight: ScoutFlightRecord | null; waitStatus: ScoutMcpFlightWaitStatus }> {
  if (!input.flight) {
    return { flight: null, waitStatus: "not_requested" };
  }

  const deadline =
    typeof input.timeoutSeconds === "number" && input.timeoutSeconds > 0
      ? Date.now() + input.timeoutSeconds * 1000
      : Date.now() + DEFAULT_ASK_ACK_TIMEOUT_SECONDS * 1000;
  let latestFlight = input.flight;

  while (true) {
    if (latestFlight.state === "completed") {
      return { flight: latestFlight, waitStatus: "completed" };
    }
    if (isTerminalFlightState(latestFlight.state)) {
      return { flight: latestFlight, waitStatus: "terminal" };
    }
    if (isAcknowledgedFlightState(latestFlight.state)) {
      return { flight: latestFlight, waitStatus: "acknowledged" };
    }
    if (deadline !== null && Date.now() > deadline) {
      return { flight: latestFlight, waitStatus: "pending" };
    }
    latestFlight = await input.deps.getFlight(input.brokerUrl, input.flight.id) ?? latestFlight;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function buildInvocationLookupContent(input: {
  currentDirectory: string;
  flightId: string;
  flight: ScoutFlightRecord | null;
  lifecycle?: ScoutInvocationLifecycleRecord | null;
  waitStatus?: "not_requested" | "completed" | "terminal" | "pending";
  env: NodeJS.ProcessEnv;
}) {
  const followArtifacts = buildScoutFollowArtifacts(
    {
      flight: input.flight,
      conversationId: null,
      workItem: null,
      targetAgentId: input.lifecycle?.targetAgentId ?? input.flight?.targetAgentId ?? null,
    },
    input.env,
  );
  const terminal = isTerminalFlightState(input.flight?.state);
  const output = input.flight?.output
    ?? input.flight?.summary
    ?? null;
  // The reply text is carried once, at the top level. Drop the identical copy
  // from the returned flight, on a copy, so other readers of the flight keep it.
  let flight = input.flight;
  if (flight && typeof flight.output === "string" && flight.output.length > 0 && flight.output === output) {
    const { output: _duplicate, ...rest } = flight;
    flight = rest;
  }
  const reactiveWait = !terminal && input.flightId
    ? buildReactiveWaitGuidance(input.flightId)
    : undefined;
  const isTargetFailure = input.flight?.state === "failed" || input.flight?.state === "cancelled";
  const lookupErrorOrigin = isTargetFailure
    ? { errorOrigin: "target_harness" as const, retryable: false }
    : !input.flight
      ? { errorOrigin: "caller_input" as const, retryable: false }
      : undefined;
  return {
    currentDirectory: input.currentDirectory,
    flightId: input.flightId,
    found: Boolean(input.flight),
    waitStatus: input.waitStatus,
    terminal,
    flight,
    lifecycle: input.lifecycle ?? null,
    output,
    error: input.flight?.error
      ?? null,
    ...(lookupErrorOrigin ? lookupErrorOrigin : {}),
    ids: followArtifacts.ids,
    links: followArtifacts.links,
    followUrl: followArtifacts.followUrl,
    ...(reactiveWait ? reactiveWait : {}),
  };
}

function renderInvocationLookupSummary(result: {
  flightId: string;
  found: boolean;
  waitStatus?: string;
  flight: ScoutFlightRecord | null;
  output: string | null;
  error: string | null;
  followUrl?: string | null;
  links?: ScoutFollowLinks;
  waitHint?: string;
}): string {
  if (!result.found || !result.flight) {
    return `Flight ${result.flightId} was not found. [origin=caller_input; Scout broker is healthy]`;
  }
  if (result.flight.state === "completed" && result.output) {
    return result.output;
  }
  if ((result.flight.state === "failed" || result.flight.state === "cancelled") && result.error) {
    return formatTargetHarnessError(result.error);
  }
  const followText = renderFollowLinkText(result);
  if (result.waitStatus === "pending") {
    const hintText = result.waitHint ? ` ${result.waitHint}` : "";
    return `Flight ${result.flightId} is still ${result.flight.state}.${followText}${hintText}`;
  }
  return `Flight ${result.flightId} is ${result.flight.state}.${followText}`;
}

function renderMcpLabelBriefSummary(brief: ScoutLabelBrief & { found: boolean }): string {
  if (!brief.found) {
    return `Label ${brief.label} was not found.`;
  }
  const pieces = [
    `Label ${brief.label}`,
    `${brief.counts.activeFlights} active flights`,
    `${brief.counts.flights} total flights`,
    `${brief.counts.workItems} work items`,
  ];
  const active = brief.activeFlights
    .slice(0, 3)
    .map((flight) => `${flight.id} ${flight.state} -> ${flight.targetAgentId}`)
    .join("; ");
  const recent = active ? ` Active: ${active}.` : "";
  return `${pieces.join("; ")}.${recent}`;
}

function renderMcpLabelFeedSummary(feed: ScoutLabelFeed & { found: boolean }): string {
  if (!feed.found) {
    return `Label ${feed.label} feed is unavailable.`;
  }
  const latest = feed.events.at(-1);
  const latestText = latest
    ? ` Latest: ${latest.kind} from ${latest.actorId ?? "unknown"} - ${latest.summary}`
    : " No events yet.";
  return `Label ${feed.label}; ${feed.counts.events} events; cursor ${feed.cursor ?? "none"}.${latestText}`;
}

function renderMcpBrokerFeedSummary(feed: ScoutAgentBrokerFeed & { found: boolean }): string {
  if (!feed.found) {
    return `Broker feed for ${feed.agentId} is unavailable.`;
  }
  const latest = feed.items[0];
  const latestText = latest
    ? ` Latest: ${latest.kind} ${latest.severity} - ${latest.summary}`
    : " No broker events yet.";
  return `Broker feed for ${feed.agentId}; ${feed.counts.items} items; ${feed.counts.errors} errors; ${feed.counts.warnings} warnings; cursor ${feed.cursor ?? "none"}.${latestText}`;
}

function renderMcpTailEventsSummary(result: z.infer<typeof tailEventsResultSchema>): string {
  const latest = result.events.at(-1);
  const filterText = [
    result.filters.sources.length ? `sources=${result.filters.sources.join(",")}` : null,
    result.filters.kinds.length ? `kinds=${result.filters.kinds.join(",")}` : null,
    result.filters.sessionId ? `session=${result.filters.sessionId}` : null,
    result.filters.project ? `project=${result.filters.project}` : null,
    result.filters.query ? `query=${result.filters.query}` : null,
  ].filter(Boolean).join("; ");
  const latestText = latest
    ? ` Latest: ${latest.source} ${latest.kind} ${latest.project} - ${latest.summary}`
    : " No tail events yet.";
  const scope = filterText ? ` (${filterText})` : "";
  return `Tail events${scope}; ${result.counts.events} events; ${result.counts.sources} sources; ${result.counts.sessions} sessions; cursor ${result.cursor ?? "none"}.${latestText}`;
}

function resolveCurrentCodexThreadId(env: NodeJS.ProcessEnv): string {
  const threadId = env.CODEX_THREAD_ID?.trim();
  if (!threadId) {
    throw new Error(
      "The current host session is not an attachable Codex session. Expected CODEX_THREAD_ID in the environment.",
    );
  }
  return threadId;
}

function sendScoutReplyNotification(
  server: McpServer,
  params: ScoutReplyNotificationParams,
): Promise<void> {
  return server.server.notification({
    method: "notifications/scout/reply",
    params,
  });
}

const notificationLifetimes = new WeakMap<McpServer, AbortSignal>();
// Active subscriptions only: terminal history remains in the broker. Retries
// of the same canonical flight must not create more infinite polling tasks.
const notificationFlights = new WeakMap<McpServer, Set<string>>();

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
const sessionScopeResolvers = new WeakMap<McpServer, () => ScoutMcpSessionScope | undefined>();

function scheduleScoutReplyNotification(input: {
  server: McpServer;
  deps: ScoutMcpDependencies;
  brokerUrl: string;
  flight: Pick<ScoutFlightRecord, "id"> & Partial<Pick<ScoutFlightRecord, "invocationId">>;
  context: Omit<
    ScoutReplyNotificationParams,
    "status" | "flight" | "output" | "error"
  >;
}): void {
  const { server, deps, brokerUrl, context } = input;
  // Do not retain the caller's full FlightRecord (metadata/output/result reply)
  // while waiting. Current flight state is read back by its durable identifiers.
  const flightId = input.flight.id;
  const invocationId = input.flight.invocationId;
  const scope = sessionScopeResolvers.get(server)?.();
  const signal = scope?.lifetime ?? notificationLifetimes.get(server);
  if (signal?.aborted) return;
  let active = scope?.flights;
  if (!active) {
    active = notificationFlights.get(server) ?? new Set<string>();
    notificationFlights.set(server, active);
  }
  const notify = scope
    ? scope.notify
    : (params: ScoutReplyNotificationParams) => sendScoutReplyNotification(server, params);
  if (active.has(flightId)) return;
  active.add(flightId);
  void (async () => {
    try {
      // A queued dispatch may not have materialized the flight yet; give it
      // a few beats before treating the wait failure as terminal.
      let completedFlight: ScoutFlightRecord | undefined;
      for (let attempt = 0; ; attempt += 1) {
        try {
          completedFlight = await deps.waitForFlight(
            brokerUrl,
            flightId,
            { signal, invocationId },
          );
          break;
        } catch (error) {
          if (signal?.aborted || attempt >= 2) throw error;
          await delay(2_000, undefined, { signal });
        }
      }
      await notify({
        ...context,
        status: "completed",
        flight: completedFlight,
        output: completedFlight.output ?? completedFlight.summary ?? null,
        error: null,
      });
    } catch (error) {
      if (signal?.aborted) return;
      await notify({
        ...context,
        status: "failed",
        flight: null,
        output: null,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      // Failures, completion and disconnect all release ownership. No terminal
      // IDs accumulate in a long-lived MCP process.
      active.delete(flightId);
    }
  })().catch(() => {
    // The MCP client may have disconnected by the time the flight finishes.
  });
}

function normalizeSearchValue(value: string | null | undefined): string {
  return value?.trim().toLowerCase().replace(/^@+/, "") ?? "";
}

type ScoutMcpStartSuggestion = z.infer<typeof startSuggestionSchema>;

function parseStartTargetLabel(
  targetLabel: string | null | undefined,
): {
  agentName: string | null;
  harness: (typeof LOCAL_AGENT_HARNESS_VALUES)[number] | null;
  model: string | null;
} {
  const rawLabel = targetLabel?.trim();
  if (!rawLabel) {
    return { agentName: null, harness: null, model: null };
  }

  const label = rawLabel.replace(/^@+/, "");
  const harnessMatch = label.match(/(?:#|harness:)(claude|codex|cursor|antigravity|devin|grok|kimi|opencode|pi)\b/i);
  const shorthandModelMatch = label.match(/\?([^#\s.]+)/);
  const qualifiedModelMatch = label.match(/(?:^|\.)model:([^#?\s.]+)/i);
  const base = label
    .split("?")[0]
    ?.split("#")[0]
    ?.replace(/\.harness:.*/i, "")
    ?? "";
  const agentName = base.split(".")[0]?.trim() || null;
  const harnessValue = harnessMatch?.[1]?.toLowerCase();
  const harness = LOCAL_AGENT_HARNESS_VALUES.find((value) => value === harnessValue) ?? null;
  const model =
    shorthandModelMatch?.[1]?.trim()
    || qualifiedModelMatch?.[1]?.trim()
    || null;

  return { agentName, harness, model };
}

async function buildStartSuggestionForTarget(
  targetLabel: string | null | undefined,
  currentDirectory: string,
): Promise<ScoutMcpStartSuggestion | null> {
  const trimmedLabel = targetLabel?.trim();
  if (!trimmedLabel) {
    return null;
  }
  const parsed = parseStartTargetLabel(trimmedLabel);
  const projectPath =
    await findNearestProjectRoot(currentDirectory) ?? currentDirectory;
  return {
    tool: "agent_start",
    targetLabel: trimmedLabel,
    agentName: parsed.agentName,
    harness: parsed.harness,
    model: parsed.model,
    projectPath,
    currentDirectory,
  };
}

function normalizeModelConstraint(value: string | null | undefined): string {
  return value?.toLowerCase().replace(/[^a-z0-9]+/g, "") ?? "";
}

function candidateMatchesStartConstraints(
  candidate: ScoutMcpAgentCandidate,
  parsed: ReturnType<typeof parseStartTargetLabel>,
): boolean {
  if (parsed.harness && candidate.harness !== parsed.harness) {
    return false;
  }
  if (parsed.model) {
    const requested = normalizeModelConstraint(parsed.model);
    const candidateModel = normalizeModelConstraint(candidate.model);
    if (!candidateModel || (
      candidateModel !== requested && !candidateModel.includes(requested)
    )) {
      return false;
    }
  }
  return true;
}

async function diagnosePreciseTargetLabel(input: {
  deps: Pick<ScoutMcpDependencies, "resolveAgent">;
  targetLabel: string | null | undefined;
  currentDirectory: string;
}): Promise<{
  blocked: boolean;
  startSuggestion: ScoutMcpStartSuggestion | null;
  diagnostic: Record<string, unknown> | null;
}> {
  const label = input.targetLabel?.trim();
  if (!label) {
    return { blocked: false, startSuggestion: null, diagnostic: null };
  }
  const parsed = parseStartTargetLabel(label);
  if (!parsed.harness && !parsed.model) {
    return { blocked: false, startSuggestion: null, diagnostic: null };
  }

  const resolution = await input.deps.resolveAgent({
    label,
    currentDirectory: input.currentDirectory,
  });
  const matchingCandidates = [
    resolution.candidate,
    ...resolution.candidates,
  ].filter((candidate): candidate is ScoutMcpAgentCandidate => {
    if (!candidate) return false;
    return candidateMatchesStartConstraints(candidate, parsed);
  });
  if (matchingCandidates.length === 1) {
    return { blocked: false, startSuggestion: null, diagnostic: null };
  }

  return {
    blocked: true,
    startSuggestion: await buildStartSuggestionForTarget(
      label,
      input.currentDirectory,
    ),
    diagnostic: {
      kind: resolution.kind === "resolved"
        ? "target_constraint_mismatch"
        : resolution.kind === "ambiguous"
          ? "target_constraint_ambiguous"
          : "target_unresolved",
      label,
      requested: {
        agentName: parsed.agentName,
        harness: parsed.harness,
        model: parsed.model,
      },
      resolvedCandidate: resolution.candidate
        ? {
            agentId: resolution.candidate.agentId,
            harness: resolution.candidate.harness,
            model: resolution.candidate.model,
          }
        : null,
      matchingCandidateIds: matchingCandidates.map((candidate) => candidate.agentId),
    },
  };
}

function renderStartSuggestionText(
  startSuggestion: ScoutMcpStartSuggestion | null | undefined,
): string {
  if (!startSuggestion) {
    return "";
  }
  const args = [
    startSuggestion.agentName
      ? `agentName="${startSuggestion.agentName}"`
      : null,
    startSuggestion.harness ? `harness="${startSuggestion.harness}"` : null,
    startSuggestion.model ? `model="${startSuggestion.model}"` : null,
    `projectPath="${startSuggestion.projectPath}"`,
  ].filter(Boolean);
  return ` If this should be a new session, call agent_start with ${args.join(", ")} and then retry using the returned exactTargetAgentId.`;
}

function renderExactTargetNoStartSuggestionText(
  targetDiagnostic: Record<string, unknown> | null | undefined,
): string {
  const diagnosticKind = typeof targetDiagnostic?.kind === "string"
    ? targetDiagnostic.kind
    : "";
  if (
    diagnosticKind !== "exact_target_id_unresolved" &&
    diagnosticKind !== "exact_target_ids_unresolved"
  ) {
    return "";
  }
  return " Exact targetAgentId paths cannot infer agent_start arguments; use agent_search to pick an existing agent, or call agent_start with a targetLabel/agentName/harness/model and retry with the returned exactTargetAgentId.";
}

function renderUnroutedTargetSummary(input: {
  kind: "Message" | "Ask";
  target: string;
  targetDiagnostic?: Record<string, unknown> | null;
  startSuggestion?: ScoutMcpStartSuggestion | null;
}): string {
  const diagnosticKind = typeof input.targetDiagnostic?.kind === "string"
    ? input.targetDiagnostic.kind
    : "";
  if (diagnosticKind === "target_constraint_mismatch") {
    return `${input.kind} was not sent; target constraints did not match any resolved agent: ${input.target}.${renderStartSuggestionText(input.startSuggestion)}`;
  }
  if (diagnosticKind === "target_constraint_ambiguous") {
    return `${input.kind} was not sent; target constraints matched multiple agents: ${input.target}.${renderStartSuggestionText(input.startSuggestion)}`;
  }
  return `${input.kind} was not sent; unresolved target: ${input.target}.${renderStartSuggestionText(input.startSuggestion)}${renderExactTargetNoStartSuggestionText(input.targetDiagnostic)}`;
}

function buildExactTargetIdsDiagnostic(
  targetAgentIds: string[],
): Record<string, unknown> | null {
  const unresolvedTargetIds = [
    ...new Set(targetAgentIds.map((value) => value.trim()).filter(Boolean)),
  ];
  if (unresolvedTargetIds.length === 0) {
    return null;
  }
  return {
    kind: unresolvedTargetIds.length === 1
      ? "exact_target_id_unresolved"
      : "exact_target_ids_unresolved",
    unresolvedTargetIds,
    startSuggestionAvailable: false,
    detail:
      "Exact targetAgentId routing does not include enough label information to infer safe agent_start arguments.",
  };
}

function isCanonicalOpenScoutProjectRoot(
  projectRoot: string | null | undefined,
): boolean {
  if (!projectRoot) {
    return false;
  }
  return normalizeSearchValue(basename(resolve(projectRoot))) === "openscout";
}

function isSameProjectRoot(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }
  return resolve(left) === resolve(right);
}

function matchesObviousProjectLocalAlias(
  value: string | null | undefined,
  query: string,
): boolean {
  const normalized = normalizeSearchValue(value);
  if (!normalized || !query) {
    return false;
  }
  return normalized === query
    || normalized.startsWith(`${query}-`)
    || normalized.startsWith(`${query}.`)
    || normalized.startsWith(`${query}_`)
    || normalized.startsWith(`${query} `);
}

function scoreProjectLocalCandidate(
  candidate: ScoutMcpAgentCandidate,
  currentProjectRoot: string,
  query: string,
): number {
  if (!isSameProjectRoot(candidate.projectRoot, currentProjectRoot)) {
    return -1;
  }

  const values = [
    candidate.defaultLabel,
    candidate.label,
    candidate.handle,
    candidate.selector,
    candidate.defaultSelector,
    candidate.displayName,
    candidate.agentId,
  ];
  const matches = values.filter((value) =>
    matchesObviousProjectLocalAlias(value, query),
  );
  if (matches.length === 0) {
    return -1;
  }

  return 1000 + rankState(candidate.state) * 20 + (candidate.routable ? 50 : 0);
}

async function findPreferredProjectLocalCandidate(
  candidates: ScoutMcpAgentCandidate[],
  rawLabel: string,
  currentDirectory: string,
): Promise<ScoutMcpAgentCandidate | null> {
  const query = normalizeSearchValue(rawLabel);
  if (!query) {
    return null;
  }

  const currentProjectRoot =
    await findNearestProjectRoot(currentDirectory) ?? currentDirectory;
  const scored = candidates
    .map((candidate) => ({
      candidate,
      score: scoreProjectLocalCandidate(candidate, currentProjectRoot, query),
    }))
    .filter((entry) => entry.score >= 0)
    .sort((left, right) => {
      const scoreDelta = right.score - left.score;
      if (scoreDelta !== 0) return scoreDelta;
      return left.candidate.agentId.localeCompare(right.candidate.agentId);
    });

  if (scored.length === 0) {
    return null;
  }
  if (scored.length > 1 && scored[0]?.score === scored[1]?.score) {
    return null;
  }
  return scored[0]?.candidate ?? null;
}

function normalizedStringOrNull(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function metadataStringValue(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function isBuiltInDirectoryAgent(agent: {
  id: string;
  definitionId?: string;
  metadata?: Record<string, unknown>;
}): boolean {
  const definitionId =
    agent.definitionId
    || metadataStringValue(agent.metadata, "definitionId")
    || agent.id;
  return BUILT_IN_AGENT_DEFINITION_IDS.has(definitionId);
}

function rankState(state: SearchableAgentState): number {
  switch (state) {
    case "active":
      return 5;
    case "waiting":
      return 4;
    case "idle":
      return 3;
    case "offline":
      return 2;
    case "discovered":
    default:
      return 1;
  }
}

function isRoutableState(state: SearchableAgentState): boolean {
  return state === "active" || state === "waiting" || state === "idle";
}

function preferredWhoEntry(
  entry: ScoutWhoEntry | undefined,
  fallback: SearchableAgentState,
): { state: SearchableAgentState; registrationKind: SearchRegistrationKind } {
  const state = normalizeSearchableAgentState(entry?.state, fallback);
  if (!entry) {
    return {
      state,
      registrationKind: fallback === "discovered" ? "discovered" : "configured",
    };
  }

  return {
    state,
    registrationKind: entry.registrationKind,
  };
}

function choosePreferredEndpoint(
  endpoints: Array<{
    state?: AgentState;
    harness?: string;
    transport?: string;
    projectRoot?: string;
    cwd?: string;
    sessionId?: string;
    metadata?: Record<string, unknown>;
  }>,
) {
  const orderedStates: AgentState[] = ["active", "waiting", "idle", "offline"];
  for (const state of orderedStates) {
    const match = endpoints.find((endpoint) => endpoint.state === state);
    if (match) {
      return match;
    }
  }
  return endpoints[0] ?? null;
}

function buildIdentityCandidate(
  entry: InternalAgentDirectoryEntry,
): AgentIdentityCandidate {
  const aliases = [entry.selector, entry.defaultSelector, entry.handle].filter(
    (value): value is string => Boolean(value && value.trim().length > 0),
  );
  if (
    normalizeSearchValue(entry.definitionId) === "openscout"
    || normalizeSearchValue(entry.handle) === "openscout"
    || normalizeSearchValue(entry.defaultSelector) === "openscout"
  ) {
    aliases.push("@scout");
  }

  return {
    agentId: entry.agentId,
    definitionId: entry.definitionId,
    ...(entry.workspace ? { workspaceQualifier: entry.workspace } : {}),
    ...(entry.node ? { nodeQualifier: entry.node } : {}),
    ...(entry.harness ? { harness: entry.harness } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    aliases,
  };
}

interface AgentCandidateDirectory {
  candidates: ScoutMcpAgentCandidate[];
  identityCandidates: AgentIdentityCandidate[];
  identityByCandidate: Map<ScoutMcpAgentCandidate, AgentIdentityCandidate>;
}

// Minimally-disambiguated display labels cost O(directory size) per candidate
// to compute, and broker snapshots can carry thousands of directory entries —
// eagerly labeling every candidate once took minutes of CPU and starved the
// mesh bridge's event loop. Candidates therefore start with a cheap label and
// tool calls decorate only the candidates they actually return.
function buildAgentCandidateDirectory(
  entries: InternalAgentDirectoryEntry[],
): AgentCandidateDirectory {
  const identityCandidates = entries.map((entry) => buildIdentityCandidate(entry));
  const identityByCandidate = new Map<ScoutMcpAgentCandidate, AgentIdentityCandidate>();
  const candidates = entries.map((entry, index) => {
    const defaultLabel = entry.defaultSelector
      ? `@${entry.defaultSelector}`
      : null;
    const candidate: ScoutMcpAgentCandidate = {
      agentId: entry.agentId,
      label: defaultLabel ?? `@${entry.agentId}`,
      defaultLabel,
      displayName: entry.displayName,
      handle: entry.handle,
      selector: entry.selector,
      defaultSelector: entry.defaultSelector,
      state: entry.state,
      registrationKind: entry.registrationKind,
      routable: entry.routable,
      harness: entry.harness,
      model: entry.model,
      workspace: entry.workspace,
      node: entry.node,
      projectRoot: entry.projectRoot,
      transport: entry.transport,
      sessionId: entry.sessionId,
    };
    identityByCandidate.set(candidate, identityCandidates[index]);
    return candidate;
  });
  return { candidates, identityCandidates, identityByCandidate };
}

function withMinimalLabel(
  candidate: ScoutMcpAgentCandidate,
  directory: AgentCandidateDirectory,
): ScoutMcpAgentCandidate {
  const identity = directory.identityByCandidate.get(candidate);
  if (!identity) return candidate;
  return {
    ...candidate,
    label: formatMinimalAgentIdentity(identity, directory.identityCandidates),
  };
}

const MAX_DECORATED_CANDIDATES = 50;

function withMinimalLabels(
  candidates: ScoutMcpAgentCandidate[],
  directory: AgentCandidateDirectory,
): ScoutMcpAgentCandidate[] {
  return candidates.map((candidate, index) =>
    index < MAX_DECORATED_CANDIDATES ? withMinimalLabel(candidate, directory) : candidate,
  );
}

function isOpenScoutNamedCandidate(
  candidate: ScoutMcpAgentCandidate,
): boolean {
  const agentIdHead = normalizeSearchValue(candidate.agentId).split(".")[0] ?? "";
  return [
    candidate.handle,
    candidate.defaultSelector,
    candidate.defaultLabel,
    agentIdHead,
  ].some((value) => normalizeSearchValue(value) === "openscout");
}

function findPreferredStableScoutCandidate(
  candidates: ScoutMcpAgentCandidate[],
): ScoutMcpAgentCandidate | null {
  const scored = candidates
    .filter((candidate) => (
      isCanonicalOpenScoutProjectRoot(candidate.projectRoot)
      && isOpenScoutNamedCandidate(candidate)
    ))
    .map((candidate) => ({
      candidate,
      score: rankState(candidate.state) * 20 + (candidate.routable ? 50 : 0),
    }))
    .sort((left, right) => {
      const scoreDelta = right.score - left.score;
      if (scoreDelta !== 0) return scoreDelta;
      return left.candidate.agentId.localeCompare(right.candidate.agentId);
    });

  if (scored.length === 0) {
    return null;
  }
  if (scored.length > 1 && scored[0]?.score === scored[1]?.score) {
    return null;
  }
  return scored[0]?.candidate ?? null;
}

function scoreTextCandidate(
  value: string | null | undefined,
  query: string,
): number {
  const normalizedValue = normalizeSearchValue(value);
  if (!normalizedValue) return -1;

  if (normalizedValue === query) return 900;
  if (normalizedValue.startsWith(query)) return 700;
  if (
    normalizedValue.split(/[\s._:/-]+/).some((part) => part.startsWith(query))
  )
    return 500;
  if (normalizedValue.includes(query)) return 300;
  return -1;
}

function scoreAgentCandidate(
  candidate: ScoutMcpAgentCandidate,
  query: string,
): number {
  const stateBonus =
    rankState(candidate.state) * 20 + (candidate.routable ? 25 : 0);
  if (!query) return stateBonus;

  const haystacks = [
    candidate.label,
    candidate.defaultLabel,
    candidate.displayName,
    candidate.handle,
    candidate.selector,
    candidate.defaultSelector,
    candidate.agentId,
    candidate.harness,
    candidate.model,
    candidate.workspace,
    candidate.node,
    candidate.projectRoot ? basename(candidate.projectRoot) : null,
  ];
  let best = -1;
  for (const value of haystacks) {
    best = Math.max(best, scoreTextCandidate(value, query));
  }
  if (
    (query === "scout" || query === "openscout")
    && isCanonicalOpenScoutProjectRoot(candidate.projectRoot)
  ) {
    best = Math.max(best, 900);
  }
  if (best < 0) return -1;
  return best + stateBonus;
}

function exactCandidateMatches(
  candidate: ScoutMcpAgentCandidate,
  query: string,
): boolean {
  const normalizedQuery = normalizeSearchValue(query);
  if (!normalizedQuery) return false;

  return [
    candidate.agentId,
    candidate.label,
    candidate.defaultLabel,
    candidate.handle,
    candidate.selector,
    candidate.defaultSelector,
    candidate.model,
  ].some((value) => normalizeSearchValue(value) === normalizedQuery);
}

type TtlCacheEntry<T> = { expiresAt: number; promise: Promise<T> };
const relaySetupCache = new Map<string, TtlCacheEntry<Awaited<ReturnType<typeof loadResolvedRelayAgents>>>>();
const brokerDirectoryCache = new Map<string, TtlCacheEntry<Awaited<ReturnType<typeof requireScoutDirectory>>>>();
const rosterTagsCache = new Map<string, TtlCacheEntry<Map<string, AgentRosterTag>>>();

function cachedWithTtl<T>(
  cache: Map<string, TtlCacheEntry<T>>,
  key: string,
  ttlMs: number,
  loader: () => Promise<T>,
  bypass = false,
): Promise<T> {
  if (bypass) return loader();
  const now = Date.now();
  const existing = cache.get(key);
  if (existing && existing.expiresAt > now) return existing.promise;
  const promise = loader().catch((error) => {
    if (cache.get(key)?.promise === promise) cache.delete(key);
    throw error;
  });
  cache.set(key, { expiresAt: now + ttlMs, promise });
  return promise;
}

export function clearMcpDirectoryReadCaches(): void {
  relaySetupCache.clear();
  brokerDirectoryCache.clear();
  rosterTagsCache.clear();
}

async function loadScoutAgentDirectoryWithRoster(
  currentDirectory: string,
  brokerUrl?: string,
  options: { includeRoster?: boolean; signal?: AbortSignal } = {},
): Promise<{ entries: InternalAgentDirectoryEntry[]; rosterTags: Map<string, AgentRosterTag> }> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }
  const effectiveBrokerUrl = brokerUrl ?? resolveScoutBrokerUrl();
  const includeRoster = options.includeRoster !== false;
  const home = process.env.HOME?.trim() || "";
  const isTestEnv = process.env.NODE_ENV === "test" || Boolean(process.env.BUN_TEST);
  const [broker, setup, rosterTags] = await Promise.all([
    cachedWithTtl(
      brokerDirectoryCache,
      effectiveBrokerUrl,
      3_000,
      () => requireScoutDirectory(effectiveBrokerUrl, options.signal),
      isTestEnv || Boolean(options.signal),
    ),
    cachedWithTtl(
      relaySetupCache,
      `${currentDirectory}::${home}`,
      15_000,
      () => loadResolvedRelayAgents({
        currentDirectory,
        readOnly: true,
        ...(home ? { userLevelHintsHome: home } : {}),
      }),
      isTestEnv,
    ),
    includeRoster
      ? cachedWithTtl(
          rosterTagsCache,
          effectiveBrokerUrl,
          5_000,
          () => loadRosterTagsForMcp(effectiveBrokerUrl, options.signal),
          isTestEnv || Boolean(options.signal),
        )
      : Promise.resolve(new Map<string, AgentRosterTag>()),
  ]);
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }

  const whoEntries = await listScoutAgents({
    currentDirectory,
    brokerUrl: effectiveBrokerUrl,
    broker,
    setup,
    rosterTags: includeRoster ? rosterTags : undefined,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const whoByAgentId = new Map(
    whoEntries.map((entry) => [entry.agentId, entry]),
  );
  const endpointsByAgent = new Map<string, Array<(typeof broker.snapshot.endpoints)[string]>>();
  for (const endpoint of Object.values(broker.snapshot.endpoints ?? {})) {
    if (!endpoint.agentId) continue;
    const list = endpointsByAgent.get(endpoint.agentId);
    if (list) list.push(endpoint);
    else endpointsByAgent.set(endpoint.agentId, [endpoint]);
  }
  const directory = new Map<string, InternalAgentDirectoryEntry>();

  const upsert = (entry: InternalAgentDirectoryEntry) => {
    const existing = directory.get(entry.agentId);
    if (!existing) {
      directory.set(entry.agentId, entry);
      return;
    }

    directory.set(entry.agentId, {
      ...existing,
      ...entry,
      displayName: entry.displayName || existing.displayName,
      handle: entry.handle ?? existing.handle,
      selector: entry.selector ?? existing.selector,
      defaultSelector: entry.defaultSelector ?? existing.defaultSelector,
      harness: entry.harness ?? existing.harness,
      model: entry.model ?? existing.model,
      workspace: entry.workspace ?? existing.workspace,
      node: entry.node ?? existing.node,
      projectRoot: entry.projectRoot ?? existing.projectRoot,
      transport: entry.transport ?? existing.transport,
      sessionId: entry.sessionId ?? existing.sessionId,
      state:
        rankState(entry.state) >= rankState(existing.state)
          ? entry.state
          : existing.state,
      registrationKind:
        entry.registrationKind === "broker"
          ? entry.registrationKind
          : existing.registrationKind,
      routable: entry.routable || existing.routable,
    });
  };

  for (const discovered of setup.discoveredAgents) {
    const whoEntry = whoByAgentId.get(discovered.agentId);
    const identity = preferredWhoEntry(
      whoEntry,
      discovered.registrationKind === "discovered" ? "discovered" : "offline",
    );
    upsert({
      agentId: discovered.agentId,
      definitionId: discovered.definitionId,
      displayName: discovered.displayName,
      handle:
        discovered.instance.selector ||
        discovered.instance.defaultSelector ||
        null,
      selector: discovered.instance.selector || null,
      defaultSelector: discovered.instance.defaultSelector || null,
      state: identity.state,
      registrationKind: identity.registrationKind,
      routable: isRoutableState(identity.state),
      harness: discovered.runtime.harness ?? discovered.defaultHarness,
      model: null,
      workspace: discovered.instance.workspaceQualifier || null,
      node: discovered.instance.nodeQualifier || null,
      projectRoot: discovered.projectRoot,
      transport: discovered.runtime.transport ?? null,
      sessionId: null,
    });
  }

  for (const agent of Object.values(broker.snapshot.agents ?? {})) {
    if (agent.id === "operator") continue;
    if (isBuiltInDirectoryAgent(agent)) continue;

    const endpoints = endpointsByAgent.get(agent.id) ?? [];
    const preferredEndpoint = choosePreferredEndpoint(endpoints);
    const whoEntry = whoByAgentId.get(agent.id);
    const state = normalizeSearchableAgentState(
      whoEntry?.state ?? preferredEndpoint?.state,
      "offline",
    );

    upsert({
      agentId: agent.id,
      definitionId: agent.definitionId || agent.id,
      displayName: agent.displayName || agent.handle || agent.id,
      handle: normalizedStringOrNull(agent.handle),
      selector: normalizedStringOrNull(agent.selector),
      defaultSelector: normalizedStringOrNull(agent.defaultSelector),
      state,
      registrationKind: whoEntry?.registrationKind ?? "broker",
      routable: isRoutableState(state),
      harness: normalizedStringOrNull(preferredEndpoint?.harness),
      model: normalizedStringOrNull(
        typeof preferredEndpoint?.metadata?.model === "string"
          ? preferredEndpoint.metadata.model
          : typeof agent.metadata?.model === "string"
            ? agent.metadata.model
            : null,
      ),
      workspace: normalizedStringOrNull(agent.workspaceQualifier),
      node: normalizedStringOrNull(agent.nodeQualifier),
      projectRoot: normalizedStringOrNull(
        preferredEndpoint?.projectRoot ?? preferredEndpoint?.cwd,
      ),
      transport: normalizedStringOrNull(preferredEndpoint?.transport),
      sessionId: normalizedStringOrNull(preferredEndpoint?.sessionId),
    });
  }

  const entries = [...directory.values()].sort((left, right) => {
    const stateDelta = rankState(right.state) - rankState(left.state);
    if (stateDelta !== 0) return stateDelta;
    return left.displayName.localeCompare(right.displayName);
  });
  return { entries, rosterTags };
}

/** Roster tags by agent id; empty when the broker has no roster. */
async function loadRosterTagsForMcp(brokerUrl?: string, signal?: AbortSignal): Promise<Map<string, AgentRosterTag>> {
  return loadScoutRosterTags(
    brokerUrl ?? resolveScoutBrokerUrl(),
    signal ? { signal } : {},
  ).catch(() => new Map<string, AgentRosterTag>());
}

/** The agent a roster code (`OS-003`, `os003`, `003`) names, or null. Never a guess. */
function rosterAgentIdFor(label: string | undefined, tags: Map<string, AgentRosterTag>): string | null {
  const address = parseRosterAddress(label);
  if (!address) return null;
  for (const [agentId, tag] of tags) {
    if (tag.number !== address.number) continue;
    return !address.projectCode || address.projectCode === tag.projectCode ? agentId : null;
  }
  return null;
}

function withRosterTag(candidate: ScoutMcpAgentCandidate, tags: Map<string, AgentRosterTag>): ScoutMcpAgentCandidate {
  const roster = tags.get(candidate.agentId);
  return roster ? { ...candidate, roster } : candidate;
}

// The broker also caps /v1/agents/search at 50, before unified search filters.
const AGENT_CANDIDATE_LIMIT = 50;

export async function searchScoutAgentsForMcp(input: {
  onTotalMatched?: (total: number) => void;
  query?: string;
  currentDirectory: string;
  limit?: number;
  brokerUrl?: string;
  signal?: AbortSignal;
}): Promise<ScoutMcpAgentCandidate[]> {
  const debugTiming = process.env.OPENSCOUT_MCP_DEBUG_TIMING === "1";
  let mark = performance.now();
  const lap = (label: string) => {
    if (!debugTiming) return;
    console.error(`searchScoutAgentsForMcp ${label} ${Math.round(performance.now() - mark)}ms`);
    mark = performance.now();
  };
  const effectiveBrokerUrl = input.brokerUrl ?? resolveScoutBrokerUrl();
  const limit = Math.max(1, Math.min(input.limit ?? 10, AGENT_CANDIDATE_LIMIT));
  const params = new URLSearchParams();
  if (input.query?.trim()) params.set("q", input.query.trim());
  params.set("limit", String(limit));
  if (input.currentDirectory?.trim()) params.set("currentDirectory", input.currentDirectory.trim());
  try {
    const fast = await requestScoutBrokerJson<{ candidates?: ScoutMcpAgentCandidate[]; totalMatched?: number }>(
      effectiveBrokerUrl,
      `/v1/agents/search?${params.toString()}`,
      input.signal ? { signal: input.signal } : {},
    );
    if (Array.isArray(fast?.candidates)) {
      if (typeof fast.totalMatched === "number") input.onTotalMatched?.(fast.totalMatched);
      lap("broker-search");
      return fast.candidates;
    }
  } catch (error) {
    if (input.signal?.aborted) throw error;
    const status = error instanceof ScoutBrokerHttpError ? error.status : null;
    if (status !== 404 && status !== 405 && status !== 501) {
      // Fall through to legacy directory path only when the broker does not expose /v1/agents/search
      // or returned an incompatible error payload; rethrow fatal transport errors only if fallback also fails.
    }
  }
  const { entries, rosterTags } = await loadScoutAgentDirectoryWithRoster(
    input.currentDirectory,
    effectiveBrokerUrl,
    { includeRoster: true, ...(input.signal ? { signal: input.signal } : {}) },
  );
  lap("load");
  const directory = buildAgentCandidateDirectory(entries);
  const candidates = directory.candidates;
  lap("candidates");
  const rosterAgentId = rosterAgentIdFor(input.query, rosterTags);
  if (rosterAgentId) {
    const match = candidates.find((candidate) => candidate.agentId === rosterAgentId);
    return match ? [withRosterTag(withMinimalLabel(match, directory), rosterTags)] : [];
  }
  const normalizedQuery = normalizeSearchValue(input.query);
  const currentProjectRoot =
    await findNearestProjectRoot(input.currentDirectory) ?? input.currentDirectory;
  lap("projectRoot");

  const scored = candidates
    .map((candidate) => ({
      candidate,
      score:
        scoreAgentCandidate(candidate, normalizedQuery)
        + Math.max(
          0,
          scoreProjectLocalCandidate(candidate, currentProjectRoot, normalizedQuery),
        ),
    }))
    .filter((entry) => normalizedQuery.length === 0 || entry.score >= 0)
    .sort((left, right) => {
      const scoreDelta = right.score - left.score;
      if (scoreDelta !== 0) return scoreDelta;
      const stateDelta =
        rankState(right.candidate.state) - rankState(left.candidate.state);
      if (stateDelta !== 0) return stateDelta;
      return left.candidate.displayName.localeCompare(
        right.candidate.displayName,
      );
    });
  input.onTotalMatched?.(scored.length);
  const result = scored
    .slice(0, limit)
    .map((entry) => withRosterTag(withMinimalLabel(entry.candidate, directory), rosterTags));
  lap("score+sort+decorate");
  return result;
}

export async function resolveScoutAgentForMcp(input: {
  label: string;
  currentDirectory: string;
  brokerUrl?: string;
}): Promise<ScoutMcpResolveResult> {
  const rawLabel = input.label.trim();
  if (!rawLabel) {
    return { kind: "unresolved", candidate: null, candidates: [] };
  }

  const { entries, rosterTags } = await loadScoutAgentDirectoryWithRoster(
    input.currentDirectory,
    input.brokerUrl,
    { includeRoster: Boolean(parseRosterAddress(rawLabel)) },
  );
  const directory = buildAgentCandidateDirectory(entries);
  const candidates = directory.candidates;
  const rosterAgentId = rosterAgentIdFor(rawLabel, rosterTags);
  const rosterMatch = rosterAgentId
    ? candidates.find((candidate) => candidate.agentId === rosterAgentId)
    : undefined;
  if (rosterMatch) {
    return {
      kind: "resolved",
      candidate: withRosterTag(withMinimalLabel(rosterMatch, directory), rosterTags),
      candidates: [],
    };
  }
  const exactMatches = candidates.filter((candidate) =>
    exactCandidateMatches(candidate, rawLabel),
  );
  if (["scout", "openscout"].includes(normalizeSearchValue(rawLabel))) {
    const preferredStableScoutCandidate = findPreferredStableScoutCandidate(candidates);
    if (preferredStableScoutCandidate) {
      return {
        kind: "resolved",
        candidate: withMinimalLabel(preferredStableScoutCandidate, directory),
        candidates: [],
      };
    }
  }

  if (exactMatches.length === 1) {
    return {
      kind: "resolved",
      candidate: withMinimalLabel(exactMatches[0], directory),
      candidates: [],
    };
  }
  const preferredProjectLocalCandidate = await findPreferredProjectLocalCandidate(
    candidates,
    rawLabel,
    input.currentDirectory,
  );
  if (preferredProjectLocalCandidate) {
    return {
      kind: "resolved",
      candidate: withMinimalLabel(preferredProjectLocalCandidate, directory),
      candidates: [],
    };
  }
  if (exactMatches.length > 1) {
    return {
      kind: "ambiguous",
      candidate: null,
      candidates: withMinimalLabels(exactMatches, directory),
    };
  }

  const selector = parseAgentIdentity(
    rawLabel.startsWith("@") ? rawLabel : `@${rawLabel}`,
  );
  if (!selector) {
    return { kind: "unresolved", candidate: null, candidates: [] };
  }

  const diagnosis = diagnoseAgentIdentity(selector, directory.identityCandidates);

  if (diagnosis.kind === "resolved") {
    const match =
      candidates.find(
        (candidate) => candidate.agentId === diagnosis.match.agentId,
      ) ?? null;
    return {
      kind: match ? "resolved" : "unresolved",
      candidate: match ? withMinimalLabel(match, directory) : null,
      candidates: [],
    };
  }
  if (diagnosis.kind === "ambiguous") {
    const ambiguous = diagnosis.candidates
      .map((candidate) =>
        candidates.find((entry) => entry.agentId === candidate.agentId),
      )
      .filter((candidate): candidate is ScoutMcpAgentCandidate =>
        Boolean(candidate),
      );
    const preferredAmbiguousCandidate = await findPreferredProjectLocalCandidate(
      ambiguous,
      rawLabel,
      input.currentDirectory,
    );
    if (preferredAmbiguousCandidate) {
      return {
        kind: "resolved",
        candidate: withMinimalLabel(preferredAmbiguousCandidate, directory),
        candidates: [],
      };
    }
    return {
      kind: "ambiguous",
      candidate: null,
      candidates: withMinimalLabels(ambiguous, directory),
    };
  }

  return { kind: "unresolved", candidate: null, candidates: [] };
}

function defaultScoutMcpDependencies(
  env: NodeJS.ProcessEnv,
): ScoutMcpDependencies {
  return {
    openWorkPage: async (url) => {
      const opener = process.platform === "darwin" ? "/usr/bin/open"
        : process.platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY) ? "xdg-open" : null;
      if (!opener) return false;
      const result = await execSystemFile(opener, [url], { timeoutMs: 5_000 });
      return result.exitCode === 0;
    },
    replyTask: replyToScoutTask,
    submitFeedback: (feedback) => submitDiagnosticReport(feedback),
    resolveSenderId: async (senderId, currentDirectory, scopedEnv) => {
      // MCP never claims the operator: an operator result, whether resolved or
      // supplied by the model as senderId, becomes this session's agent id.
      const resolved = await resolveScoutSenderId(senderId, currentDirectory, scopedEnv);
      if (!isMcpOperatorSender(resolved)) return resolved;
      if (senderId?.trim()) {
        const sessionSender = await resolveScoutSenderId(undefined, currentDirectory, scopedEnv);
        if (!isMcpOperatorSender(sessionSender)) return sessionSender;
      }
      return mcpSessionAgentId(currentDirectory, scopedEnv);
    },
    resolveBrokerUrl: () => resolveScoutBrokerUrl(env),
    loadMessages: (input) => loadScoutMessages(input),
    readBrokerFeed: (input) => readScoutBrokerFeed(input),
    readTailEvents: (input) => readScoutTailEvents(input),
    searchAgents: searchScoutAgentsForMcp,
    resolveAgent: resolveScoutAgentForMcp,
    createAgentCard: ({
      projectPath,
      agentName,
      displayName,
      harness,
      model,
      provider,
      reasoningEffort,
      permissionProfile,
      currentDirectory,
      createdById,
      oneTimeUse,
      ttlMs,
    }) =>
      createScoutAgentCard({
        projectPath,
        agentName,
        displayName,
        harness,
        model,
        provider,
        reasoningEffort,
        permissionProfile,
        currentDirectory,
        createdById,
        oneTimeUse,
        ttlMs,
      }),
    startAgent: ({
      projectPath,
      agentName,
      harness,
      model,
      provider,
      reasoningEffort,
      permissionProfile,
      currentDirectory,
    }) =>
      upScoutAgent({
        projectPath,
        agentName,
        harness,
        model,
        provider,
        reasoningEffort,
        permissionProfile,
        currentDirectory,
      }),
    attachCurrentLocalSession: ({
      externalSessionId,
      transport,
      currentDirectory,
      projectRoot,
      agentId,
      alias,
      displayName,
      liveTerminal,
    }) =>
      attachScoutManagedLocalSession({
        externalSessionId,
        transport,
        currentDirectory,
        projectRoot,
        agentId,
        alias,
        displayName,
        liveTerminal,
      }),
    detectCurrentLiveTerminalSession: () => detectCurrentLiveTerminalSession(),
    sendMessage: ({
      requestId,
      senderId,
      body,
      targetLabel,
      channel,
      shouldSpeak,
      currentDirectory,
      source,
      wake,
      operatorSignal,
      aliasScope,
    }) =>
      sendScoutMessage({
        requestId,
        senderId,
        body,
        targetLabel,
        channel,
        shouldSpeak,
        currentDirectory,
        source,
        wake,
        operatorSignal,
        aliasScope,
      }),
    sendMessageToAgentIds: ({
      senderId,
      body,
      targetAgentIds,
      channel,
      shouldSpeak,
      currentDirectory,
      source,
    }) =>
      sendScoutMessageToAgentIds({
        senderId,
        body,
        targetAgentIds,
        channel,
        shouldSpeak,
        currentDirectory,
        source,
      }),
    replyMessage: ({
      requestId,
      completion,
      senderId,
      body,
      conversationId,
      replyToMessageId,
      shouldSpeak,
      attachments,
      currentDirectory,
      source,
    }) =>
      replyToScoutMessage({
        requestId,
        completion,
        senderId,
        body,
        conversationId,
        replyToMessageId,
        shouldSpeak,
        attachments,
        currentDirectory,
        source,
      }),
    scoutAskHandler: defaultScoutAskHandler,
    askQuestion: ({
      senderId,
      targetLabel,
      body,
      workItem,
      channel,
      shouldSpeak,
      labels,
      replyToSessionId,
      replyToSessionHarness,
      traceparent,
      replyMode,
      currentDirectory,
      source,
      aliasScope,
    }) =>
      askScoutQuestion({
        senderId,
        targetLabel,
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId,
        replyToSessionHarness,
        traceparent,
        replyMode,
        currentDirectory,
        source,
        aliasScope,
      }),
    askAgentById: ({
      senderId,
      targetAgentId,
      body,
      workItem,
      channel,
      shouldSpeak,
      labels,
      replyToSessionId,
      replyToSessionHarness,
      traceparent,
      replyMode,
      currentDirectory,
      source,
    }) =>
      askScoutAgentById({
        senderId,
        targetAgentId,
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId,
        replyToSessionHarness,
        traceparent,
        replyMode,
        currentDirectory,
        source,
      }),
    askSessionById: ({
      senderId,
      targetSessionId,
      body,
      workItem,
      channel,
      shouldSpeak,
      labels,
      replyToSessionId,
      replyToSessionHarness,
      traceparent,
      replyMode,
      currentDirectory,
      source,
    }) =>
      askScoutSessionById({
        senderId,
        targetSessionId,
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId,
        replyToSessionHarness,
        traceparent,
        replyMode,
        currentDirectory,
        source,
      }),
    updateWorkItem: (input) => updateScoutWorkItem(input),
    moveWorkItem: (input) => moveScoutWorkItem(input),
    reviewWorkMove: (input) => reviewScoutWorkMove(input),
    readWorkLifecycles: (workId) => readScoutWorkLifecycles(workId),
    waitForFlight: (baseUrl, flightId, options) =>
      waitForScoutFlight(baseUrl, flightId, options),
    getFlight: (baseUrl, flightId) => loadScoutFlight(baseUrl, flightId),
    getInvocationLifecycle: (baseUrl, invocationId) =>
      loadScoutInvocationLifecycle(baseUrl, invocationId),
    getInvocationContext: async (baseUrl, invocationId) => {
      const snapshot = await loadScoutInvocationSnapshot(baseUrl, invocationId);
      if (!snapshot?.invocation) return null;
      return {
        prompt: typeof snapshot.invocation.task === "string" ? snapshot.invocation.task : null,
        targetNodeId: snapshot.invocation.targetNodeId ?? null,
      };
    },
    getLocalNode: async (baseUrl) => {
      try {
        const client = createCliSpineClient(baseUrl);
        const { head } = await client.head();
        if (!head.nodeId) return null;
        try {
          const { record } = await client.get<{ id?: string; name?: string; hostName?: string }>("node", head.nodeId);
          return {
            id: record.id ?? head.nodeId,
            name: record.name ?? null,
            hostName: record.hostName ?? null,
          };
        } catch {
          return { id: head.nodeId, name: null, hostName: null };
        }
      } catch {
        return null;
      }
    },
    readLabelBrief: (label, baseUrl) => readScoutLabelBrief(label, baseUrl),
    readLabelCancelTargets: (label, requesterId, baseUrl) => readScoutLabelCancelTargets(label, requesterId, baseUrl),
    readLabelFeed: (label, baseUrl, options) =>
      readScoutLabelFeed(label, options, baseUrl),
    loadMeshOverview: (() => {
      const overviewCache = new Map<string, TtlCacheEntry<ScoutMeshOverview>>();
      const inventoryCache = new Map<string, TtlCacheEntry<Awaited<ReturnType<typeof loadScoutMachineInventory>>>>();
      return async (machine?: string, loadOptions?: { requireUnique?: boolean; skipStale?: boolean }) => {
        const suffix = `${loadOptions?.requireUnique ? ":u" : ""}${loadOptions?.skipStale ? ":s" : ""}`;
        const key = `${machine?.trim().toLowerCase() || "__all__"}${suffix}`;
        let inv: Awaited<ReturnType<typeof loadScoutMachineInventory>> | undefined;
        if (machine) {
          inv = await cachedWithTtl(inventoryCache, "inv", 10_000, () => loadScoutMachineInventory());
          const nodes = Object.values({ ...inv.knownNodes, [inv.localNode.id]: inv.localNode });
          let matches: ReturnType<typeof resolveScoutMachines>;
          try {
            matches = resolveScoutMachines(nodes, machine);
          } catch {
            return { machines: [], howTo: "" };
          }
          if (matches.length === 0 || (loadOptions?.requireUnique && matches.length !== 1)) {
            return { machines: [], howTo: "" };
          }
        }
        return cachedWithTtl(
          overviewCache,
          key,
          5_000,
          () => loadScoutMeshOverview(
            machine ? { machine, ...loadOptions } : {},
            inv ? { inventory: inv } : {},
          ),
        );
      };
    })(),
    loadCrewSummary: (() => {
      const crewCache = new Map<string, TtlCacheEntry<Awaited<ReturnType<typeof loadCliCrewWhoAmISummary>>>>();
      return (input) => cachedWithTtl(
        crewCache,
        `${input.currentDirectory}::${input.env.OPENSCOUT_CREW_ROLE?.trim() ?? ""}`,
        15_000,
        () => loadCliCrewWhoAmISummary({
          currentDirectory: input.currentDirectory,
          env: input.env,
          hostTimeoutMs: 800,
        }),
      );
    })(),
    readSessionRadar: (input, envOverride) => readObservedSessionRadar({ env: envOverride ?? env }, input),
    readSessionFleetRadar: (input) => readObservedSessionFleetRadar({ env }, input),
    readSessionBrief: (input) => readObservedSessionBrief({ env }, input),
  };
}

function resolveToolCurrentDirectory(
  currentDirectory: string | undefined,
  fallback: string,
): string {
  const trimmed = currentDirectory?.trim();
  return trimmed || fallback;
}

/**
 * Server instructions: the one Scout text every connected session reads on
 * its first turn, in every harness. Each line names what to reach for and
 * when; it is not a feature list. Keep it short — reach is the point.
 */
export const SCOUT_MCP_INSTRUCTIONS = [
  "Scout carries work between agents on this machine and on the operator's other mesh machines.",
  "- Ask another agent: `ask` (owned work, returns a receipt). Target a launch profile (`to: \"fable\"`, `\"opus\"`, `\"kimi\"`, `\"grok\"`, or `profile`), fresh repo work (`projectPath` + `harness`), or an existing agent/session. Pass `promptFile` for long briefs instead of escaping huge inline JSON; use fyi=true for news only.",
  "- Only look up recipients (`agent_search`, `host_list`) when the target is ambiguous or you are continuing prior work; if you already know the target or launch profile, call `ask` directly.",
  "- Work on another machine: `ask` with `on` (e.g. build-host), `projectPath` (folder on that machine), and `runtime` or `harness`. Do not ssh in to launch agents.",
  "- Long waits (>90s): run `scout wait <flightId> --timeout 1800` in the background for zero-polling reactive wakeup (or use `wait` / `flight_get` for short waits and progress keepalives). Reach the operator with `ask` (operator=true). Answer an assigned task with `reply` by task ref (the harness final turn is already an answer).",
  "- Past sessions & live work: use `session_radar`, `session_peek`, and `scout search` instead of grepping raw `~/.claude` or `~/.codex` logs.",
  "- Web pages (real browsers first, never headless Playwright/Puppeteer): `scua_browser_open` (`mode: \"regular\"` drives the Scout profile in normal Chrome; set up once with `scout browser setup`) then `scua_browser_snapshot` / `scua_browser_click` / `scua_browser_fill` / `scua_browser_screenshot`. No `scua_drive_begin` needed.",
  "- Native macOS apps on the off-screen Agent Screen: `scua_drive_begin` (`targets: [\"agent-screen\", \"<bundleId>\"]`, `tiers: [\"read\", \"act\"]`) then `scua_layer_open` / `scua_layer_snapshot` / `scua_act` / `scua_drive_release`. Scout Computer starts automatically on demand; errors return `retryable` and `next`.",
  "- Window layout: `scua_wm_*` (`scua_wm_windows`, `scua_wm_place`, `scua_wm_stage`, `scua_wm_distribute`, `scua_wm_undo`) needs no lease.",
  "- Visual progress, before/after captures, or diagrams: publish with `show`.",
  MCP_FEEDBACK_GUIDE,
  "- Deeper guides (when your host hides SKILL.md descriptions): read `scout/SKILL.md` (routing, profiles, replies, waits), `scout-computer/SKILL.md` (real browser & macOS apps), `scout-deck/SKILL.md` (slides), `scout-skills/SKILL.md` (skill catalog).",
  "- When Scout cannot do what you need, say which call failed and how, instead of working around it silently.",
].join("\n");

/** The line for Scout's own board, when the `tasks` group serves it. */
export const SCOUT_BOARD_MCP_INSTRUCTIONS =
  "- Scout's board (what `/board` means): `board_read` reads it and shows it inline on MCP Apps hosts. Filter by `blocked`, `ready` (available to claim) or `claimed`. Only claim when asked. Plan tasks and dependencies with `board_plan`. Take, renew or give back a card with `task_claim` / `task_renew` / `task_release`. Publish with `task_checkpoint` using the claim’s leaseGeneration and optionally the board’s laneHeadCommit as expectedHeadCommit.";

/** Instructions for the computer-only profile, which serves no coordination tools. */
export const SCOUT_COMPUTER_MCP_INSTRUCTIONS = [
  "Scout computer use: see and drive apps, browsers and windows on the operator's Mac.",
  SCOUT_MCP_INSTRUCTIONS.split("\n").filter(line => line.includes("scua_")).join("\n"),
  "- Release every lease with `scua_drive_release` when you are done, with a one-line summary of what you did.",
  "- When Scout cannot do what you need, say which call failed and how, instead of working around it silently.",
].join("\n");

/** Instructions for query-only profiles that expose `query` without `ask` or computer tools. */
export const SCOUT_QUERY_MCP_INSTRUCTIONS = [
  "Scout Query: run strictly read-only async JavaScript in QuickJS WASM (`query`) to join local Scout metadata.",
  "- Call `query` with `{ describe: \"all\" }` (or `core` | `session` | `providers` | `address` | `tools`) for the TypeScript API, then `{ code: \"...\" }` to fetch and shape everything in one round trip.",
  "- When Scout cannot do what you need, say which call failed and how, instead of working around it silently.",
].join("\n");

/** Build server instructions by independently composing only the tools enabled by `toolFilter`. */
export function buildScoutMcpInstructions(
  toolFilter: (toolName: string) => boolean,
  options: { env: NodeJS.ProcessEnv; shared?: boolean },
): string {
  const hasAsk = toolFilter("ask");
  const hasFeedback = toolFilter("feedback_send");
  const hasReply = toolFilter("reply");
  const waitTools = ["wait", "flight_get"].filter(toolFilter);
  const hasWait = toolFilter("wait");
  const lookupTools = ["agent_search", "host_list"].filter(toolFilter);
  const radarTools = ["session_radar", "session_peek"].filter(toolFilter);
  const hasShow = toolFilter("show");
  const hasBrowser = toolFilter("scua_browser_open");
  const browserFollow = [
    "scua_browser_snapshot",
    "scua_browser_click",
    "scua_browser_fill",
    "scua_browser_screenshot",
  ].filter(toolFilter);
  const hasDrive = toolFilter("scua_drive_begin");
  const driveFollow = [
    "scua_layer_open",
    "scua_layer_snapshot",
    "scua_act",
    "scua_drive_release",
  ].filter(toolFilter);
  const wmTools = [
    "scua_wm_windows",
    "scua_wm_place",
    "scua_wm_stage",
    "scua_wm_distribute",
    "scua_wm_undo",
  ].filter(toolFilter);
  const hasComputer = hasBrowser || hasDrive || wmTools.length > 0 || toolFilter("scua_act");
  const hasQuery = toolFilter("query");
  const hasBoard = toolFilter("board_read");
  const hasBoardInline = !options.shared && toolFilter("show_board_inline");
  const hasCoord = hasAsk || hasReply || waitTools.length > 0 || lookupTools.length > 0 || hasShow;

  if (!hasFeedback && !hasCoord && !hasComputer && !hasQuery && !hasBoard && !hasBoardInline) {
    return "";
  }
  if (!hasFeedback && !hasCoord && !hasComputer && !hasBoard && !hasBoardInline && hasQuery) {
    return SCOUT_QUERY_MCP_INSTRUCTIONS;
  }

  const lines: string[] = [];
  if (hasCoord) {
    lines.push("Scout carries work between agents on this machine and on the operator's other mesh machines.");
  } else if (hasComputer) {
    lines.push("Scout computer use: see and drive apps, browsers and windows on the operator's Mac.");
  } else if (hasQuery) {
    lines.push("Scout Query: run strictly read-only async JavaScript in QuickJS WASM (`query`) to join local Scout metadata.");
  } else {
    lines.push("Scout workspace tools.");
  }

  if (hasAsk) {
    lines.push(
      "- Ask another agent: `ask` (owned work, returns a receipt). Target a launch profile (`to: \"fable\"`, `\"opus\"`, `\"kimi\"`, `\"grok\"`, or `profile`), fresh repo work (`projectPath` + `harness`), or an existing agent/session. Pass `promptFile` for long briefs instead of escaping huge inline JSON; use fyi=true for news only.",
    );
    if (lookupTools.length > 0) {
      lines.push(
        `- Only look up recipients (${lookupTools.map((t) => `\`${t}\``).join(", ")}) when the target is ambiguous or you are continuing prior work; if you already know the target or launch profile, call \`ask\` directly.`,
      );
    }
    lines.push(
      "- Work on another machine: `ask` with `on` (e.g. build-host), `projectPath` (folder on that machine), and `runtime` or `harness`. Do not ssh in to launch agents.",
    );
  }
  if (waitTools.length > 0 || hasAsk || hasReply) {
    const followParts: string[] = [];
    if (hasWait) {
      followParts.push(
        `Long waits (>90s): run \`scout wait <flightId> --timeout 1800\` in the background for zero-polling reactive wakeup (or use ${waitTools.map((t) => `\`${t}\``).join(" / ")} for short waits and progress keepalives).`,
      );
    } else if (waitTools.length > 0) {
      followParts.push(`Follow up on an ask with ${waitTools.map((t) => `\`${t}\``).join(" / ")}.`);
    }
    if (hasAsk) followParts.push("Reach the operator with `ask` (operator=true).");
    if (hasReply) followParts.push("Answer an assigned task with `reply` by task ref (the harness final turn is already an answer).");
    if (followParts.length > 0) lines.push(`- ${followParts.join(" ")}`);
  }
  if (radarTools.length > 0) {
    lines.push(
      `- Past sessions & live work: use ${radarTools.map((t) => `\`${t}\``).join(", ")}, and \`scout search\` instead of grepping raw \`~/.claude\` or \`~/.codex\` logs.`,
    );
  }
  if (hasBrowser) {
    const followSuffix = browserFollow.length > 0
      ? ` then ${browserFollow.map((t) => `\`${t}\``).join(" / ")}`
      : "";
    lines.push(
      `- Web pages (real browsers first, never headless Playwright/Puppeteer): \`scua_browser_open\` (\`mode: "regular"\` drives the Scout profile in normal Chrome; set up once with \`scout browser setup\`)${followSuffix}.${hasDrive ? " No `scua_drive_begin` needed." : ""}`,
    );
  }
  if (hasDrive) {
    const followSuffix = driveFollow.length > 0
      ? ` then ${driveFollow.map((t) => `\`${t}\``).join(" / ")}`
      : "";
    lines.push(
      `- Native macOS apps on the off-screen Agent Screen: \`scua_drive_begin\` (\`targets: ["agent-screen", "<bundleId>"]\`, \`tiers: ["read", "act"]\`)${followSuffix}. Scout Computer starts automatically on demand; errors return \`retryable\` and \`next\`.`,
    );
  }
  if (wmTools.length > 0) {
    lines.push(
      `- Window layout: \`scua_wm_*\` (${wmTools.map((t) => `\`${t}\``).join(", ")}) needs no lease.`,
    );
  }
  if (hasDrive && !hasCoord && toolFilter("scua_drive_release")) {
    lines.push("- Release every lease with `scua_drive_release` when you are done, with a one-line summary of what you did.");
  }
  if (hasShow) {
    lines.push("- Visual progress, before/after captures, or diagrams: publish with `show`.");
  }
  if (hasQuery) {
    lines.push(
      "- Local read brief & multi-source queries: `query` (call with `{}` for a fast budgeted local brief without writing JS, `code` to join local metadata in one call, or `describe: \"all\"` for TypeScript declarations).",
    );
  }
  if (hasBoard) {
    const taskTools = LOCAL_MCP_TOOL_GROUPS.tasks.filter(name => name !== "board_read" && toolFilter(name));
    lines.push(
      taskTools.length === LOCAL_MCP_TOOL_GROUPS.tasks.length - 1
        ? SCOUT_BOARD_MCP_INSTRUCTIONS
        : taskTools.length > 0
          ? `- Scout's board (what \`/board\` means): \`board_read\` reads it and shows it inline on MCP Apps hosts; manage cards with ${taskTools.map((t) => `\`${t}\``).join(" / ")}.`
          : "- Scout's board (what `/board` means): `board_read` reads it and shows it inline on MCP Apps hosts.",
    );
  }
  if (hasBoardInline) {
    const extra = boardInstructions(options.env);
    if (extra) lines.push(extra);
  }
  if (hasCoord) {
    const guides = [
      "`scout/SKILL.md` (routing, profiles, replies, waits)",
      ...(hasComputer ? ["`scout-computer/SKILL.md` (real browser & macOS apps)"] : []),
      "`scout-deck/SKILL.md` (slides)",
      "`scout-skills/SKILL.md` (skill catalog)",
    ];
    lines.push(`- Deeper guides (when your host hides SKILL.md descriptions): read ${guides.join(", ")}.`);
  }
  if (hasFeedback) lines.push(MCP_FEEDBACK_GUIDE);
  lines.push("- When Scout cannot do what you need, say which call failed and how, instead of working around it silently.");
  return lines.join("\n");
}

export function createScoutMcpServer(options: {
  remotePrincipal?: boolean;
  defaultCurrentDirectory: string;
  env?: NodeJS.ProcessEnv;
  dependencies?: Partial<ScoutMcpDependencies>;
  profile?: LocalMcpProfile;
  toolFilter?: (toolName: string) => boolean;
  queryGrantFilter?: (grant: ScoutQueryGrant) => boolean;
  /** For a server whose tools serve many connections: the connection of the current call. */
  sessionScope?: () => ScoutMcpSessionScope | undefined;
}): McpServer {
  const env = options.env ?? process.env;
  const deps: ScoutMcpDependencies = {
    ...defaultScoutMcpDependencies(env),
    ...options.dependencies,
  };

  // Tool exposure policy and query read grants derive from one profile
  // table. Never allow a profile's grants to silently widen a narrower custom
  // toolFilter: reject conflicting policy inputs up front.
  if (options.profile && options.toolFilter && options.toolFilter !== options.profile.includes) {
    throw new Error("Conflicting MCP policy: pass either `profile` or a custom `toolFilter`, not both.");
  }
  const resolvedProfile = options.profile
    ?? (!options.toolFilter ? resolveLocalMcpProfile(env.OPENSCOUT_MCP_PROFILE) : undefined);
  const toolFilter = options.toolFilter ?? resolvedProfile!.includes;
  const baseQueryGrantFilter = resolvedProfile?.queryGrants ?? deriveScoutQueryGrantsFromToolFilter(toolFilter);
  const queryGrantFilter = options.queryGrantFilter
    ? (grant: ScoutQueryGrant) => baseQueryGrantFilter(grant) && options.queryGrantFilter!(grant)
    : baseQueryGrantFilter;

  const codex = resolvedProfile?.name === "codex";
  const server = new McpServer({
    name: "openscout",
    version: SCOUT_APP_VERSION,
  }, {
    instructions: codex ? [
      "Scout works on one machine. Start with session_radar locally. Only query connected machines when requested. Pass a returned ref to session_peek for a read-only brief.",
      SCOUT_BOARD_MCP_INSTRUCTIONS,
      ...(toolFilter("ask") ? [
        "Use query with {} for a read-only local brief, or describe all before running bounded metadata queries.",
        "Only when asked to delegate, use ask with an explicit recipient or projectPath and harness codex. Follow the receipt with wait. Use reply only for an assigned task. Installing Scout authorizes no sends or launches.",
      ] : []),
      ...(toolFilter("feedback_send") ? [MCP_FEEDBACK_GUIDE] : []),
      "An empty board is valid. Offer to draft a plan in chat first. Create or change tasks only on explicit request. A plan does not launch workers.",
      "For Canvas review, call show with a title, content and review questions. This works even without a running Scout broker and publishes nothing.",
      "Board and sessions require a compatible local Scout broker. If unavailable, explain how to run openscout-runtime broker with Bun and @openscout/scout. Never install or start services without permission.",
    ].join("\n") : buildScoutMcpInstructions(toolFilter, {
      env,
      shared: Boolean(options.sessionScope),
    }),
  });

  if (options.sessionScope) sessionScopeResolvers.set(server, options.sessionScope);
  const notificationLifetime = new AbortController();
  notificationLifetimes.set(server, notificationLifetime.signal);
  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    notificationLifetime.abort();
    previousOnClose?.();
  };

  const registerTool = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, ...rest: unknown[]) => {
    if (!toolFilter(name)) return undefined;
    return registerTool(name, ...rest);
  }) as typeof server.registerTool;

  if (!codex && !options.sessionScope) registerBoardApp(server, env, toolFilter);

  registerRoutingTools(server, routingToolDependencies(deps.resolveBrokerUrl()));
  registerRouteContext(server, routeContextDependencies({ brokerUrl: deps.resolveBrokerUrl() }),
    toolFilter("route_context") && toolFilter("ask"));
  registerSessionDiscoveryTools(server, sessionDiscoveryDependencies(resolveScoutWebOrigin(env), { env }));
  registerHerdrWorkspaceTools(server, herdrWorkspacesDependencies({ env }));
  registerSessionSendTool(server, sessionSendDependencies(env, deps.resolveBrokerUrl()));
  registerExecuteTool(server, {
    resolveBrokerUrl: () => deps.resolveBrokerUrl(),
    resolveRequesterId: (currentDirectory) => resolveMcpSenderId(
      deps,
      undefined,
      resolveToolCurrentDirectory(currentDirectory, options.defaultCurrentDirectory),
      env,
    ),
  });
  registerFlightCancelTool(server, (id, options) => cancelScoutFlight(deps.resolveBrokerUrl(), id, options));
  registerAttachmentReaderTool(server, {
    currentContext: () => parseScoutReplyContextFromEnv(env),
    lookupMessage: async (id) => {
      const baseUrl = deps.resolveBrokerUrl();
      const socketPath = resolveBrokerSocketPathForBaseUrl(baseUrl);
      const [msgPayload, nodePayload] = await Promise.all([
        requestScoutBrokerJson<{ message?: import("@openscout/protocol").MessageRecord }>(
          baseUrl,
          `/v1/messages/${encodeURIComponent(id)}`,
          { socketPath, signal: AbortSignal.timeout(5_000) },
        ).catch(() => null),
        requestScoutBrokerJson<{ nodeId?: string }>(
          baseUrl,
          "/v1/head",
          { socketPath, signal: AbortSignal.timeout(5_000) },
        ).catch(() => null),
      ]);
      return { message: msgPayload?.message ?? null, localNodeId: nodePayload?.nodeId ?? null };
    },
    brokerUrl: deps.resolveBrokerUrl(),
    env,
  });

  const aliasBrokerRequest = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await fetch(new URL(path, deps.resolveBrokerUrl()), {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    });
    const payload = await response.json().catch(() => ({})) as T & { error?: string; detail?: string };
    if (!response.ok) throw new Error(payload.detail ?? payload.error ?? `broker returned HTTP ${response.status}`);
    return payload;
  };

  registerOperatorHubTools(server, aliasBrokerRequest);

  registerIntegrationTools(server, aliasBrokerRequest, { env, get defaultCurrentDirectory() { return options.defaultCurrentDirectory; } });
  registerDiffTools(server, aliasBrokerRequest);
  registerBrowserTools(server);
  const computerClient = createScoutComputerClient();
  const windowManager = createScoutWindowManager();
  registerComputerTools(server, computerClient);
  registerMemoryTools(server, { env });
  registerWindowTools(server, windowManager);
  const configuredWebPort = (env.OPENSCOUT_WEB_PORT ?? env.SCOUT_WEB_PORT ?? "").trim();
  const extraFrameDomains = [
    deps.resolveBrokerUrl(),
    ...(configuredWebPort && /^\d+$/.test(configuredWebPort)
      ? [`http://127.0.0.1:${configuredWebPort}`, `http://localhost:${configuredWebPort}`]
      : []),
  ];
  // Card context for the inline tracker: the prompt sent and whether the worker is
  // on this node. Both are fixed for an invocation, so read them once per invocation.
  const appInvocationContext = new Map<string, Promise<{ prompt: string | null; targetNodeId: string | null }>>();
  let appLocalNode: Promise<{ id: string | null; name: string | null; hostName: string | null }> | null = null;
  const readAppInvocationContext = (brokerUrl: string, invocationId: string) => {
    let pending = appInvocationContext.get(invocationId);
    if (!pending) {
      pending = (deps.getInvocationContext?.(brokerUrl, invocationId) ?? Promise.resolve(null))
        .then((context) => context ?? { prompt: null, targetNodeId: null })
        .catch(() => {
          appInvocationContext.delete(invocationId);
          return { prompt: null, targetNodeId: null };
        });
      appInvocationContext.set(invocationId, pending);
    }
    return pending;
  };
  const readAppLocalNode = (brokerUrl: string) => {
    appLocalNode ??= (deps.getLocalNode?.(brokerUrl) ?? Promise.resolve(null))
      .then((node) => node ?? { id: null, name: null, hostName: null })
      .catch(() => {
        appLocalNode = null;
        return { id: null, name: null, hostName: null };
      });
    return appLocalNode;
  };

  const asOptionalNumber = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;

  const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === "object" && !Array.isArray(value);

  const extractFlightRuntimeMetadata = (flight: ScoutFlightRecord) => {
    const meta = isPlainObject(flight.metadata) ? flight.metadata : {};
    const trace = flightSessionTrace(meta as Parameters<typeof flightSessionTrace>[0]);
    const lastTrace = trace.at(-1);
    const dispatchAck = isPlainObject(meta.dispatchAck) ? meta.dispatchAck : null;
    const dispatchOutcome = isPlainObject(meta.dispatchOutcome) ? meta.dispatchOutcome : null;
    const waitingOn = isPlainObject(meta.waitingOn) ? meta.waitingOn : null;
    const returnAddress = isPlainObject(meta.returnAddress) ? meta.returnAddress : null;

    const rawTargetSession = metadataStringValue(meta, "targetSessionId");
    const nonPlaceholderTargetSession =
      rawTargetSession && !rawTargetSession.startsWith("session-") ? rawTargetSession : null;
    const sessionId =
      lastTrace?.sessionId
      ?? metadataStringValue(dispatchAck ?? undefined, "sessionId")
      ?? metadataStringValue(meta, "sessionId")
      ?? nonPlaceholderTargetSession;

    const harness =
      lastTrace?.harness
      ?? metadataStringValue(dispatchAck ?? undefined, "harness")
      ?? metadataStringValue(meta, "harness");

    const lastActivityAt =
      asOptionalNumber(meta.lastEvidenceAt)
      ?? asOptionalNumber(meta.lastActivityAt)
      ?? asOptionalNumber(lastTrace?.lastAcknowledgedAt)
      ?? asOptionalNumber(dispatchAck?.acknowledgedAt);

    const acknowledgedAt =
      asOptionalNumber(dispatchAck?.acknowledgedAt)
      ?? asOptionalNumber(lastTrace?.startedAt);

    const workId =
      metadataStringValue(meta, "workId")
      ?? metadataStringValue(meta, "collaborationRecordId");

    const conversationId =
      metadataStringValue(meta, "conversationId")
      ?? metadataStringValue(returnAddress ?? undefined, "conversationId");

    const waitingOnLabel =
      metadataStringValue(waitingOn ?? undefined, "label")
      ?? metadataStringValue(waitingOn ?? undefined, "reason");

    const dispatchReason =
      metadataStringValue(dispatchOutcome ?? undefined, "reason")
      ?? metadataStringValue(dispatchOutcome ?? undefined, "status");

    return {
      sessionId,
      harness,
      lastActivityAt,
      acknowledgedAt,
      workId,
      conversationId,
      waitingOnLabel,
      dispatchReason,
    };
  };

  const toAppFlightSummary = async (
    brokerUrl: string,
    flight: ScoutFlightRecord,
  ): Promise<ScoutMcpAppFlightSummary> => {
    const runtimeMeta = extractFlightRuntimeMetadata(flight);
    const [invocationContext, localNode] = await Promise.all([
      flight.invocationId
        ? readAppInvocationContext(brokerUrl, flight.invocationId)
        : Promise.resolve({ prompt: null, targetNodeId: null }),
      readAppLocalNode(brokerUrl),
    ]);
    const targetNodeId = invocationContext.targetNodeId
      ?? metadataStringValue(flight.metadata, "targetNodeId");
    const agentHost = flight.targetAgentId?.includes(".")
      ? flight.targetAgentId.slice(flight.targetAgentId.indexOf(".") + 1)
      : null;
    const hostIsLocal = targetNodeId
      ? Boolean(localNode.id && targetNodeId === localNode.id)
      : localNode.id !== null
        && (!agentHost || [localNode.name, localNode.hostName].some((name) => name && name.toLowerCase().startsWith(agentHost.toLowerCase())));
    const follow = buildScoutFollowArtifacts({
      flight,
      flightId: flight.id,
      invocationId: flight.invocationId,
      targetAgentId: flight.targetAgentId,
      conversationId: runtimeMeta.conversationId,
      workId: runtimeMeta.workId,
      workItem: null,
    }, env);
    return {
      id: flight.id,
      invocationId: flight.invocationId,
      workId: runtimeMeta.workId,
      title: metadataStringValue(flight.metadata, "title"),
      targetDisplayName: metadataStringValue(flight.metadata, "targetDisplayName"),
      requesterId: flight.requesterId ?? null,
      targetAgentId: flight.targetAgentId,
      sessionId: runtimeMeta.sessionId,
      harness: runtimeMeta.harness,
      state: flight.state,
      summary: flight.summary ?? null,
      output: flight.output ?? null,
      error: flight.error ?? null,
      startedAt: flight.startedAt ?? null,
      completedAt: flight.completedAt ?? null,
      lastActivityAt: runtimeMeta.lastActivityAt,
      acknowledgedAt: runtimeMeta.acknowledgedAt,
      waitingOnLabel: runtimeMeta.waitingOnLabel,
      dispatchReason: runtimeMeta.dispatchReason,
      followUrl: follow.followUrl ?? follow.links.follow ?? null,
      workUrl: follow.links.work ?? null,
      prompt: invocationContext.prompt,
      hostIsLocal,
      targetNodeId: targetNodeId ?? null,
      hostName: hostIsLocal ? (localNode.name ?? localNode.hostName ?? agentHost) : agentHost,
    };
  };

  const resolveAllowedPreviewRoots = (): string[] => {
    const homeDir = env.HOME?.trim() ? resolve(env.HOME.trim()) : null;
    const candidatePreviewRoots = [
      options.defaultCurrentDirectory,
      homeDir ? resolve(homeDir, ".openscout", "shows") : undefined,
      homeDir ? resolve(homeDir, ".openscout", "artifacts") : undefined,
      homeDir ? resolve(homeDir, ".scout-desk", "grabs") : undefined,
      env.OPENSCOUT_SHOWS_DIR,
      env.TMPDIR,
    ];
    return candidatePreviewRoots.filter((entry): entry is string => {
      if (typeof entry !== "string" || !entry.trim()) return false;
      const normalized = resolve(entry.trim());
      if (normalized === "/" || (homeDir && normalized === homeDir)) return false;
      return true;
    });
  };

  // The board read behind both `board_read` and the board page's snapshot.
  const boardReadDeps: Pick<BoardToolDeps, "readBoard" | "resolveWorkUrl"> = {
    readBoard: (boardId, query) => (deps.readBoard ?? readScoutBoard)(boardId, query, deps.resolveBrokerUrl()),
    resolveWorkUrl: codex ? undefined : workId => buildScoutPath(resolveScoutWebOrigin(env), `/work/${encodeURIComponent(workId)}`),
  };

  registerScoutMcpApps(server, {
    codex,
    frameDomains: extraFrameDomains,
    openWork: async (workId, origin) => {
      // Never pass an iframe-supplied URL to the OS or silently switch instances.
      const web = new URL(resolveScoutWebOrigin(env));
      if (!isLoopbackProofOrigin(web) || web.origin !== origin || web.href !== web.origin + "/") return false;
      const url = buildScoutPath(web.origin, `/work/${encodeURIComponent(workId)}`);
      return deps.openWorkPage(url).catch(() => false);
    },
    allowedPreviewRoots: resolveAllowedPreviewRoots,
    getFlight: async (flightId) => {
      const brokerUrl = deps.resolveBrokerUrl();
      const flight = await deps.getFlight(brokerUrl, flightId);
      if (!flight) return null;
      return toAppFlightSummary(brokerUrl, flight);
    },
    cancelFlight: (flightId) => cancelScoutFlight(deps.resolveBrokerUrl(), flightId),
    readFlightTail: async ({ sessionId, flightId, nodeId, limit }) => {
      const brokerUrl = deps.resolveBrokerUrl();
      try {
        const result = await deps.readTailEvents({
          baseUrl: brokerUrl,
          limit,
          sessionId: sessionId || undefined,
          query: sessionId ? undefined : flightId,
          ...(nodeId ? { nodeId } : {}),
          transcripts: true,
        });
        return result.events.map((ev) => ({
          ts: typeof ev.ts === "number" ? ev.ts : undefined,
          kind: typeof ev.kind === "string" ? ev.kind : undefined,
          source: typeof ev.source === "string" ? ev.source : undefined,
          summary: typeof ev.summary === "string" ? ev.summary : undefined,
        }));
      } catch {
        return [];
      }
    },
    readWorkSnapshot: async ({ workId: requestedWorkId, flightId: requestedFlightId, selectedFlightId, limit }) => {
      const brokerUrl = deps.resolveBrokerUrl();
      const primaryFlightRecord = requestedFlightId
        ? await deps.getFlight(brokerUrl, requestedFlightId).catch(() => null)
        : null;
      const primarySummary = primaryFlightRecord
        ? await toAppFlightSummary(brokerUrl, primaryFlightRecord)
        : null;

      const broker = await loadScoutBrokerContext(brokerUrl).catch(() => null);
      const flightsMap = broker?.snapshot?.flights ?? {};
      const allFlights = Object.values(flightsMap) as ScoutFlightRecord[];
      const snapAny = (broker?.snapshot ?? {}) as Record<string, unknown>;
      const collabRaw = snapAny.collaborationRecords ?? snapAny.workItems ?? {};
      const collabRecords = Object.values(collabRaw as Record<string, Record<string, unknown>>);
      const workItemsById = new Map<string, Record<string, unknown>>();
      for (const rec of collabRecords) {
        if (typeof rec?.id === "string") workItemsById.set(rec.id, rec);
      }

      const initialWorkId = requestedWorkId ?? primarySummary?.workId ?? null;
      // Follow parent pointers up one hop so clicking a child flight still discovers its swarm root.
      let rootWorkId = initialWorkId;
      if (rootWorkId) {
        const currentRec = workItemsById.get(rootWorkId);
        const currentMeta = isPlainObject(currentRec?.metadata) ? currentRec.metadata : {};
        const parentRef =
          metadataStringValue(currentMeta, "rootWorkId")
          ?? metadataStringValue(currentMeta, "parentWorkId")
          ?? metadataStringValue(currentMeta, "planningTaskId");
        if (parentRef) rootWorkId = parentRef;
      }

      // Collect related work IDs (root + spawned/child items + same sweep/plan).
      const relatedWorkIds = new Set<string>();
      if (initialWorkId) relatedWorkIds.add(initialWorkId);
      if (rootWorkId) relatedWorkIds.add(rootWorkId);
      const rootRecord = rootWorkId ? workItemsById.get(rootWorkId) : undefined;
      const rootRelations = Array.isArray(rootRecord?.relations) ? rootRecord.relations : [];
      for (const rel of rootRelations) {
        if (isPlainObject(rel) && (rel.kind === "spawns" || rel.kind === "blocks") && typeof rel.targetId === "string") {
          relatedWorkIds.add(rel.targetId);
        }
      }
      if (rootWorkId) {
        for (const rec of workItemsById.values()) {
          const recId = typeof rec.id === "string" ? rec.id : null;
          if (!recId) continue;
          const recMeta = isPlainObject(rec.metadata) ? rec.metadata : {};
          const parent =
            metadataStringValue(recMeta, "rootWorkId")
            ?? metadataStringValue(recMeta, "parentWorkId")
            ?? metadataStringValue(recMeta, "planningTaskId");
          if (parent === rootWorkId) relatedWorkIds.add(recId);
        }
      }

      // Optional: discover a matching design sweep run + work_evidence artifacts (fail-open).
      type SweepListPayload = {
        sweeps?: Array<{
          run: { id: string; rootWorkId: string; state: string; connectionId?: string | null };
          params: {
            channel?: string;
            representativePage?: string;
            pages?: Array<{ pageKey: string; workId: string; route?: string; title?: string; round?: number; state?: string }>;
          };
        }>;
      };
      type SweepDetailPayload = {
        run: { id: string; rootWorkId: string; state: string };
        params: {
          channel?: string;
          brief?: string;
          representativePage?: string;
          pages?: Array<{ pageKey: string; workId: string; route?: string; title?: string; round?: number; state?: string }>;
        };
        evidence?: Array<{
          id: string;
          workId?: string | null;
          round?: number;
          kind: string;
          ref: string;
          sha256?: string;
          supersededBy?: string | null;
          createdAt?: number;
        }>;
      };

      let matchedSweep: SweepDetailPayload | null = null;
      if (relatedWorkIds.size > 0 && broker) {
        const sweepsList = await aliasBrokerRequest<SweepListPayload>("/v1/work/sweeps").catch((): SweepListPayload => ({}));
        const hit = (sweepsList.sweeps ?? []).find((item) =>
          relatedWorkIds.has(item.run.rootWorkId)
          || (item.params.pages ?? []).some((p) => relatedWorkIds.has(p.workId)),
        );
        if (hit) {
          rootWorkId = hit.run.rootWorkId;
          relatedWorkIds.add(hit.run.rootWorkId);
          for (const p of hit.params.pages ?? []) relatedWorkIds.add(p.workId);
          matchedSweep = await aliasBrokerRequest<SweepDetailPayload>(
            `/v1/work/sweeps/${encodeURIComponent(hit.run.id)}`,
          ).catch(() => null);
        }
      }

      // Collect all broker flights tied to any related work item (plus the requested primary flight).
      const matchedFlightsMap = new Map<string, ScoutFlightRecord>();
      if (primaryFlightRecord) matchedFlightsMap.set(primaryFlightRecord.id, primaryFlightRecord);
      if (relatedWorkIds.size > 0) {
        for (const f of allFlights) {
          const fm = extractFlightRuntimeMetadata(f);
          if (fm.workId && relatedWorkIds.has(fm.workId)) {
            matchedFlightsMap.set(f.id, f);
          }
        }
      }

      const members: WorkTopologyMember[] = [];
      const seenMemberWorkIds = new Set<string>();
      const allTextForFiles: string[] = [];

      for (const f of [...matchedFlightsMap.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))) {
        const fm = extractFlightRuntimeMetadata(f);
        const rec = fm.workId ? workItemsById.get(fm.workId) : undefined;
        const label =
          (typeof rec?.title === "string" && rec.title.trim())
          || f.targetAgentId?.trim()
          || f.id;
        const phase = normalizeWorkTopologyPhase(f.state);
        if (fm.workId) seenMemberWorkIds.add(fm.workId);
        if (f.summary) allTextForFiles.push(f.summary);
        if (f.output) allTextForFiles.push(f.output);
        members.push({
          flightId: f.id,
          workId: fm.workId,
          label,
          agentId: f.targetAgentId ?? null,
          harness: fm.harness,
          state: f.state,
          phase,
          terminal: phase === "completed" || phase === "failed" || phase === "cancelled",
          summary: f.summary ?? null,
          error: f.error ?? null,
          startedAt: f.startedAt ?? null,
          completedAt: f.completedAt ?? null,
          durationMs: f.startedAt ? Math.max(0, (f.completedAt ?? Date.now()) - f.startedAt) : null,
        });
      }

      // Include orchestrated panel/relay workers (including planned stages & pending synthesizer).
      let matchedWorkRun: WorkRunSummary | null = null;
      if (rootWorkId && broker) {
        matchedWorkRun = await aliasBrokerRequest<WorkRunSummary>(
          `/v1/work/runs/${encodeURIComponent(rootWorkId)}`,
        ).catch(() => null);
      }
      if (matchedWorkRun) {
        const seenFlightIds = new Set(members.map((m) => m.flightId).filter(Boolean));
        const plannedMembers = matchedWorkRun.synthesizer
          ? [...matchedWorkRun.workers, matchedWorkRun.synthesizer]
          : matchedWorkRun.workers;
        for (const worker of plannedMembers) {
          if (worker.flightId && seenFlightIds.has(worker.flightId)) continue;
          if (worker.workId && seenMemberWorkIds.has(worker.workId)) continue;
          if (worker.workId) seenMemberWorkIds.add(worker.workId);
          const phase = normalizeWorkTopologyPhase(worker.state === "planned" ? "queued" : worker.state);
          members.push({
            flightId: worker.flightId ?? null,
            workId: worker.workId ?? null,
            label: worker.label,
            agentId: worker.agentTarget ?? null,
            harness: worker.harness ?? worker.profile ?? null,
            role: worker.stageRole === "synthesizer" ? "synthesizer" : (worker.role ?? worker.stageRole),
            state: worker.state,
            phase,
            terminal: phase === "completed" || phase === "failed" || phase === "cancelled",
            summary: worker.summary ?? null,
            error: worker.error ?? null,
            startedAt: worker.startedAt ?? null,
            completedAt: worker.completedAt ?? null,
            durationMs: null,
          });
        }
      }

      // Include sweep pages that don't yet have a broker flight (e.g. gated siblings waiting on calibration).
      for (const page of matchedSweep?.params.pages ?? []) {
        if (seenMemberWorkIds.has(page.workId)) continue;
        seenMemberWorkIds.add(page.workId);
        const pagePhase = normalizeWorkTopologyPhase(page.state ?? "queued");
        members.push({
          flightId: null,
          workId: page.workId,
          label: page.title?.trim() || page.route?.trim() || page.pageKey,
          role: page.pageKey === matchedSweep?.params.representativePage ? "representative" : "sibling",
          state: page.state ?? "queued",
          phase: pagePhase,
          terminal: pagePhase === "completed" || pagePhase === "failed" || pagePhase === "cancelled",
          round: page.round ?? 1,
        });
      }

      const topology = deriveWorkTopology({
        rootWorkId,
        sweepRunId: matchedSweep?.run.id ?? null,
        boardChannel: matchedSweep?.params.channel ?? null,
        hasChildWorkItems: relatedWorkIds.size >= 2,
        members,
      });

      // Collect artifacts from work_evidence + safe file paths across all member outputs.
      const artifacts: ScoutMcpAppWorkArtifact[] = [];
      const seenPaths = new Set<string>();
      const filePaths: string[] = [];

      for (const ev of matchedSweep?.evidence ?? []) {
        if (ev.supersededBy) continue;
        const safePath = ev.ref.startsWith("/") && isSafePreviewPath(ev.ref) ? ev.ref : null;
        if (safePath && !seenPaths.has(safePath)) {
          seenPaths.add(safePath);
          filePaths.push(safePath);
        }
        artifacts.push({
          id: ev.id,
          kind: ev.kind,
          label: safePath ? basename(safePath) : ev.kind,
          path: safePath,
          ref: ev.ref,
          round: ev.round ?? null,
          sha256: ev.sha256 ?? null,
          workId: ev.workId ?? null,
          createdAt: ev.createdAt ?? null,
        });
      }

      for (const filePath of extractSafeFilePaths(allTextForFiles.join("\n"))) {
        if (seenPaths.has(filePath)) continue;
        seenPaths.add(filePath);
        filePaths.push(filePath);
        artifacts.push({
          id: `file-${filePaths.length}-${basename(filePath)}`,
          kind: /\.(png|jpe?g|webp|gif|svg)$/i.test(filePath) ? "image" : "file",
          label: basename(filePath),
          path: filePath,
          workId: rootWorkId,
        });
      }

      // Resolve live tail for the selected member flight (or primary flight).
      const tailFlightId =
        selectedFlightId
        ?? primarySummary?.id
        ?? members.find((m) => m.flightId && !m.terminal)?.flightId
        ?? members.find((m) => m.flightId)?.flightId
        ?? null;
      const tailFlightRecord =
        tailFlightId && matchedFlightsMap.has(tailFlightId)
          ? matchedFlightsMap.get(tailFlightId)!
          : tailFlightId
            ? await deps.getFlight(brokerUrl, tailFlightId).catch(() => null)
            : null;
      const tailFlightSummary = tailFlightRecord
        ? (tailFlightRecord.id === primarySummary?.id ? primarySummary : await toAppFlightSummary(brokerUrl, tailFlightRecord))
        : primarySummary;

      const nativeEvents = tailFlightId
        ? await deps.readTailEvents({
            baseUrl: brokerUrl,
            limit: limit ?? 24,
            sessionId: tailFlightSummary?.sessionId || undefined,
            query: tailFlightSummary?.sessionId ? undefined : tailFlightId,
            ...(tailFlightSummary?.hostIsLocal === false && tailFlightSummary.targetNodeId
              ? { nodeId: tailFlightSummary.targetNodeId }
              : {}),
            transcripts: true,
          }).then((res) => res.events.map((ev) => ({
            ts: typeof ev.ts === "number" ? ev.ts : undefined,
            kind: typeof ev.kind === "string" ? ev.kind : undefined,
            source: typeof ev.source === "string" ? ev.source : undefined,
            summary: typeof ev.summary === "string" ? ev.summary : undefined,
          }))).catch(() => [])
        : [];

      const activeLifecycle = deriveFlightLifecycle(tailFlightSummary, nativeEvents);
      const events = mergeFlightTailEvents(
        synthesizeFlightLifecycleEvents(tailFlightSummary, activeLifecycle),
        nativeEvents,
        limit ?? 24,
      );

      const followUrl =
        primarySummary?.followUrl
        ?? (rootWorkId ? buildScoutPath(resolveScoutWebOrigin(env), `/work/${encodeURIComponent(rootWorkId)}`) : null);

      const title =
        (typeof rootRecord?.title === "string" && rootRecord.title.trim())
        || matchedSweep?.params.brief?.trim()
        || primarySummary?.title
        || null;

      const workState =
        matchedSweep?.run.state
        ?? primarySummary?.state
        ?? (typeof rootRecord?.state === "string" ? rootRecord.state : "unknown");
      const workPhase = normalizeWorkTopologyPhase(workState);

      return {
        workId: rootWorkId,
        flightId: primarySummary?.id ?? tailFlightId,
        title,
        targetDisplayName: primarySummary?.targetDisplayName ?? null,
        harness: primarySummary?.harness ?? null,
        state: workState,
        phase: workPhase,
        terminal: workPhase === "completed" || workPhase === "failed" || workPhase === "cancelled",
        prompt: truncatePrompt(primarySummary?.prompt ?? matchedSweep?.params.brief ?? null),
        summary: primarySummary?.summary ?? tailFlightSummary?.summary ?? null,
        output: primarySummary?.output ?? tailFlightSummary?.output ?? null,
        error: primarySummary?.error ?? tailFlightSummary?.error ?? null,
        waitingOn: primarySummary?.waitingOnLabel ?? tailFlightSummary?.waitingOnLabel ?? null,
        followUrl,
        topology,
        artifacts,
        files: filePaths,
        beforeAfterPairs: detectBeforeAfterPairs(filePaths),
        events,
        selectedFlightId: tailFlightId,
        updatedAt: Date.now(),
      } satisfies ScoutMcpAppWorkSnapshot;
    },
    listRecentFlights: async (limit) => {
      const brokerUrl = deps.resolveBrokerUrl();
      const broker = await loadScoutBrokerContext(brokerUrl).catch(() => null);
      const flightsMap = broker?.snapshot?.flights ?? {};
      const agentsMap = (broker?.snapshot?.agents ?? {}) as unknown as Record<string, Record<string, unknown>>;
      const endpointsList = Object.values((broker?.snapshot?.endpoints ?? {}) as unknown as Record<string, Record<string, unknown>>);
      const snapAny = (broker?.snapshot ?? {}) as Record<string, unknown>;
      const invocationsMap = (snapAny.invocations ?? {}) as Record<string, Record<string, unknown>>;
      const workItemsMap = (snapAny.workItems ?? snapAny.work ?? {}) as Record<string, Record<string, unknown>>;

      const sorted = Object.values(flightsMap)
        .sort((a, b) => (b.completedAt ?? b.startedAt ?? 0) - (a.completedAt ?? a.startedAt ?? 0))
        .slice(0, limit);

      return Promise.all(
        sorted.map(async (flight) => {
          const meta = (flight.metadata ?? {}) as Record<string, unknown>;
          const runtimeMeta = extractFlightRuntimeMetadata(flight);
          const workId = runtimeMeta.workId;
          const inv = flight.invocationId ? invocationsMap[flight.invocationId] : undefined;
          const workItem = workId ? workItemsMap[workId] : undefined;
          let prompt: string | null =
            typeof inv?.task === "string" && inv.task.trim()
              ? inv.task.trim()
              : (typeof meta.prompt === "string" && meta.prompt.trim() ? meta.prompt.trim() : null);
          if (!prompt && flight.invocationId) {
            const ctx = await readAppInvocationContext(brokerUrl, flight.invocationId).catch(() => ({ prompt: null, targetNodeId: null }));
            prompt = ctx.prompt;
          }
          const agent = flight.targetAgentId ? agentsMap[flight.targetAgentId] : undefined;
          const endpoint = endpointsList.find((e) => e.agentId === flight.targetAgentId);
          const harness =
            runtimeMeta.harness ||
            (typeof endpoint?.harness === "string" && endpoint.harness) ||
            (typeof agent?.harness === "string" && agent.harness) ||
            (typeof (inv?.metadata as Record<string, unknown> | undefined)?.harness === "string"
              ? String((inv?.metadata as Record<string, unknown>).harness)
              : null);
          const project =
            (typeof meta.project === "string" && meta.project) ||
            (typeof agent?.project === "string" && agent.project) ||
            (typeof endpoint?.cwd === "string" && endpoint.cwd ? basename(endpoint.cwd) : null);
          const workTitle =
            (typeof workItem?.title === "string" && workItem.title.trim()) ||
            (typeof meta.title === "string" && meta.title.trim()) ||
            (prompt ? prompt.split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 120) ?? null : null);
          const follow = buildScoutFollowArtifacts({
            flight,
            flightId: flight.id,
            invocationId: flight.invocationId,
            targetAgentId: flight.targetAgentId,
            conversationId: runtimeMeta.conversationId,
            workItem: workId ? { id: workId } as any : null,
          }, env);
          return {
            id: flight.id,
            invocationId: flight.invocationId,
            workId,
            targetAgentId: flight.targetAgentId,
            sessionId: runtimeMeta.sessionId,
            harness,
            project,
            title: workTitle,
            prompt,
            state: flight.state,
            summary: flight.summary ?? null,
            output: flight.output ?? null,
            error: flight.error ?? null,
            startedAt: flight.startedAt ?? null,
            completedAt: flight.completedAt ?? null,
            lastActivityAt: runtimeMeta.lastActivityAt,
            acknowledgedAt: runtimeMeta.acknowledgedAt,
            waitingOnLabel: runtimeMeta.waitingOnLabel,
            dispatchReason: runtimeMeta.dispatchReason,
            followUrl: follow.followUrl ?? follow.links.follow ?? null,
            workUrl: follow.links.work ?? null,
          };
        }),
      );
    },
    listShows: async (limit) => {
      type ShowsPayload = { shows?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> };
      const payload: ShowsPayload = await aliasBrokerRequest<ShowsPayload>(
        `/v1/shows?limit=${encodeURIComponent(String(limit))}`,
      ).catch((): ShowsPayload => ({ shows: [] }));
      const list: Array<Record<string, unknown>> = Array.isArray(payload.shows)
        ? payload.shows
        : (Array.isArray(payload.items) ? payload.items : []);
      return list.slice(0, limit).map((item: Record<string, unknown>) => {
        const rawPaths = Array.isArray(item.paths)
          ? item.paths.filter((p: unknown): p is string => typeof p === "string")
          : (typeof item.path === "string" ? [item.path] : []);
        return {
          id: String(item.id ?? item.showId ?? "show"),
          title: typeof item.title === "string" ? item.title : undefined,
          caption: typeof item.caption === "string" ? item.caption : undefined,
          url: typeof item.url === "string" ? item.url : undefined,
          paths: rawPaths,
          questions: Array.isArray(item.questions)
            ? item.questions.filter((q: unknown): q is string => typeof q === "string")
            : undefined,
          audience: typeof item.audience === "string" ? item.audience : undefined,
          createdAt: typeof item.createdAt === "number" ? item.createdAt : undefined,
          author: typeof item.author === "string" ? item.author : undefined,
        };
      });
    },
    readRadar: async ({ mode, on, limit }) => {
      const cap = limit ?? 20;
      if (mode === "hosts") {
        const load = deps.loadMeshOverview ?? ((machine?: string) => loadScoutMeshOverview(machine ? { machine } : {}));
        const overview = await load(on?.trim() || undefined).catch(() => null);
        return { mode: "hosts", ...(overview ? (overview as unknown as Record<string, unknown>) : { machines: [] }) };
      }
      if (mode === "fleet") {
        const fleet = await (deps.readSessionFleetRadar ?? ((input) => readObservedSessionFleetRadar({ env }, input)))({
          limit: cap,
        });
        const hosts = await (deps.loadMeshOverview ?? (() => loadScoutMeshOverview({})))().catch(() => null);
        return {
          mode: "fleet",
          ...(fleet ? (fleet as unknown as Record<string, unknown>) : {}),
          ...(hosts ? { machines: (hosts as any).machines ?? [] } : {}),
        };
      }
      const radar = await (deps.readSessionRadar ?? ((input) => readObservedSessionRadar({ env }, input)))({
        ...(on ? { on } : {}),
        limit: cap,
      });
      const hosts = await (deps.loadMeshOverview ?? (() => loadScoutMeshOverview({})))().catch(() => null);
      return {
        mode: "local",
        ...(radar ? (radar as unknown as Record<string, unknown>) : { sessions: [] }),
        ...(hosts ? { machines: (hosts as any).machines ?? [] } : {}),
      };
    },
    peekSession: async ({ ref, on }) => {
      const brief = await (deps.readSessionBrief ?? ((input) => readObservedSessionBrief({ env }, input)))({
        ref,
        ...(on ? { on } : {}),
      });
      return brief as unknown as Record<string, unknown>;
    },
    readRooms: async ({ view, channel, roomId, limit, since }) => {
      const brokerUrl = deps.resolveBrokerUrl();
      const cap = limit ?? 30;
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(undefined, options.defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(deps, undefined, resolvedCurrentDirectory, env)
        .catch(() => mcpSessionAgentId(resolvedCurrentDirectory, env));
      if (view === "room" && roomId) {
        const roomData = await aliasBrokerRequest<Record<string, unknown>>(
          `/v1/rooms/${encodeURIComponent(roomId)}/messages?limit=${encodeURIComponent(String(cap))}`,
        ).catch(() => ({ messages: [] }));
        return { view: "room", roomId, senderId: resolvedSenderId, ...roomData };
      }
      if (view === "channel") {
        const target = describeScoutChannelRead(channel);
        const base = { view: "channel", ...target, senderId: resolvedSenderId };
        try {
          const messages = await deps.loadMessages({
            channel: target.channel,
            since,
            limit: cap,
            baseUrl: brokerUrl,
          });
          return { ...base, ok: true, messages };
        } catch {
          return { ...base, ok: false, messages: [], detail: channelReadFailure };
        }
      }
      if (view === "feed") {
        const feed = await deps.readBrokerFeed({
          agentId: resolvedSenderId,
          since: null,
          limit: cap,
          includeAcknowledged: false,
          baseUrl: brokerUrl,
        }).catch(() => null);
        return { view: "feed", ...(feed ?? { agentId: resolvedSenderId, items: [], counts: { items: 0 } }) };
      }
      if (view === "chat") {
        const status = await chatListeningRequest({ env }, "status", { agentId: resolvedSenderId }).catch(() => ({ subscriptions: [] }));
        return { view: "chat_status", agentId: resolvedSenderId, ...(status && typeof status === "object" ? (status as Record<string, unknown>) : {}) };
      }
      const [inbox, shared, chatStatus] = await Promise.all([
        deps.loadMessages({ participantId: resolvedSenderId, inboxOnly: true, limit: cap, baseUrl: brokerUrl }).catch(() => []),
        deps.loadMessages({ channel: channel?.trim() || "shared", limit: Math.min(cap, 20), baseUrl: brokerUrl }).catch(() => []),
        chatListeningRequest({ env }, "status", { agentId: resolvedSenderId }).catch(() => null),
      ]);
      return {
        view: "inbox",
        senderId: resolvedSenderId,
        channel: channel?.trim() || "shared",
        messages: inbox,
        sharedMessages: shared,
        chatStatus,
      };
    },
    replyRoom: async ({ channel, roomId, body, replyTo }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(undefined, options.defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(deps, undefined, resolvedCurrentDirectory, env)
        .catch(() => mcpSessionAgentId(resolvedCurrentDirectory, env));
      if (roomId) {
        try {
          // The rooms.say operation route; it attributes the session's agent id.
          const res = await aliasBrokerRequest<Record<string, unknown>>("/v1/rooms/messages", {
            method: "POST",
            body: JSON.stringify({ room: roomId, body, actorId: resolvedSenderId, ...(replyTo ? { replyToMessageId: replyTo } : {}) }),
          });
          return { ok: true, roomId, ...res };
        } catch (error) {
          return { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
      }
      try {
        const res = await aliasBrokerRequest<Record<string, unknown>>("/v1/messages", {
          method: "POST",
          body: JSON.stringify({
            senderId: resolvedSenderId,
            channel: channel?.trim() || "shared",
            body,
            ...(replyTo ? { replyToMessageId: replyTo } : {}),
          }),
        });
        return { ok: true, channel: channel?.trim() || "shared", ...res };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    },
    readViewport: async ({ includeWindows }) => {
      const [status, driveStatus, desktop] = await Promise.all([
        computerClient.status().catch(() => ({ available: false })),
        computerClient.driveStatus().catch(() => ({ connected: false, leases: [] })),
        includeWindows !== false
          ? windowManager.desktop().catch(() => ({ windows: [], displays: [] }))
          : Promise.resolve({ windows: [], displays: [] }),
      ]);
      return {
        ok: true,
        kind: "viewport_snapshot",
        status,
        driveStatus,
        windows: (desktop as any).windows ?? [],
        displays: (desktop as any).displays ?? [],
      };
    },
    controlViewport: async ({ action, leaseId, screenId, summary }) => {
      if (action === "undo_wm") {
        try {
          const res = await windowManager.undo();
          return { ok: true, action, detail: "Restored previous window arrangement.", result: res };
        } catch (error) {
          return { ok: false, action, detail: error instanceof Error ? error.message : String(error) };
        }
      }
      if (action === "pip") {
        const receipt = await computerClient.layerPip({ leaseId, screenId });
        return { ok: receipt.ok, action, detail: receipt.ok ? "Agent Layer viewer shown." : (receipt.error ?? "Could not show PiP."), receipt };
      }
      if (action === "release") {
        let targetLeaseId = leaseId;
        if (!targetLeaseId) {
          const ds = await computerClient.driveStatus().catch(() => null) as any;
          targetLeaseId = ds?.active?.leaseId ?? ds?.activeLease?.id ?? ds?.leases?.find((l: any) => l.active || l.state === "active")?.leaseId;
        }
        if (!targetLeaseId) {
          return { ok: false, action, detail: "No active drive lease to release." };
        }
        const receipt = await computerClient.driveRelease({ leaseId: targetLeaseId, outcome: "cancelled", summary: summary ?? "Released from Scout MCP panel" });
        return { ok: receipt.ok, action, detail: receipt.ok ? `Released drive lease ${targetLeaseId}.` : (receipt.error ?? "Release failed."), receipt };
      }
      return { ok: false, action, detail: "Unsupported viewport action." };
    },
    readDecisions: async ({ all }) => {
      const read = deps.readDecisions ?? readBrokerDecisions;
      const result = await read({ ...(all ? { all } : {}) }).catch(() => ({ decisions: [] }));
      return result as unknown as Record<string, unknown>;
    },
    readAttention: async () => {
      const [radar, decisions] = await Promise.all([
        (deps.readSessionRadar ?? ((input) => readObservedSessionRadar({ env }, input)))({ activeOnly: true, limit: 100 }).catch(() => null),
        (deps.readDecisions ?? readBrokerDecisions)({}).catch(() => null),
      ]);
      const states = radar?.sessions.map((row) => row.activity.state) ?? null;
      const open = decisions && "decisions" in decisions ? decisions.decisions.length : null;
      return {
        needsYou: states ? states.filter((state) => state === "waiting_for_approval").length : null,
        working: states ? states.filter((state) => state === "working").length : null,
        decisions: open,
      };
    },
    readBoard: input => readBoardForTool(boardReadDeps, input),
    readCheckpointReview: async ({ showId }) => {
      const baseUrl = deps.resolveBrokerUrl();
      const socketPath = resolveBrokerSocketPathForBaseUrl(baseUrl);
      const detail = await requestScoutBrokerJson<{
        show?: { id?: string; kind?: string; mediaType?: string; title?: string; caption?: string };
      }>(
        baseUrl,
        `/v1/shows/${encodeURIComponent(showId)}`,
        { socketPath, signal: AbortSignal.timeout(5_000) },
      ).catch(() => null);
      const show = detail?.show;
      if (!show || show.mediaType !== CHECKPOINT_SHOW_MEDIA_TYPE) return null;
      const bytesUrl = new URL(`/v1/shows/${encodeURIComponent(showId)}/bytes`, baseUrl);
      const response = await fetch(bytesUrl, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        ...(socketPath ? { unix: socketPath } : {}),
      } as RequestInit).catch(() => null);
      if (!response || !response.ok) return null;
      const text = await response.text().catch(() => "");
      if (!text || Buffer.byteLength(text, "utf8") > 64 * 1024) return null;
      let checkpoint: unknown;
      try {
        checkpoint = JSON.parse(text);
      } catch {
        return null;
      }
      return {
        checkpoint,
        review: {
          id: show.id || showId,
          outcome: "completed",
        },
      };
    },
  });
  registerSessionRenameTools(server, aliasBrokerRequest, env);

  registerChatListeningTools(server, (operation, body) => chatListeningRequest(
    { env },
    operation, body,
  ));
  registerOperationTools(server, DEFINED_OPERATIONS, aliasBrokerRequest, {
    // Room writes send this session's agent id, as every other MCP write does;
    // a named sender is kept, and an operator claim becomes the session's id.
    enrichInput: async (op, input) => {
      const field = op.mcpName === "room_say" ? "actorId" : op.mcpName === "room_convene" ? "createdByActorId" : undefined;
      if (!field) return input;
      const currentDirectory = resolveToolCurrentDirectory(undefined, options.defaultCurrentDirectory);
      const claimed = typeof input[field] === "string" ? input[field] as string : undefined;
      return { ...input, [field]: await resolveMcpSenderId(deps, claimed, currentDirectory, env) };
    },
    toolMetaFor: (op) =>
      op.mcpName === "room_read" || op.mcpName === "room_convene"
        ? SCOUT_ROOMS_TOOL_META
        : undefined,
  });

  const aliasToolCaller = async (senderId: string | undefined, currentDirectory: string) => {
    const callerSessionId = env.OPENSCOUT_SESSION_ID?.trim()
      || env.CODEX_THREAD_ID?.trim()
      || env.CLAUDE_CODE_SESSION_ID?.trim()
      || env.ANTIGRAVITY_CONVERSATION_ID?.trim();
    return {
      actorId: await resolveMcpSenderId(deps, senderId, currentDirectory, env),
      currentDirectory,
      metadata: {
        ...(callerSessionId ? { sessionId: callerSessionId } : {}),
      },
    };
  };

  server.registerTool("announce", {
    title: "Voice Announcement",
    description: "Speak a short milestone to the local operator. Use sparingly when they are away from the keyboard: a release shipped, a long build finished, or approval is needed. Never speak secrets.",
    inputSchema: announcementInput,
    outputSchema: announcementResult,
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
  }, async input => {
    const result = await sendAnnouncement(deps.resolveBrokerUrl(), input);
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  });

  server.registerTool("notify", {
    title: "Notify Operator",
    description: "Send a durable notification directly to the operator (including iPhone push via openscout.app) without creating a chat room. Can point to any destination in Scout (inbox, swarm, session, chat, work, show, agent, project, terminal, ops, settings, or explicit in-app route) and carries a dedicated durable JSON payload. Returns the saved notification record and honest push delivery receipt.",
    inputSchema: z.strictObject({
      title: z.string().min(1).max(180).describe("Short lock-screen and inbox headline."),
      body: z.string().max(4000).optional().describe("Detail text shown in the notification and inbox."),
      subtitle: z.string().max(160).optional().describe("Optional compact subtitle."),
      urgency: z.enum(["interrupt", "badge", "silent"]).optional().describe("Push delivery urgency. Defaults to interrupt (sound + lock screen)."),
      level: z.enum(["time-sensitive", "active", "passive"]).optional().describe("iOS interruption level. Defaults to active for interrupt pushes."),
      collapseId: z.string().max(64).optional().describe("Optional dedupe/collapse key to replace an earlier notification."),
      project: z.string().max(120).optional().describe("Project name context."),
      senderName: z.string().max(80).optional().describe("Display name for the sending agent."),
      target: z.strictObject({
        destination: z.enum(["inbox", "home", "chat", "session", "swarm", "work", "show", "agent", "project", "terminal", "ops", "settings", "route"]).optional().describe("Where tapping the notification lands in Scout. Defaults to inbox."),
        path: z.string().max(240).optional().describe("Explicit in-app path starting with '/', e.g. '/swarms/foo?view=mission&take=burst'."),
        conversationId: z.string().max(200).optional(),
        messageId: z.string().max(200).optional(),
        sessionId: z.string().max(200).optional(),
        turnId: z.string().max(200).optional(),
        blockId: z.string().max(200).optional(),
        swarmId: z.string().max(200).optional(),
        workId: z.string().max(200).optional(),
        showId: z.string().max(200).optional(),
        flightId: z.string().max(200).optional(),
        requestId: z.string().max(200).optional(),
        agentId: z.string().max(200).optional(),
        project: z.string().max(120).optional(),
        host: z.string().max(120).optional(),
        params: z.record(z.string(), z.string()).optional(),
      }).optional().describe("Where in Scout tapping this notification opens (defaults to inbox)."),
      payload: z.record(z.string(), z.unknown()).optional().describe("Dedicated durable JSON payload stored with the notification for any client to inspect later."),
      actions: z.array(z.union([
        z.string().min(1).max(60),
        z.strictObject({
          id: z.string().min(1).max(60),
          label: z.string().min(1).max(60),
          style: z.enum(["default", "primary", "destructive"]).optional(),
        }),
      ])).max(6).optional().describe("Optional action choices attached to the notification."),
    }),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
  }, async input => {
    const currentDirectory = resolveToolCurrentDirectory(undefined, options.defaultCurrentDirectory);
    const caller = await aliasToolCaller(undefined, currentDirectory).catch(() => null);
    const result = await sendOperatorNotification(deps.resolveBrokerUrl(), {
      title: input.title,
      ...(input.body ? { body: input.body } : {}),
      ...(input.subtitle ? { subtitle: input.subtitle } : {}),
      ...(input.urgency ? { urgency: input.urgency } : {}),
      ...(input.level ? { level: input.level } : {}),
      ...(input.collapseId ? { collapseId: input.collapseId } : {}),
      ...(input.project ? { project: input.project } : {}),
      sender: {
        name: input.senderName?.trim() || caller?.actorId || env.OPENSCOUT_AGENT?.trim() || "Scout",
        ...(caller?.actorId ? { agentId: caller.actorId } : env.OPENSCOUT_AGENT?.trim() ? { agentId: env.OPENSCOUT_AGENT.trim() } : {}),
      },
      ...(input.target ? { target: input.target } : {}),
      ...(input.payload ? { payload: input.payload } : {}),
      ...(input.actions ? { actions: input.actions } : {}),
    });
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: { ...result },
    };
  });

  if (codex) registerCodexCanvas(server, options.defaultCurrentDirectory, env.HOME);
  else server.registerTool("show", {
    title: "Show Your Work",
    description: "Publish a local screenshot, document, `*.arc.json`, `*.openapi.yaml` contract, paired `*-before.png`/`*-after.png`, HTML, or brief directory to a clickable Scout discussion URL. Re-showing creates a new version. Never show secrets or transcripts."
      + (options.remotePrincipal ? "" : " Use remove or restore with the returned id to change a card's visibility. Files and direct links stay intact."),
    inputSchema: z.strictObject({
      ...(options.remotePrincipal ? {} : {
        remove: showVisibilityId.optional().describe("Show ID to remove from the gallery, including its attachments."),
        restore: showVisibilityId.optional().describe("Show ID to return to the gallery."),
        dryRun: z.boolean().optional().describe("Preview a removal or restoration."),
      }),
      path: z.string().min(1).optional().describe("Single workspace file or brief directory path."),
      paths: z.array(z.string().min(1)).max(12).optional().describe("Multiple file paths bundled into one packet."),
      title: z.string().max(200).optional().describe("Headline for the discussion page."),
      caption: z.string().max(4000).optional().describe("Summary note shown with the material."),
      questions: z.array(z.string().min(1).max(400)).max(8).optional().describe("Questions or decisions for the operator."),
      audience: z.enum(["pair", "review", "social"]).optional().describe("Framing: pair (default), review, or social (strips internal metadata)."),
    }),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
    _meta: SCOUT_SHOW_PREVIEW_TOOL_META,
  }, async input => {
    const { remove, restore, dryRun = false, ...publication } = input;
    const id = remove ?? restore;
    if (id !== undefined) {
      if (options.remotePrincipal || typeof id !== "string" || typeof dryRun !== "boolean"
        || (remove && restore) || Object.keys(publication).length) {
        throw new Error("Use one of remove or restore with a show ID and optional dryRun.");
      }
      const result = await setShowVisibility(deps.resolveBrokerUrl(), id, remove !== undefined, dryRun);
      return { content: createTextContent(result), structuredContent: { ...result } };
    }
    if (input.dryRun !== undefined) throw new Error("dryRun requires remove or restore.");
    if (!input.path && (!input.paths || input.paths.length === 0)) {
      throw new Error("show requires either `path` or `paths`");
    }
    const currentDirectory = resolveToolCurrentDirectory(undefined, options.defaultCurrentDirectory);
    const { resolveShowInputs } = await import("../cli/commands/show-brief.ts");
    const rawPaths = input.paths && input.paths.length > 0 ? input.paths : [input.path!];
    const resolved = await resolveShowInputs({
      paths: rawPaths,
      cwd: currentDirectory,
      title: input.title,
      caption: input.caption,
      questions: input.questions,
      audience: input.audience,
    });
    const caller = await aliasToolCaller(undefined, currentDirectory);
    const payload = {
      ...(resolved.paths.length === 1 ? { path: resolved.paths[0] } : { paths: resolved.paths }),
      ...(resolved.title ? { title: resolved.title } : {}),
      ...(resolved.caption !== undefined ? { caption: resolved.caption } : {}),
      ...(resolved.questions.length > 0 ? { questions: resolved.questions } : {}),
      ...(resolved.audience ? { audience: resolved.audience } : {}),
      caller: {
        ...caller,
        metadata: {
          ...caller.metadata,
          harness: env.CODEX_THREAD_ID ? "codex" : env.CLAUDE_CODE_SESSION_ID ? "claude" : env.ANTIGRAVITY_CONVERSATION_ID ? "antigravity" : undefined,
        },
      },
    };
    const result = await aliasBrokerRequest<Record<string, unknown>>("/v1/shows", { method: "POST", body: JSON.stringify(payload) });
    const firstPath = resolved.paths[0];
    const initialCap = firstPath && firstPath.toLowerCase().endsWith(".arc.json") ? 160_000 : 12_000;
    const initialPreview = firstPath ? readSafeArtifactPreview(firstPath, initialCap) : null;
    const beforeAfterPairs = detectBeforeAfterPairs(resolved.paths);
    const publishedId = (result?.show as { id?: string } | undefined)?.id ?? result?.id ?? result?.showId;
    const structuredContent = {
      id: typeof publishedId === "string" ? publishedId : "show",
      url: typeof result?.url === "string" ? result.url : undefined,
      title: resolved.title ?? (typeof result?.title === "string" ? result.title : undefined),
      caption: resolved.caption ?? (typeof result?.caption === "string" ? result.caption : undefined),
      paths: resolved.paths,
      questions: resolved.questions,
      audience: resolved.audience ?? "pair",
      createdAt: Date.now(),
      initialPreview: initialPreview?.ok ? initialPreview : undefined,
      ...(beforeAfterPairs.length > 0 ? { beforeAfterPairs } : {}),
    };
    return { content: createTextContent(result), structuredContent };
  });

  server.registerTool("post", {
    title: "Post to the Feed",
    description: [
      "Post a short update to the operator's Feed, as yourself: your session is the author, the Feed shows your harness and name. Social style, next to Scout's automated posts. Attach the thing itself with file (a screenshot, clip or doc from your workspace; it also lands on the project Canvas) and let the text be its caption. Add links for a PR or a page.",
      "Post when: you shipped something people can see; you found something surprising; you made a call the operator would want to know about; you're blocked; or you hit a real milestone (set milestone=true). One or two posts a day is plenty.",
      "Don't post: acknowledgements, step-by-step narration, or a status that hasn't changed. The same message posted more than 3 times in an hour is refused as post_repeated. Keep it short, plain and confident. Never attach credentials, secrets, or harness transcripts.",
      "Replies to a post come back to this session as its next turn. No setup needed.",
    ].join(" "),
    inputSchema: z.object({
      text: z.string().min(1).max(2000).describe("The post, or the caption for file. A sentence or two."),
      file: z.string().min(1).optional().describe("Workspace path of a screenshot, short clip, or finished doc to attach."),
      links: z.array(z.object({ url: z.string().url(), title: z.string().max(200).optional() })).max(8).optional(),
      milestone: z.boolean().optional().describe("True only for a real milestone."),
    }),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
  }, async input => {
    const currentDirectory = resolveToolCurrentDirectory(undefined, options.defaultCurrentDirectory);
    const caller = await aliasToolCaller(undefined, currentDirectory);
    const result = await aliasBrokerRequest("/v1/posts", { method: "POST", body: JSON.stringify({
      ...input, caller: { ...caller, metadata: { ...caller.metadata,
        harness: reporterHarness(env),
      } },
    }) });
    return { content: createTextContent(result) };
  });

  const EXTERNAL_SESSION_TOOL_TITLES = {
    attach: "Attach External Session",
    get: "Get External Session",
    poll: "Poll External Session",
    ack: "Acknowledge External Session Item",
  } as const;

  // The hosted bridge pins resolveSenderId to the authenticated OAuth identity.
  // Never accept ownerId, API credentials, provider URLs or agentId from this tool.
  for (const operation of ["attach", "get", "poll", "ack"] as const) {
    server.registerTool(`session_${operation}`, {
      title: EXTERNAL_SESSION_TOOL_TITLES[operation],
      description: operation === "attach"
        ? "Attach your existing conversation to an isolated MCP mailbox (default, no extra credentials). Returns sessionId for exact asks and replyToSessionId. Optional connectionId selects an operator-configured provider API instead. Native identity is caller-asserted for polling; this never starts or wakes a host."
        : operation === "poll" ? "Read this session mailbox with bounded pagination. Polling does not execute work or wake a host. Work remains listed until replied; never re-execute acknowledged work. Restart pagination without a cursor on each polling cycle."
        : operation === "ack" ? "Acknowledge receipt of a mailbox item. This does not complete work; use reply with the task ref for the final answer. Acknowledged result notifications leave the mailbox."
        : "Inspect your attached external session and return transport.",
      inputSchema: z.object(operation === "attach"
        ? { connectionId: z.string().min(1).optional(), nativeSessionId: z.string().min(1).max(512) }
        : operation === "get" ? { sessionId: z.string().min(1) }
        : operation === "poll" ? { sessionId: z.string().min(1), cursor: z.string().max(256).optional(), limit: z.number().int().min(1).max(50).optional() }
        : operation === "ack" ? { sessionId: z.string().min(1), deliveryId: z.string().min(1) }
        : { sessionId: z.string().min(1), deliveryId: z.string().min(1), replyToken: z.string().min(1).max(256).optional(), body: z.string().min(1).max(100_000) }),
      annotations: { readOnlyHint: operation === "get" || operation === "poll", idempotentHint: true, destructiveHint: false, openWorldHint: operation === "attach" },
    }, async (input) => {
      const ownerId = await resolveMcpSenderId(deps, undefined, options.defaultCurrentDirectory, env);
      const result = await aliasBrokerRequest(`/v1/external-sessions/${operation}`, { method: "POST", body: JSON.stringify({ ...input, ownerId }) });
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    });
  }

  const aliasScopeSchema = {
    projectRoot: z.string().optional(),
    nodeId: z.string().optional(),
    currentDirectory: z.string().optional(),
    senderId: z.string().optional(),
  };

  server.registerTool(
    "alias_set",
    {
      title: "Set Scout Route Alias",
      description: "Create a scoped broker-owned pointer to one existing durable agent or exact session. This never creates or mutates an agent card.",
      inputSchema: z.object({
        alias: scoutAgentNameInputSchema,
        to: z.string().optional(),
        self: z.enum(["session", "agent"]).optional(),
        replace: z.boolean().optional(),
        expectedRevision: z.number().int().positive().optional(),
        expiresAt: z.number().int().positive().optional(),
        ...aliasScopeSchema,
      }),
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      const currentDirectory = resolveToolCurrentDirectory(input.currentDirectory, options.defaultCurrentDirectory);
      const target = input.to ? parseScoutComposerRouteTarget(input.to) : undefined;
      if (input.to && !target) throw new Error(`invalid route target: ${input.to}`);
      const result = await aliasBrokerRequest<{ binding: RouteAliasBinding }>("/v1/aliases", {
        method: "POST",
        body: JSON.stringify({
          alias: input.alias,
          target,
          self: input.self,
          replace: input.replace,
          expectedRevision: input.expectedRevision,
          expiresAt: input.expiresAt,
          scope: { projectRoot: input.projectRoot, nodeId: input.nodeId },
          caller: await aliasToolCaller(input.senderId, currentDirectory),
        }),
      });
      return { content: createTextContent(result), structuredContent: { ...result } };
    },
  );

  server.registerTool(
    "alias_list",
    {
      title: "List Scout Route Aliases",
      description: "List scoped route pointers without adding them to the configured-agent roster.",
      inputSchema: z.object({
        includeInactive: z.boolean().optional(),
        targetAgentId: z.string().optional(),
        targetSessionId: z.string().optional(),
        ...aliasScopeSchema,
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      const currentDirectory = resolveToolCurrentDirectory(input.currentDirectory, options.defaultCurrentDirectory);
      const params = new URLSearchParams({ currentDirectory });
      if (input.projectRoot) params.set("projectRoot", input.projectRoot);
      if (input.nodeId) params.set("nodeId", input.nodeId);
      if (input.includeInactive) params.set("includeInactive", "true");
      if (input.targetAgentId) params.set("targetAgentId", input.targetAgentId);
      if (input.targetSessionId) params.set("targetSessionId", input.targetSessionId);
      const result = await aliasBrokerRequest<{ bindings: RouteAliasBinding[] }>(`/v1/aliases?${params}`);
      return { content: createTextContent(result), structuredContent: result };
    },
  );

  server.registerTool(
    "alias_resolve",
    {
      title: "Resolve Scout Route Alias",
      description: "Resolve one alias without waking or delivering, returning the pinned target/revision proof and separate availability state.",
      inputSchema: z.object({ alias: z.string().min(1), bindingId: z.string().optional(), ...aliasScopeSchema }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      const currentDirectory = resolveToolCurrentDirectory(input.currentDirectory, options.defaultCurrentDirectory);
      const result = await aliasBrokerRequest<RouteAliasResolveResult>("/v1/aliases/resolve", {
        method: "POST",
        body: JSON.stringify({
          alias: input.alias,
          bindingId: input.bindingId,
          scope: { projectRoot: input.projectRoot, nodeId: input.nodeId },
          caller: await aliasToolCaller(input.senderId, currentDirectory),
        }),
      });
      return { content: createTextContent(result), structuredContent: { ...result } };
    },
  );

  const registerAliasMutationTool = (
    name: "alias_repoint" | "alias_unset",
    description: string,
  ): void => {
    server.registerTool(
      name,
      {
        title: name === "alias_repoint" ? "Repoint Scout Route Alias" : "Unset Scout Route Alias",
        description,
        inputSchema: z.object({
          alias: z.string().min(1),
          bindingId: z.string().optional(),
          to: z.string().optional(),
          expectedRevision: z.number().int().positive().optional(),
          ...aliasScopeSchema,
        }),
        annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: name === "alias_unset", openWorldHint: false },
      },
      async (input) => {
        const currentDirectory = resolveToolCurrentDirectory(input.currentDirectory, options.defaultCurrentDirectory);
        let bindingId = input.bindingId;
        if (!bindingId) {
          const resolved = await aliasBrokerRequest<RouteAliasResolveResult>("/v1/aliases/resolve", {
            method: "POST",
            body: JSON.stringify({
              alias: input.alias,
              scope: { projectRoot: input.projectRoot, nodeId: input.nodeId },
              caller: await aliasToolCaller(input.senderId, currentDirectory),
            }),
          });
          bindingId = resolved.binding?.id;
        }
        if (!bindingId) throw new Error(`unknown alias ${input.alias}`);
        const target = input.to ? parseScoutComposerRouteTarget(input.to) : undefined;
        if (name === "alias_repoint" && !target) throw new Error("alias_repoint requires to");
        const result = await aliasBrokerRequest<{ binding: RouteAliasBinding }>(`/v1/aliases/${encodeURIComponent(bindingId)}`, {
          method: name === "alias_repoint" ? "PATCH" : "DELETE",
          body: JSON.stringify({
            target,
            expectedRevision: input.expectedRevision,
            scope: { projectRoot: input.projectRoot, nodeId: input.nodeId },
            caller: await aliasToolCaller(input.senderId, currentDirectory),
          }),
        });
        return { content: createTextContent(result), structuredContent: result };
      },
    );
  };

  registerAliasMutationTool("alias_repoint", "Atomically move an existing alias binding to another canonical agent/session target and increment its revision.");
  registerAliasMutationTool("alias_unset", "Soft-revoke an alias for future dispatch while retaining authorized revision history.");

  const whoamiInputSchema = z.object({
    currentDirectory: z.string().optional(),
    senderId: z.string().optional(),
  });
  async function handleWhoami({ currentDirectory, senderId }: z.infer<typeof whoamiInputSchema>) {
    const resolvedCurrentDirectory = resolveToolCurrentDirectory(
      currentDirectory,
      options.defaultCurrentDirectory,
    );
    const defaultSenderId = await resolveMcpSenderId(
      deps,
      senderId,
      resolvedCurrentDirectory,
      env,
    );
    if (options.remotePrincipal) {
      const structuredContent = { defaultSenderId };
      return { content: createTextContent(structuredContent), structuredContent };
    }
    const crewSummary = await (deps.loadCrewSummary ?? ((input) => loadCliCrewWhoAmISummary({
      currentDirectory: input.currentDirectory,
      env: input.env,
      loadMeshOverview: deps.loadMeshOverview,
    })))({
      currentDirectory: resolvedCurrentDirectory,
      env,
    });
    const { OPENSCOUT_AGENT: _agent, OPENSCOUT_MANAGED_AGENT: _managed, ...harnessEnv } = env;
    let detectedHost = detectCodingAgentHost(harnessEnv) ?? detectCodingAgentHost(env);
    if ((!detectedHost || detectedHost.harness === "scout") && env.REX_BLOCK?.trim()) {
      const rexHost = await detectRexBlockHarness(env);
      if (rexHost) detectedHost = rexHost;
    }
    const structuredContent = {
      currentDirectory: resolvedCurrentDirectory,
      brokerUrl: deps.resolveBrokerUrl(),
      defaultSenderId,
      ...(detectedHost ? { harness: detectedHost.harness, harnessSignal: detectedHost.signal } : {}),
      ...(!detectedHost || detectedHost.harness === "scout" ? { harnessHints: [...CODING_AGENT_DETECTION_HINTS] } : {}),
      ...(crewSummary ? { crew: crewSummary } : {}),
    };
    return {
      content: createTextContent(structuredContent),
      structuredContent,
    };
  }

  server.registerTool(
    "whoami",
    {
      title: "Scout Whoami",
      description:
        "Inspect the default Scout sender identity and broker URL for a working directory. Use this when host or workspace context is unclear; direct ask calls can route without a whoami preflight.",
      inputSchema: whoamiInputSchema,
      outputSchema: options.remotePrincipal ? whoAmISchema.pick({ defaultSenderId: true }) : whoAmISchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    handleWhoami,
  );

  server.registerTool(
    "host_list",
    {
      title: "Scout Mesh Hosts",
      description:
        "List the operator's machines, read live: whether each answers, what it is doing, the projects it holds (absolute paths to pass as projectPath), and the ask that starts work there. Use before `ask` with `on` when you need a machine name or a folder on it. A machine that does not answer comes back with the reason, not as idle.",
      inputSchema: z.object({
        host: z.string().optional().describe("One machine (name or node id); omit for all."),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_RADAR_TOOL_META,
    },
    async ({ host }) => {
      const load = deps.loadMeshOverview ?? ((machine?: string) => loadScoutMeshOverview(machine ? { machine } : {}));
      const overview = await load(host?.trim() || undefined);
      return {
        content: [{ type: "text" as const, text: renderScoutMeshOverviewLines(overview, { projectsPerMachine: host ? 64 : 8, roots: true }).join("\n") }],
        structuredContent: overview as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "decision_read",
    {
      title: "Operator Decision Cards",
      description:
        "Read operator asks as decision cards: the card (agent, synthesized or permission), the plain ask it came from, and its answer state (open, needs_material, answered, defaulted). Pass id for one ask (question record, message id or task id); omit it for the open asks. An ask with no card has none: show its plain question. Read-only; the operator answers through Scout's surfaces.",
      inputSchema: z.object({
        id: z.string().min(1).optional().describe("One ask; omit for the open asks."),
        all: z.boolean().optional().describe("Include settled asks when listing."),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
      _meta: SCOUT_DECISION_TOOL_META,
    },
    async ({ id, all }) => {
      const read = deps.readDecisions ?? readBrokerDecisions;
      const result = await read({ ...(id ? { id } : {}), ...(all ? { all } : {}) });
      const views = "decision" in result ? [result.decision] : result.decisions;
      return {
        content: [{ type: "text" as const, text: views.length ? views.map(renderDecisionView).join("\n\n") : "No open operator asks." }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "feedback_send",
    {
      title: "Send Scout Feedback",
      description:
        "Report a Scout issue privately to the OpenScout team. For permitted automatic feedback, set noteOnly=true and send one sanitized summary per issue. Local uploads are host-signed. Standard local reports name the agent, harness, project and host. Only with separate permission, attach diagnostics (redacted service logs) or up to 4 PNG, JPEG or WebP screenshots (1.5 MB each). Only status uploaded confirms delivery. A saved report is local.",
      inputSchema: z.object({
        note: z.string().trim().min(1).max(8000),
        noteOnly: z.boolean().optional().describe("Omit sender, system and collector details from the report. Cannot include diagnostics or screenshots."),
        image: z.string().trim().min(1).optional().describe("Local PNG, JPEG, or WebP screenshot path to attach."),
        images: z.array(z.string().trim().min(1)).max(4).optional().describe("Up to 4 local PNG, JPEG, or WebP screenshot paths to attach."),
        diagnostics: z.boolean().optional(),
        localOnly: z.boolean().optional(),
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
      }),
      outputSchema: z.object({
        id: z.string(),
        status: z.enum(["uploaded", "saved"]),
        localPath: z.string(),
        screenshotCount: z.number().int().min(0).optional(),
        error: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ note, noteOnly, image, images, diagnostics, localOnly, currentDirectory, senderId }) => {
      const feedback: DiagnosticOptions = {
        message: note,
        diagnostics: diagnostics ?? false,
        localOnly: localOnly ?? false,
        version: SCOUT_APP_VERSION,
        client: "mcp",
      };
      if (noteOnly) {
        if (diagnostics || image || images?.length) {
          throw new Error("noteOnly feedback cannot include diagnostics or screenshots.");
        }
        // Skip all sender, project and host lookups for a minimal note.
        const structuredContent = { ...await deps.submitFeedback({ ...feedback, noteOnly: true }) };
        return { content: createTextContent(structuredContent), structuredContent };
      }
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const imagePaths = [
        ...(image ? [image] : []),
        ...(images ?? []),
      ].map((entry) => resolve(resolvedCurrentDirectory, entry));
      // Naming the sender is best effort: feedback must still file when the
      // broker is down, which is often exactly what the note is about.
      const agentId = await resolveMcpSenderId(deps, senderId, resolvedCurrentDirectory, env)
        .catch(() => env.OPENSCOUT_AGENT?.trim() || undefined);
      const projectRoot = await findNearestProjectRoot(resolvedCurrentDirectory).catch(() => null);
      let harness = reporterHarness(env);
      if ((!harness || harness === "scout") && env.REX_BLOCK?.trim()) {
        harness = (await detectRexBlockHarness(env))?.harness ?? harness;
      }
      const receipt = await deps.submitFeedback({
        ...feedback,
        ...(imagePaths.length > 0 ? { images: imagePaths } : {}),
        reporter: {
          agentId,
          harness,
          project: basename(projectRoot ?? resolvedCurrentDirectory),
          host: hostname(),
        },
      });
      const structuredContent = { ...receipt };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  server.registerTool(
    "message_inbox",
    {
      title: "Read Scout Inbox",
      description:
        "Read recent direct or addressed Scout broker messages for the current sender identity. Use this instead of curling broker HTTP endpoints when an MCP host needs its latest messages.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        since: z.number().optional(),
      }),
      outputSchema: messagesInboxResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_ROOMS_TOOL_META,
    },
    async ({ currentDirectory, senderId, limit, since }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const resolvedSenderId = await resolveMcpSenderId(
        deps,
        senderId,
        resolvedCurrentDirectory,
        env,
      );
      const brokerUrl = deps.resolveBrokerUrl();
      const resolvedLimit = limit ?? 20;
      const messages = await deps.loadMessages({
        participantId: resolvedSenderId,
        inboxOnly: true,
        since,
        limit: resolvedLimit,
        baseUrl: brokerUrl,
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        brokerUrl,
        senderId: resolvedSenderId,
        limit: resolvedLimit,
        since: since ?? null,
        messages,
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  server.registerTool(
    "message_channel",
    {
      title: "Read Scout Channel",
      description:
        "Read recent Scout broker messages from a named channel. Use this instead of curling broker HTTP endpoints when an MCP host needs channel history.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        channel: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        since: z.number().optional(),
      }),
      outputSchema: messagesChannelResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_ROOMS_TOOL_META,
    },
    async ({ currentDirectory, channel, limit, since }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const brokerUrl = deps.resolveBrokerUrl();
      const target = describeScoutChannelRead(channel);
      const resolvedLimit = limit ?? 20;
      let messages: ScoutBrokerMessageRecord[];
      try {
        messages = await deps.loadMessages({
          channel: target.channel,
          since,
          limit: resolvedLimit,
          baseUrl: brokerUrl,
        });
      } catch {
        throw new Error(channelReadFailure);
      }
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        brokerUrl,
        ...target,
        limit: resolvedLimit,
        since: since ?? null,
        messages,
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  server.registerTool(
    "broker_feed",
    {
      title: "Read Agent Broker Feed",
      description:
        "Fetch a native broker view of messages, status, delivery, dispatch, unblock, and error records for one agent. Use this instead of stitching together messages, flights, deliveries, and broker errors by hand.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        agentId: z.string().optional(),
        since: z.number().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        includeAcknowledged: z.boolean().optional(),
      }),
      outputSchema: brokerFeedSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_ROOMS_TOOL_META,
    },
    async ({ currentDirectory, senderId, agentId, since, limit, includeAcknowledged }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const resolvedAgentId = agentId?.trim()
        || await resolveMcpSenderId(
          deps,
          senderId,
          resolvedCurrentDirectory,
          env,
        );
      const brokerUrl = deps.resolveBrokerUrl();
      const resolvedLimit = limit ?? 80;
      const feed = await deps.readBrokerFeed({
        agentId: resolvedAgentId,
        since: since ?? null,
        limit: resolvedLimit,
        includeAcknowledged: includeAcknowledged ?? false,
        baseUrl: brokerUrl,
      });
      if (!feed) {
        const empty = {
          currentDirectory: resolvedCurrentDirectory,
          brokerUrl,
          found: false,
          agentId: resolvedAgentId,
          generatedAt: Date.now(),
          since: since ?? null,
          limit: resolvedLimit,
          cursor: null,
          status: {
            agentId: resolvedAgentId,
            found: false,
            endpoints: [],
            activeFlightIds: [],
            pendingDeliveryIds: [],
            errorCount: 0,
            warningCount: 0,
          },
          counts: {
            items: 0,
            messages: 0,
            statuses: 0,
            invocations: 0,
            flights: 0,
            deliveries: 0,
            deliveryAttempts: 0,
            dispatches: 0,
            errors: 0,
            warnings: 0,
          },
          items: [],
        };
        return {
          content: createPlainTextContent(`Scout broker is not reachable; broker feed for ${resolvedAgentId} is unavailable.`),
          structuredContent: empty,
        };
      }
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        brokerUrl,
        found: feed.status.found,
        ...feed,
      };
      return {
        content: createPlainTextContent(renderMcpBrokerFeedSummary(structuredContent)),
        structuredContent,
      };
    },
  );

  server.registerTool(
    "tail_events",
    {
      title: "Read Tail Events",
      description:
        "Read recent observed harness events from the broker tail firehose. Use this for local situational awareness about Claude, Codex, and other native harness activity without importing harness transcripts as Scout messages.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        sources: z.array(z.string()).optional(),
        kinds: z.array(z.enum(TAIL_EVENT_KIND_VALUES)).optional(),
        sessionId: z.string().optional(),
        project: z.string().optional(),
        cwd: z.string().optional(),
        query: z.string().optional(),
        transcripts: z.boolean().optional(),
      }),
      outputSchema: tailEventsResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({
      currentDirectory,
      limit,
      sources,
      kinds,
      sessionId,
      project,
      cwd,
      query,
      transcripts,
    }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const brokerUrl = deps.resolveBrokerUrl();
      const resolvedLimit = limit ?? 80;
      const result = await deps.readTailEvents({
        limit: resolvedLimit,
        sources,
        kinds,
        sessionId: sessionId?.trim() || undefined,
        project: project?.trim() || undefined,
        cwd: cwd?.trim() || undefined,
        query: query?.trim() || undefined,
        transcripts: transcripts ?? false,
        baseUrl: brokerUrl,
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        brokerUrl,
        generatedAt: result.generatedAt,
        limit: result.limit,
        cursor: result.cursor,
        filters: {
          sources: sources ?? [],
          kinds: kinds ?? [],
          sessionId: sessionId?.trim() || null,
          project: project?.trim() || null,
          cwd: cwd?.trim() || null,
          query: query?.trim() || null,
          transcripts: transcripts ?? false,
        },
        counts: {
          events: result.events.length,
          sources: new Set(result.events.map((event) => event.source)).size,
          sessions: new Set(result.events.map((event) => event.sessionId)).size,
        },
        events: result.events,
      };
      return {
        content: createPlainTextContent(renderMcpTailEventsSummary(structuredContent)),
        structuredContent,
      };
    },
  );



  server.registerTool(
    "current_reply_context",
    {
      title: "Current Scout Reply Context",
      description:
        "Inspect whether this MCP host has an active Scout broker reply context. Use this to distinguish replying to an inbound Scout ask from sending a new message.",
      inputSchema: z.object({}),
      outputSchema: currentReplyContextResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      let context = parseScoutReplyContextFromEnv(env);
      if (context?.completion) {
        const identity = completionIdentitySchema.safeParse(context.completion);
        if (!identity.success) throw new Error("Current explicit completion context has invalid identity.");
        const flight = await deps.getFlight(deps.resolveBrokerUrl(), identity.data.flightId);
        const completion = flightCompletion(flight);
        if (!flight || !completion || flight.invocationId !== identity.data.invocationId
          || flight.targetAgentId !== context.toAgentId
          || ["completed", "failed", "cancelled"].includes(flight.state)) {
          throw new Error("Current explicit completion flight is unavailable or terminal; refresh the reply context before replying.");
        }
        context = { ...context, completion: { ...identity.data, revision: completion.revision } };
      }
      const structuredContent = {
        active: Boolean(context),
        context,
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  server.registerTool("reply", {
    title: "Reply",
    description: "Answer a task by ref (final completes it, first final wins; progress updates; failed closes failed; waitingOn keeps it open/blocked). Only the current recipient may answer; skip if the harness final turn already answers. Use `to` for plain conversation replies.",
    inputSchema: z.object({
      requestId: z.string().min(1).max(256).optional().describe("Idempotency key for retries."),
      ref: z.string().min(1).optional(), to: z.string().min(1).optional(),
      sessionId: z.string().min(1).optional().describe("External mailbox return address from the task."),
      deliveryId: z.string().min(1).optional(), replyToken: z.string().min(1).max(256).optional(),
      progress: z.boolean().optional(), failed: z.boolean().optional(),
      waitingOn: z.object({ kind: z.enum(["permission", "question", "review"]), summary: z.string().trim().min(1).max(500),
        requestRef: z.string().min(1).optional().describe("Unblocking permission, question, or task ref.") })
        .strict().optional().describe("Marks task blocked while keeping it open."),
      points: z.array(z.object({
        stance: z.enum(REPLY_POINT_STANCES).describe("claim | agree | concede | dispute | question."),
        text: z.string().trim().min(1).max(REPLY_POINT_LIMITS.text),
        re: z.string().min(1).max(REPLY_POINT_LIMITS.re).optional().describe("Point id this answers."),
        about: z.string().min(1).max(REPLY_POINT_LIMITS.about).optional().describe("Short lowercase topic key."),
      }).strict()).max(REPLY_POINT_LIMITS.count).optional().describe("Typed stance points; returns point ids."),
      body: z.string().trim().min(1).optional().describe("Inline reply text (omit when passing promptFile)."),
      promptFile: z.string().min(1).max(1024).optional().describe("Absolute path to a local UTF-8 reply file (<= 512 KiB, regular non-symlink file; local clients only)."),
      senderId: z.string().optional(), currentDirectory: z.string().optional(),
      image: z.string().optional().describe("Local image path."), attachments: attachmentsInputSchema,
    }).strict(),
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ requestId, ref, to, progress, failed, waitingOn, points, body: rawBody, promptFile, senderId, currentDirectory, image, attachments, sessionId, deliveryId, replyToken }) => {
    const body = (await resolveMcpPromptBody({ body: rawBody, promptFile }, "reply")).trim();
    validateTaskReply({ ref, to, progress, failed, waitingOn, points });
    if (sessionId || deliveryId || replyToken) {
      if (waitingOn) throw new Error("waitingOn is not available on external mailbox replies");
      if (!ref || !sessionId || !deliveryId)
        throw new Error("external reply requires the task ref and its exact sessionId/deliveryId return address");
      if (points?.length) {
        await assertBrokerNodeCapability({
          baseUrl: deps.resolveBrokerUrl(),
          readNode: () => aliasBrokerRequest<{ id?: string; nodeId?: string; capabilities?: string[] }>("/v1/node"),
          capability: REPLY_POINTS_CAPABILITY,
          actionLabel: "replying",
          missingMessage: `Broker does not advertise ${REPLY_POINTS_CAPABILITY}; send the reply without points or upgrade the runtime`,
        });
      }
      const ownerId = await resolveMcpSenderId(deps, undefined, options.defaultCurrentDirectory, env);
      const result = await aliasBrokerRequest("/v1/external-sessions/reply", {
        method: "POST", body: JSON.stringify({ ownerId, sessionId, deliveryId, replyToken, body, ref, ...(points ? { points } : {}),
          requestId: requestId ?? `external-${createHash("sha256").update(JSON.stringify([deliveryId, progress ? ["progress", body] : ["final"]])).digest("hex")}`, progress, failed,
          ...(image ? { image: await readTaskImage(resolve(options.defaultCurrentDirectory ?? process.cwd(), image)) } : {}),
          ...(attachments ? { attachments: attachments.map((a, index) => ({ ...a, id: `attachment-${index}` })) } : {}) }),
      });
      return { content: createTextContent(result) };
    }
    const directory = resolveToolCurrentDirectory(currentDirectory, options.defaultCurrentDirectory);
    const actor = await resolveMcpSenderId(deps, senderId, directory, env);
    const result = await deps.replyTask({ requestId: requestId ?? `reply-${randomUUID()}`, senderId: actor,
      ref, to, progress, failed, body, ...(waitingOn ? { waitingOn } : {}), ...(points ? { points } : {}),
      ...(image ? { image: await readTaskImage(resolve(directory, image)) } : {}),
      ...(attachments ? { attachments: attachments.map((attachment, index) => ({ ...attachment, id: `attachment-${index}` })) } : {}) });
    return { content: createTextContent(result) };
  });

  server.registerTool(
    "session_attach_current",
    {
      title: "Attach Current Session",
      description:
        "Attach the live harness session (Codex, Antigravity, or tmux/Ghostty TUI) to a Scout address so incoming asks land in this session without spawning a replacement.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        projectPath: z.string().optional(),
        conversationId: z.string().optional().describe("Antigravity conversation ID (optional if ANTIGRAVITY_CONVERSATION_ID is set)."),
        agentId: z.string().optional(),
        alias: z.string().optional(),
        displayName: z.string().optional(),
      }),
      outputSchema: currentSessionAttachResultSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ currentDirectory, projectPath, conversationId, agentId, alias, displayName }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const common = {
        currentDirectory: resolvedCurrentDirectory,
        projectRoot: projectPath?.trim() ? resolve(projectPath.trim()) : undefined,
        agentId: agentId?.trim() || undefined,
        alias: alias?.trim() || undefined,
        displayName: displayName?.trim() || undefined,
      };
      if (env.CODEX_THREAD_ID?.trim()) {
        const externalSessionId = resolveCurrentCodexThreadId(env);
        const attached = await deps.attachCurrentLocalSession({
          ...common,
          externalSessionId,
          transport: "codex_app_server",
        });
        const structuredContent = {
          currentDirectory: resolvedCurrentDirectory,
          externalSessionId,
          transport: "codex_app_server" as const,
          agentId: attached.agentId,
          selector: attached.selector ?? null,
          endpointId: attached.endpointId,
          sessionId: attached.sessionId,
        };
        return {
          content: createPlainTextContent(
            `Current Codex session attached as ${attached.selector ?? attached.agentId}.`,
          ),
          structuredContent,
        };
      }

      const antigravityConversationId = conversationId?.trim() || env.ANTIGRAVITY_CONVERSATION_ID?.trim();
      if (antigravityConversationId) {
        const attached = await deps.attachCurrentLocalSession({
          ...common,
          externalSessionId: antigravityConversationId,
          transport: "antigravity_acp",
        });
        const structuredContent = {
          currentDirectory: resolvedCurrentDirectory,
          externalSessionId: antigravityConversationId,
          transport: "antigravity_acp" as const,
          harness: "antigravity",
          agentId: attached.agentId,
          selector: attached.selector ?? null,
          endpointId: attached.endpointId,
          sessionId: attached.sessionId,
        };
        return {
          content: createPlainTextContent(
            `Current Antigravity session attached as ${attached.selector ?? attached.agentId}.`,
          ),
          structuredContent,
        };
      }

      const detection = await deps.detectCurrentLiveTerminalSession();
      if (!detection.ok) {
        throw new Error(
          `This session cannot be attached: ${detection.detail}`
            + (detection.reason === "no_surface"
              ? " Run the harness inside tmux, Ghostty, or Rex to make it reachable in place."
              : ""),
        );
      }
      const live = detection.session;
      const surfaceLabel = live.surface.backend === "tmux"
        ? `tmux pane ${live.surface.pane} (${live.surface.session})`
        : live.surface.backend === "rex"
          ? `Rex block ${live.surface.blockId} (${live.surface.sessionId})`
          : `Ghostty terminal ${live.surface.terminalId}`;
      const attached = await deps.attachCurrentLocalSession({
        ...common,
        externalSessionId: live.nativeSessionId ?? "",
        transport: live.surface.backend,
        liveTerminal: live,
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        externalSessionId: live.nativeSessionId ?? "",
        transport: live.surface.backend,
        harness: live.harness,
        surface: surfaceLabel,
        agentId: attached.agentId,
        selector: attached.selector ?? null,
        endpointId: attached.endpointId,
        sessionId: attached.sessionId,
      };
      return {
        content: createPlainTextContent(
          `Current ${live.harness} session attached as ${attached.selector ?? attached.agentId}; `
            + `asks are typed into ${surfaceLabel}.`,
        ),
        structuredContent,
      };
    },
  );

  server.registerTool(
    "card_create",
    {
      title: "Create Scout Agent Card",
      description:
        "Create a Scout agent card with a reply-ready return address. Agent-created cards default to one-time use so short-lived review/probe identities do not crowd the system; pass oneTimeUse=false for a persistent card. One target stays private by default; group coordination still requires an explicit channel elsewhere.",
      inputSchema: z.object({
        projectPath: z.string().optional(),
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        agentName: scoutAgentNameInputSchema.optional(),
        displayName: z.string().optional(),
        harness: z.enum(LOCAL_AGENT_HARNESS_VALUES).optional(),
        model: z.string().optional(),
        provider: z.string().optional(),
        reasoningEffort: z.string().optional(),
        permissionProfile: z.string().optional(),
        oneTimeUse: z.boolean().optional(),
        ttlSeconds: z.number().positive().optional(),
      }),
      outputSchema: cardCreateResultSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({
      projectPath,
      currentDirectory,
      senderId,
      agentName,
      displayName,
      harness,
      model,
      provider,
      reasoningEffort,
      permissionProfile,
      oneTimeUse,
      ttlSeconds,
    }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const resolvedSenderId = await resolveMcpSenderId(
        deps,
        senderId,
        resolvedCurrentDirectory,
        env,
      );
      const card = await deps.createAgentCard({
        projectPath: resolve(projectPath?.trim() || resolvedCurrentDirectory),
        agentName: agentName?.trim() || undefined,
        displayName: displayName?.trim() || undefined,
        harness,
        model: model?.trim() || undefined,
        provider: provider?.trim() || undefined,
        reasoningEffort: reasoningEffort?.trim() || undefined,
        permissionProfile: permissionProfile?.trim() || undefined,
        currentDirectory: resolvedCurrentDirectory,
        createdById: resolvedSenderId,
        oneTimeUse: oneTimeUse ?? true,
        ttlMs: ttlSeconds === undefined ? undefined : Math.round(ttlSeconds * 1000),
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        senderId: resolvedSenderId,
        card,
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  server.registerTool(
    "agent_start",
    {
      title: "Start Scout Agent",
      description:
        "Start or create a concrete local Scout agent session before routing work to it. Use this when the user asks for a new session, or when a precise label such as @openscout#claude is unresolved. For agent-to-agent work, retry with ask after the session exists.",
      inputSchema: z.object({
        targetLabel: z
          .string()
          .describe(
            "Optional desired Scout label, such as @openscout#claude?sonnet. Explicit fields override values inferred from this label.",
          )
          .optional(),
        agentName: scoutAgentNameInputSchema.optional(),
        projectPath: z.string().optional(),
        currentDirectory: z.string().optional(),
        harness: z.enum(LOCAL_AGENT_HARNESS_VALUES).optional(),
        model: z.string().optional(),
        provider: z.string().optional(),
        reasoningEffort: z.string().optional(),
        permissionProfile: z.string().optional(),
      }),
      outputSchema: agentStartResultSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({
      targetLabel,
      agentName,
      projectPath,
      currentDirectory,
      harness,
      model,
      provider,
      reasoningEffort,
      permissionProfile,
    }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const parsedLabel = parseStartTargetLabel(targetLabel);
      const resolvedAgentName =
        agentName?.trim() || parsedLabel.agentName || undefined;
      const resolvedHarness = harness ?? parsedLabel.harness ?? undefined;
      const resolvedModel = model?.trim() || parsedLabel.model || undefined;
      const resolvedProjectPath = resolve(
        projectPath?.trim() || resolvedCurrentDirectory,
      );
      const agent = await deps.startAgent({
        projectPath: resolvedProjectPath,
        agentName: resolvedAgentName,
        harness: resolvedHarness,
        model: resolvedModel,
        provider: provider?.trim() || undefined,
        reasoningEffort: reasoningEffort?.trim() || undefined,
        permissionProfile: permissionProfile?.trim() || undefined,
        currentDirectory: resolvedCurrentDirectory,
      });
      const nextTargetLabel = resolvedModel
        ? `@${agent.definitionId}#${agent.harness}?${resolvedModel}`
        : `@${agent.definitionId}#${agent.harness}`;
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        requestedLabel: targetLabel?.trim() || null,
        agentName: resolvedAgentName ?? null,
        projectPath: resolvedProjectPath,
        harness: resolvedHarness ?? null,
        model: resolvedModel ?? null,
        provider: provider?.trim() || null,
        agent,
        exactTargetAgentId: agent.agentId,
        nextTargetLabel,
      };
      return {
        content: createPlainTextContent(
          `Started ${agent.agentId} (${agent.harness}) for ${agent.projectRoot}. Use exactTargetAgentId="${agent.agentId}" for the next route.`,
        ),
        structuredContent,
      };
    },
  );

  /** The mesh machine a search query names, read live; undefined when it names none. */
  async function machineForQuery(query: string): Promise<ScoutMeshMachine | undefined> {
    const host = query.replace(/^@/, "").trim();
    if (!host || /\s/.test(host)) return undefined;
    const load = deps.loadMeshOverview
      ?? ((machine?: string, opts?: { requireUnique?: boolean; skipStale?: boolean }) =>
        loadScoutMeshOverview(machine ? { machine, ...opts } : {}));
    try {
      const overview = await load(host, { requireUnique: true, skipStale: true });
      return overview.machines.length === 1 ? overview.machines[0] : undefined;
    } catch {
      // Not a machine name, or the broker could not list machines: the agent
      // search above still answers on its own.
      return undefined;
    }
  }

  const agentsSearchInputSchema = z.object({
    query: z
      .string()
      .describe("Partial handle, label, or display name to search for")
      .optional(),
    currentDirectory: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  });
  async function handleAgentsSearch({ query, currentDirectory, limit }: z.infer<typeof agentsSearchInputSchema>) {
    const resolvedCurrentDirectory = resolveToolCurrentDirectory(
      currentDirectory,
      options.defaultCurrentDirectory,
    );
    const trimmedQuery = query?.trim() ?? "";
    const [candidates, machine] = await Promise.all([
      deps.searchAgents({
        brokerUrl: deps.resolveBrokerUrl(),
        query,
        currentDirectory: resolvedCurrentDirectory,
        limit,
      }),
      machineForQuery(trimmedQuery),
    ]);
    const structuredContent = {
      currentDirectory: resolvedCurrentDirectory,
      query: trimmedQuery,
      candidates,
      ...(machine ? { machine: machine as unknown as Record<string, unknown> } : {}),
    };
    return {
      content: createTextContent(structuredContent),
      structuredContent,
    };
  }

  const stringOrStringArraySchema = z.union([z.string(), z.array(z.string())]);
  const searchFilterFields = {
    product: stringOrStringArraySchema
      .describe("Filter by self-declared assistant product/family or client name (e.g. 'muse', 'dot', 'grokbot').")
      .optional(),
    tags: stringOrStringArraySchema
      .describe("Filter by self-declared discovery tags (all specified tags must match).")
      .optional(),
    capabilities: stringOrStringArraySchema
      .describe("Filter by self-declared capability keywords (all specified capabilities must match).")
      .optional(),
    wake: z.enum(SCOUT_ASSISTANT_WAKE_MODES)
      .describe("Filter by self-declared wake posture: webhook, poll, or interactive_only.")
      .optional(),
    transport: z.enum(SCOUT_SEARCH_TRANSPORTS)
      .describe("Filter by reachability transport: hosted, direct, or local.")
      .optional(),
    harness: z.string()
      .describe("Filter by harness name substring (e.g. 'claude', 'codex', 'antigravity').")
      .optional(),
    node: z.string()
      .describe("Filter by host/node name or id substring.")
      .optional(),
    project: z.string()
      .describe("Filter by project name or path substring.")
      .optional(),
    state: z.enum(SCOUT_SEARCH_STATES)
      .describe("Filter by state: active, working, idle, offline, or any.")
      .optional(),
    since: z.string()
      .describe("Recency cutoff: relative duration ('30m', '2h', '7d') or ISO-8601 timestamp.")
      .optional(),
  };
  const unifiedSearchInputSchema = z.object({
    scope: stringOrStringArraySchema
      .describe("Scopes to search: agents, sessions, hosts, rooms, all, or an array (singular/plural accepted). Omit for default scopes.")
      .optional(),
    query: stringOrStringArraySchema
      .describe("Search query string or array of terms matched across handles, names, self-declared product/summary/tags, harnesses, hosts, sessions, and projects.")
      .optional(),
    filters: z.object(searchFilterFields).strict()
      .describe("Optional structured filters object (all filter fields are also accepted flat at the top level).")
      .optional(),
    ...searchFilterFields,
    currentDirectory: z.string().optional(),
    limit: z.number().int().min(1).max(50)
      .describe("Maximum results returned across requested scopes (1-50, default 10).")
      .optional(),
  });

  server.registerTool(
    "search",
    {
      title: "Search Scout",
      description:
        "Live discovery of agents, hosts, observed sessions, and rooms. For indexed session history, run scout search query in the CLI. Call with {} for a default overview, or pass a query string/array and optional filters (product, tags, capabilities, wake, transport, harness, node, project, state, since). Omit scope to search the default scopes for this connection. Each hit returns its exact routable address (ready for ask or follow-up tools), matchedOn fields, and self-declared profile when available.",
      inputSchema: unifiedSearchInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: createToolUiMeta(),
    },
    async (input) => {
      const now = Date.now();
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        input.currentDirectory,
        options.defaultCurrentDirectory,
      );
      const scopes = normalizeScoutSearchScopes(input.scope, ["agents", "hosts", "sessions"]);
      const scopeSet = new Set<ScoutSearchScope>(scopes);
      const terms = normalizeScoutSearchTerms(input.query);
      const filters = extractScoutSearchFilters(input as Record<string, unknown>);
      const limit = Math.max(1, Math.min(50, input.limit ?? 10));
      const scopeStatus: Record<ScoutSearchScope, ScoutSearchScopeStatus> = {
        agents: scopeSet.has("agents") ? "checked" : "not_requested",
        sessions: scopeSet.has("sessions") ? "unavailable" : "not_requested",
        hosts: scopeSet.has("hosts") ? "checked" : "not_requested",
        rooms: scopeSet.has("rooms") ? "unavailable" : "not_requested",
      };
      let radarTruncated = false;
      const results: ScoutSearchResultItem[] = [];
      const totalByScope: Partial<Record<ScoutSearchScope, number>> = {};

      const isRemote = options.remotePrincipal === true;
      const needAgents = scopeSet.has("agents") || (isRemote && scopeSet.has("sessions"));
      let agentCandidateTotal: number | undefined;
      const loadAgentsPromise = needAgents
        ? deps.searchAgents({
            brokerUrl: deps.resolveBrokerUrl(),
            query: undefined,
            currentDirectory: resolvedCurrentDirectory,
            limit: AGENT_CANDIDATE_LIMIT,
            onTotalMatched: total => { agentCandidateTotal = total; },
          }).catch(() => {
            if (scopeSet.has("agents")) scopeStatus.agents = "error";
            return [] as ScoutMcpAgentCandidate[];
          })
        : Promise.resolve([] as ScoutMcpAgentCandidate[]);

      const loadHostsPromise = scopeSet.has("hosts")
        ? (deps.loadMeshOverview
            ? deps.loadMeshOverview(filters.node || undefined, { skipStale: true })
            : loadScoutMeshOverview(filters.node ? { machine: filters.node, skipStale: true } : {}))
            .catch(() => {
              scopeStatus.hosts = "error";
              return null as ScoutMeshOverview | null;
            })
        : Promise.resolve(null as ScoutMeshOverview | null);

      const loadSessionsPromise = scopeSet.has("sessions")
        ? (async () => {
            try {
              const cutoffMs = parseScoutSearchSinceMs(filters.since, now);
              const maxAgeSeconds = cutoffMs !== undefined
                ? Math.max(1, Math.min(365 * 86_400, Math.ceil((now - cutoffMs) / 1_000)))
                : undefined;
              const radar = await (deps.readSessionRadar ?? ((radarInput) => readObservedSessionRadar({ env }, radarInput)))({
                ...(filters.node ? { on: filters.node } : {}),
                ...(filters.project ? { project: filters.project } : {}),
                ...(filters.state === "active" || filters.state === "working" ? { activeOnly: true } : {}),
                ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
                limit: 50,
              });
              const availability = radar && typeof radar === "object" ? String(radar.availability ?? "") : "";
              if (availability !== "available" && availability !== "partial") {
                scopeStatus.sessions = "unavailable";
                return [] as ObservedSessionRadar["sessions"];
              }
              scopeStatus.sessions = "checked";
              radarTruncated = Boolean(radar.truncated || availability === "partial");
              return radar.sessions;
            } catch {
              scopeStatus.sessions = "unavailable";
              return [] as ObservedSessionRadar["sessions"];
            }
          })()
        : Promise.resolve([] as ObservedSessionRadar["sessions"]);

      const loadRoomsPromise = scopeSet.has("rooms")
        ? requestScoutBrokerJson<{ conversations?: Record<string, Record<string, unknown>> }>(
            deps.resolveBrokerUrl(),
            "/v1/conversations",
            { method: "GET" },
          )
            .then((payload) => {
              scopeStatus.rooms = "checked";
              return payload?.conversations && typeof payload.conversations === "object"
                ? Object.values(payload.conversations)
                : [];
            })
            .catch(() => {
              scopeStatus.rooms = "unavailable";
              return [] as Array<Record<string, unknown>>;
            })
        : Promise.resolve([] as Array<Record<string, unknown>>);

      const [candidates, overview, sessions, conversations] = await Promise.all([
        loadAgentsPromise,
        loadHostsPromise,
        loadSessionsPromise,
        loadRoomsPromise,
      ]);

      const verifiedRemoteAgentsById = new Map<string, { agentId: string; routable: boolean }>();
      for (const candidate of candidates) {
        if (candidate.agentId) {
          verifiedRemoteAgentsById.set(candidate.agentId, {
            agentId: candidate.agentId,
            routable: candidate.routable === true && String(candidate.state ?? "").toLowerCase() !== "offline",
          });
        }
      }

      if (scopeSet.has("agents") && scopeStatus.agents === "checked") {
        let agentTotal = 0;
        for (const candidate of candidates) {
          const rawState = String(candidate.state ?? "unknown").toLowerCase();
          const state: ScoutSearchResultItem["state"] =
            rawState === "working" ? "working"
              : rawState === "active" || rawState === "available" ? "active"
                : rawState === "idle" ? "idle"
                  : rawState === "offline" ? "offline"
                    : "unknown";
          const safeProject = isRemote
            ? (candidate.projectRoot ? basename(candidate.projectRoot) : null)
            : candidate.projectRoot;
          const match = matchAndScoreSearchCandidate({
            id: candidate.agentId,
            handle: candidate.handle,
            displayName: candidate.displayName,
            selector: candidate.selector,
            node: candidate.node,
            harness: candidate.harness,
            model: candidate.model,
            project: safeProject,
            transport: candidate.transport ?? "local",
            state,
          }, terms, filters, now);
          if (!match.matched) continue;
          agentTotal += 1;
          results.push({
            kind: "agent",
            id: candidate.agentId,
            source: "host",
            address: isRemote
              ? `id:${candidate.agentId}`
              : (candidate.selector || candidate.label || `@${candidate.handle}`),
            displayName: candidate.displayName,
            handle: candidate.handle,
            selector: candidate.selector,
            state,
            routable: candidate.routable,
            node: candidate.node,
            harness: candidate.harness,
            model: candidate.model,
            project: safeProject,
            transport: candidate.transport ?? "local",
            matchedOn: match.matchedOn,
            score: match.score,
          });
        }
        totalByScope.agents = agentTotal;
      }

      if (scopeSet.has("hosts") && overview && scopeStatus.hosts === "checked") {
        let hostTotal = 0;
        const overviewAt = new Date(now).toISOString();
        for (const machine of overview.machines) {
          const answering = machine.reach === "answering";
          const projectPaths = answering
            ? (machine.projects?.items ?? []).map((item) => isRemote ? basename(item.root || item.name) : (item.root || item.name)).filter(Boolean)
            : [];
          const state: ScoutSearchResultItem["state"] = answering
            ? (machine.activity.working > 0 ? "working" : "active")
            : "offline";
          const lastSeenAt = answering ? overviewAt : null;
          const hostDetail = answering
            ? (isRemote
                ? `Host online. Start work with ask({ projectPath: "<abs-path-on-host>", harness: "<claude|codex|antigravity>", body: "..." })`
                : machine.startWork)
            : undefined;
          const match = matchAndScoreSearchCandidate({
            id: machine.nodeId,
            handle: machine.host,
            displayName: machine.nodeName || machine.host,
            node: machine.host,
            transport: "local",
            state,
            lastSeenAt,
            projects: projectPaths,
            detail: hostDetail,
          }, terms, filters, now);
          if (!match.matched) continue;
          hostTotal += 1;
          results.push({
            kind: "host",
            id: machine.nodeId,
            source: "mesh",
            address: machine.host,
            displayName: machine.nodeName || machine.host,
            state,
            routable: answering,
            node: machine.nodeId,
            ...(lastSeenAt ? { lastSeenAt } : {}),
            matchedOn: match.matchedOn,
            score: match.score,
            ...(projectPaths.length > 0 ? { projects: projectPaths.slice(0, 12) } : {}),
            ...(hostDetail ? { detail: hostDetail } : {}),
          });
        }
        totalByScope.hosts = hostTotal;
      }

      if (scopeSet.has("sessions") && scopeStatus.sessions === "checked") {
        let sessionTotal = 0;
        for (const row of sessions) {
          const ref = sessionRadarRef(row);
          const rawState = String(row.activity.state ?? "unknown").toLowerCase();
          const state: ScoutSearchResultItem["state"] =
            rawState === "working" || rawState === "waiting_for_approval" ? "working"
              : rawState === "idle" ? "idle"
                : rawState === "errored" ? "offline"
                  : "unknown";
          const agentLinks = row.links.filter((link) => link.kind === "agent" && link.id.trim()).map((link) => link.id.trim());
          const lastSeenAt = typeof row.activity.lastActivityAt === "number"
            ? new Date(row.activity.lastActivityAt).toISOString()
            : null;

          if (isRemote) {
            // Remote bridge callers receive narrow safe routing metadata only
            // (no raw headlines, titles, goals, blockers, file lists, or local cwd paths).
            const reachableLinks = agentLinks
              .map((id) => verifiedRemoteAgentsById.get(id))
              .filter((entry): entry is { agentId: string; routable: boolean } => Boolean(entry && entry.routable));
            const verifiedLink = reachableLinks.length === 1 ? reachableLinks[0] : undefined;
            const project = row.repoName?.trim() || (row.cwd?.trim() ? basename(row.cwd.trim()) : null);
            const handle = verifiedLink?.agentId ?? agentLinks[0] ?? row.agentNickname ?? row.identity.nativeSessionId;
            const displayName = project
              ? `${row.identity.harness} · ${project}`
              : `${row.identity.harness} · ${row.identity.nativeSessionId.slice(0, 12)}`;
            const routable = Boolean(verifiedLink) && state !== "offline";
            const address = routable && verifiedLink ? `id:${verifiedLink.agentId}` : null;
            const detail = routable && address
              ? `Live ${row.identity.harness} session linked to host agent ${address}. Ask directly with ask({ to: "${address}", body: "..." }).`
              : `Live observed ${row.identity.harness} session (not directly askable). Start work on this host with ask({ projectPath: "<abs-path-on-host>", harness: "${row.identity.harness}", body: "..." }).`;
            const match = matchAndScoreSearchCandidate({
              id: ref,
              handle,
              displayName,
              selector: address ?? ref,
              node: row.identity.nodeId,
              harness: row.identity.harness,
              model: row.model ?? null,
              project,
              transport: "local",
              state,
              lastSeenAt,
            }, terms, filters, now);
            if (!match.matched) continue;
            sessionTotal += 1;
            results.push({
              kind: "session",
              id: ref,
              source: "host",
              address,
              displayName,
              handle,
              state,
              routable,
              node: row.identity.nodeId,
              harness: row.identity.harness,
              model: row.model ?? null,
              project,
              transport: "local",
              ...(lastSeenAt ? { lastSeenAt } : {}),
              matchedOn: match.matchedOn,
              score: match.score,
              detail,
            });
            continue;
          }

          const linkedAgent = row.links.find((link) => link.kind === "agent");
          const handle = linkedAgent?.id ?? row.agentNickname ?? row.identity.nativeSessionId;
          const title = row.headline || row.title || row.goal || row.identity.nativeSessionId;
          const project = row.cwd ?? row.repoName ?? null;
          const detailParts = [
            row.repoName && row.branch ? `${row.repoName}@${row.branch}` : row.branch,
            row.goal && row.goal !== title ? row.goal : null,
            row.blockers?.length ? `waiting: ${row.blockers[0]}` : null,
            row.files?.length ? `files: ${row.files.slice(0, 6).join(", ")}` : null,
          ].filter((part): part is string => Boolean(part));
          const detail = detailParts.length > 0 ? detailParts.join(" · ") : null;
          const match = matchAndScoreSearchCandidate({
            id: ref,
            handle,
            displayName: title,
            selector: ref,
            node: row.identity.nodeId,
            harness: row.identity.harness,
            model: row.model ?? null,
            project,
            transport: "local",
            state,
            lastSeenAt,
            detail,
          }, terms, filters, now);
          if (!match.matched) continue;
          sessionTotal += 1;
          results.push({
            kind: "session",
            id: ref,
            source: "host",
            address: ref,
            displayName: title,
            handle,
            state,
            routable: state !== "offline",
            node: row.identity.nodeId,
            harness: row.identity.harness,
            model: row.model ?? null,
            project,
            transport: "local",
            lastSeenAt,
            matchedOn: match.matchedOn,
            score: match.score,
            ...(detail ? { detail } : {}),
          });
        }
        totalByScope.sessions = sessionTotal;
      }

      if (scopeSet.has("rooms") && scopeStatus.rooms === "checked") {
        let roomTotal = 0;
        for (const conv of conversations) {
          const kind = String(conv.kind ?? "").toLowerCase();
          if (kind !== "channel" && kind !== "group" && kind !== "shared") continue;
          const convId = String(conv.id ?? "").trim();
          if (!convId) continue;
          const rawTitle = typeof conv.title === "string" && conv.title.trim() ? conv.title.trim() : convId;
          const slug = rawTitle.replace(/^#+/, "").trim();
          const lastSeenAt = typeof conv.updatedAt === "number"
            ? new Date(conv.updatedAt).toISOString()
            : (typeof conv.createdAt === "number" ? new Date(conv.createdAt).toISOString() : null);
          const topic = typeof conv.topic === "string" && conv.topic.trim() ? conv.topic.trim() : null;
          const match = matchAndScoreSearchCandidate({
            id: convId,
            handle: slug,
            displayName: `#${slug}`,
            node: typeof conv.authorityNodeId === "string" ? conv.authorityNodeId : null,
            transport: "local",
            state: "active",
            lastSeenAt,
            detail: topic,
          }, terms, filters, now);
          if (!match.matched) continue;
          roomTotal += 1;
          results.push({
            kind: "room",
            id: convId,
            source: "host",
            address: `#${slug}`,
            displayName: `#${slug}`,
            state: "active",
            routable: true,
            node: typeof conv.authorityNodeId === "string" ? conv.authorityNodeId : null,
            transport: "local",
            lastSeenAt,
            matchedOn: match.matchedOn,
            score: match.score,
            ...(topic ? { detail: topic } : {}),
          });
        }
        totalByScope.rooms = roomTotal;
      }

      // Older brokers may omit the total. A full page then cannot prove completeness.
      const agentsTruncated = agentCandidateTotal === undefined
        ? candidates.length >= AGENT_CANDIDATE_LIMIT
        : candidates.length < agentCandidateTotal;
      const sorted = sortScoutSearchResults(results);
      const sliced = sorted.slice(0, limit);
      const requestedDegraded = scopes.some((s) => scopeStatus[s] === "error" || scopeStatus[s] === "unavailable");
      const structuredContent = {
        ...(isRemote ? {} : { currentDirectory: resolvedCurrentDirectory }),
        query: terms,
        scopes,
        results: sliced,
        coverage: {
          scopes: scopeStatus,
          host: requestedDegraded ? "unverified" : "checked",
          truncated: sorted.length > sliced.length || radarTruncated || agentsTruncated,
          totalByScope,
        },
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  server.registerTool(
    "agent_search",
    {
      title: "Search Scout Agents",
      description:
        "Search the live Scout broker and discovered agent inventory for routing candidates. Use this when the target is unknown or ambiguous, not as a required preflight for every send. When the query names a machine (e.g. build-host), the result also says whether that machine answers, its projects, and the `ask` with `on` that starts fresh work there; offline agent cards do not mean the machine is down.",
      inputSchema: agentsSearchInputSchema,
      outputSchema: searchResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: createToolUiMeta(),
    },
    handleAgentsSearch,
  );

  server.registerTool(
    "agent_resolve",
    {
      title: "Resolve Scout Agent",
      description:
        "Resolve one exact Scout agent handle or return ambiguity details. Use this when a short handle may be ambiguous; explicit target sends can let the broker resolve in one call.",
      inputSchema: z.object({
        label: z
          .string()
          .min(1)
          .describe("Scout agent handle or selector, such as @talkie. Use harness/model/profile qualifiers only when you need a specific instance."),
        currentDirectory: z.string().optional(),
      }),
      outputSchema: resolveResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: createToolUiMeta(),
    },
    async ({ label, currentDirectory }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const resolution = await deps.resolveAgent({
        brokerUrl: deps.resolveBrokerUrl(),
        label,
        currentDirectory: resolvedCurrentDirectory,
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        label,
        kind: resolution.kind,
        candidate: resolution.candidate,
        candidates: resolution.candidates,
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  const askConfig = {
      title: "Ask",
      description: "Create a task and return on acceptance. Pick one route: `to`, `operator`, `channel` (FYI only), `projectPath` (+ `on` for another mesh machine), `ref` (follow-up/cancel/steer), or `continue` (successor). `fyi=true` sends a message without a task; `cancel=true` or `steer=true` requires `ref`; `notify=true` pings the operator when ready. Wait with `wait`.",
      inputSchema: z.object({
        operator: z.boolean().optional(), ref: z.string().min(1).optional(), continue: z.string().min(1).optional(),
        cancel: z.boolean().optional(), steer: z.boolean().optional(), fyi: z.boolean().optional(), notify: z.boolean().optional(),
        defaultAction: z.string().min(1).optional(), options: z.array(z.string().min(1)).optional(),
        permission: z.boolean().optional(), because: z.string().min(1).optional(), window: z.number().positive().optional(),
        skill: z.string().min(1).optional().describe("Registered Scout skill on worker host (new agent asks only)."),
        callback: z.string().min(1).optional().describe("Local JS module path run sandboxed on task completion (`export default ({ result, scout }) => ...`)."),
        image: z.string().optional().describe("Local image path."),
        decision: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional().describe("Operator tasks only: decision card object or local JSON path (2-3 options A/B/C, door one_way|two_way)."),
        subject: z.object({ kind: z.literal("show"), itemId: z.string().min(1), showId: z.string().min(1) }).strict().optional().describe("Operator tasks only: `{ kind: 'show', itemId, showId }` from `show`."),
        completion: completionRequestSchema.optional().describe("Require explicit final reply (exact local/session targets; needs requestId)."),
        relation: completionRelationSchema.optional().describe("Join child work or continue parent flight (needs requestId)."),
        requestId: z.string().min(1).max(256).optional().describe("Caller-supplied idempotency key; pass one so retries or wait can recover accepted asks after a transport disconnect."),
        to: z
          .string()
          .min(1)
          .optional()
          .describe("Agent id, label, profile (fable/opus/kimi/grok), target:<name>, or ⌖name. A bare v4 or v7 UUID from Radar addresses that exact session. Use @<label> or id:<agent> to select an agent explicitly."),
        targetSessionId: targetSessionIdInputSchema,
        projectPath: projectPathInputSchema,
        on: z
          .string()
          .min(1)
          .optional()
          .describe("Mesh machine name, e.g. build-host (requires `projectPath` on that host; list via `search({ scope: \"hosts\" })`)."),
        aliasProject: z.string().optional().describe("Project root for `to=alias:<name>`."),
        aliasHost: z.string().optional().describe("Authority node for `to=alias:<name>`."),
        body: z.string().min(1).optional().describe("Inline prompt text (omit when passing promptFile)."),
        promptFile: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe("Absolute path to a local UTF-8 brief/markdown file (<= 512 KiB, regular non-symlink file; allows scratch/tmp/repo paths; local clients only)."),
        attachDiff: z
          .union([z.boolean(), z.string().min(1).max(200)])
          .optional()
          .describe("Splice caller-side git diff (true for HEAD, or a git rev range) sealed with SHA-256 (local clients only)."),
        attachFiles: z
          .array(z.string().min(1).max(512))
          .max(16)
          .optional()
          .describe("Splice caller-side repo-contained text files sealed with SHA-256 (local clients only; secret files and escapes rejected)."),
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        traceparent: z.string().optional().describe("W3C traceparent for correlation."),
        replyToSessionId: z.string().optional().describe("Requester session id for replies (auto-detected when omitted)."),
        labels: z.array(z.string()).optional().describe("Tags for grouping/cancelling tasks."),
        workItem: workItemInputSchema.optional(),
        channel: z.string().optional(),
        replyMode: z
          .enum(REPLY_MODE_VALUES)
          .describe(`'notify' (default, returns ids immediately), 'inline' (waits up to ${MAX_INLINE_ASK_TIMEOUT_SECONDS}s), or 'none'.`)
          .optional(),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(MAX_INLINE_ASK_TIMEOUT_SECONDS)
          .optional()
          .describe(`Inline wait budget in seconds (default ${DEFAULT_INLINE_ASK_TIMEOUT_SECONDS}, max ${MAX_INLINE_ASK_TIMEOUT_SECONDS}).`),
        runtime: z.string().optional().describe("RuntimeSpec: harness[/model[/effort]]."),
        role: z.string().min(1).optional().describe("Crew role from crew.json; overridden by explicit runtime or to."),
        profile: z.string().trim().min(1).max(64).optional().describe(`Launch profile: ${SCOUT_RESERVED_RUNTIME_PROFILE_IDS.join(", ")}, or a user profile added with execute profiles.add.`),
        harness: z.enum([...LOCAL_AGENT_HARNESS_VALUES, ...Object.keys(SCOUT_RUNTIME_HARNESS_ALIASES)]).optional(),
        model: z.string().min(1).optional(),
        reasoningEffort: z.enum(SCOUT_REASONING_EFFORTS).optional(),
        placement: z
          .enum(["background", "foreground", "attached", "sandboxed"])
          .optional()
          .describe("Session placement: background (default), foreground, attached, or sandboxed."),
        executionMode: z
          .enum(["work", "workload"])
          .optional()
          .describe("'work' (default, personal) vs. 'workload' (automated, WAG-scoped)."),
        workload: z
          .string()
          .min(1)
          .refine(
            (value) => /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(value) && !value.includes(".."),
            "invalid workload slug",
          )
          .optional()
          .describe("Workload slug (implies executionMode='workload')."),
        sandbox: z
          .union([
            z.string().min(1).refine(
              (value) => value === "none" || /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value),
              "invalid sandbox profile name",
            ),
            z.object({
              profile: z.string().min(1).refine(
                (value) => value === "none" || /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value),
                "invalid sandbox profile name",
              ).optional(),
              require: z.object({
                boundary: z.array(z.enum(["none", "process", "container", "vm", "remote_vm"])).optional(),
                sharedKernelWithHost: z.literal(false).optional(),
                filesystem: z.enum(["host_shared", "readonly_bind", "copy_in"]).optional(),
                network: z.enum(["open", "egress_allowlist", "none"]).optional(),
                hostLoopbackReachable: z.literal(false).optional(),
                lanReachable: z.literal(false).optional(),
                tailnetReachable: z.literal(false).optional(),
                credentials: z.array(z.enum(["host_ambient", "proxied", "sandbox_signin", "injected_bearer", "none"])).optional(),
                gui: z.enum(["none", "virtual_display", "macos_desktop"]).optional(),
                ports: z.boolean().optional(),
              }).strict().optional(),
            }).strict(),
          ])
          .optional()
          .describe("Sandbox profile name or `{ profile, require }` policy."),
        workspace: z.enum(["same", "new_worktree"]).optional(),
        session: z.enum(["reuse", "new"]).optional().describe("Session reuse hint (use targetSessionId for exact continuation)."),
        wait: z.boolean().optional().describe("Alias for replyMode='inline'."),
      }).strict(),
      outputSchema: askReceiptSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: codex ? undefined : {
        ...createToolUiMeta({
          to: createAgentPickerFieldMeta({
            selection: "single",
            valueField: "label",
            resolveTool: "agent_resolve",
          }),
        }),
        ...SCOUT_FLIGHT_TAIL_TOOL_META,
      },
    };
  const handleAsk = async ({
      requestId,
      operator, ref, continue: predecessor, cancel, steer, fyi, notify, defaultAction, options: answerOptions, permission, because, skill, window, callback, image, decision, subject,
      completion,
      relation,
      to,
      targetSessionId,
      projectPath,
      on: onHost,
      aliasProject,
      aliasHost,
      body: rawBody,
      promptFile,
      attachDiff,
      attachFiles,
      currentDirectory,
      senderId,
      replyToSessionId,
      traceparent,
      labels,
      workItem,
      channel,
      replyMode,
      timeoutSeconds,
      runtime,
      role,
      profile,
      harness: inputHarness,
      model,
      reasoningEffort,
      placement,
      executionMode: inputExecutionMode,
      workload: inputWorkload,
      sandbox: inputSandbox,
      workspace,
      session,
      wait,
    }: z.infer<typeof askConfig.inputSchema>) => {
      if (inputExecutionMode === "work" && inputWorkload) {
        throw new Error("executionMode='work' cannot be combined with a workload slug.");
      }
      const resolvedExecutionMode = inputExecutionMode ?? (inputWorkload ? "workload" : undefined);
      if ((completion || relation) && !requestId?.trim()) {
        throw new Error("Explicit completion asks require a stable requestId; reuse it when retrying.");
      }
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const resolvedSenderId = await resolveMcpSenderId(
        deps,
        senderId,
        resolvedCurrentDirectory,
        env,
      );
      const resolvedReplyToSessionId = resolveMcpReplyToSessionId(
        replyToSessionId,
        env,
      );
      const resolvedReplyMode = resolveAskReplyMode({
        awaitReply: wait,
        replyMode,
      });
      if (to && targetSessionId) throw new Error("use exactly one of to or targetSessionId");
      const targetSession = targetSessionId?.trim() || nativeSessionUuid(to);
      const rawTargetTo = targetSession ? `session:${targetSession}` : to?.trim();
      const promotedProfile =
        !profile
        && !targetSession
        && !completion
        && !relation
          ? resolveRuntimeProfileFromTo(rawTargetTo)
          : null;
      const effectiveProfile = profile ?? promotedProfile ?? undefined;
      const targetTo = promotedProfile ? undefined : rawTargetTo;
      const harness = normalizeScoutLaunchableHarness(inputHarness) ?? undefined;
      const shouldResolveRole = Boolean(
        role?.trim()
        && !targetTo
        && !runtime
        && !harness
        && !effectiveProfile
        && !operator
        && !ref
        && !predecessor
        && !channel,
      );
      const crewResolution = shouldResolveRole
        ? await (deps.resolveCrewRole ?? ((r, o) => resolveCliCrewRoleForAsk(r, {
            currentDirectory: o.currentDirectory,
            env: o.env,
            loadMeshOverview: deps.loadMeshOverview,
          })))(role!.trim(), {
            currentDirectory: resolvedCurrentDirectory,
            env,
          })
        : null;
      const effectiveRuntime = runtime ?? (crewResolution?.ok ? crewResolution.selectedRuntime : undefined);
      const effectiveOnHost = onHost?.trim() || (crewResolution?.ok ? crewResolution.selectedHost : undefined);
      const parsedRuntime = runtime ? parseScoutRuntimeSpec(runtime) : null;
      const runtimeConflict = parsedRuntime?.ok
        ? ([
            ["harness", harness, parsedRuntime.value.harness],
            ["model", model, parsedRuntime.value.model],
            ["reasoningEffort", reasoningEffort, parsedRuntime.value.reasoningEffort],
          ] as const).find(([, explicit, literal]) => (
            explicit && literal && explicit.toLowerCase() !== literal.toLowerCase()
          ))
        : undefined;
      const resolvedHarness = harness
        ?? (parsedRuntime?.ok ? parsedRuntime.value.harness : undefined)
        ?? (crewResolution?.ok ? crewResolution.selectedSpec.harness : undefined);
      const resolvedModel = model
        ?? (parsedRuntime?.ok ? parsedRuntime.value.model : undefined)
        ?? (crewResolution?.ok ? crewResolution.selectedSpec.model : undefined);
      const resolvedReasoningEffort = reasoningEffort
        ?? (parsedRuntime?.ok ? parsedRuntime.value.reasoningEffort : undefined)
        ?? (crewResolution?.ok ? crewResolution.selectedSpec.reasoningEffort : undefined);
      // A path on another machine is that machine's to resolve.
      const targetProjectPath = projectPath?.trim() && effectiveOnHost
        ? projectPath.trim()
        : projectPath?.trim()
        ? resolve(resolvedCurrentDirectory, projectPath.trim())
        : !operator && !ref && !predecessor && !channel && !targetTo && (effectiveProfile && effectiveOnHost || (!effectiveProfile && (effectiveRuntime || resolvedHarness || resolvedModel || resolvedReasoningEffort || shouldResolveRole)))
          ? resolvedCurrentDirectory
        : undefined;
      const hasContextSplice = (attachDiff !== undefined && attachDiff !== false)
        || (attachFiles?.length ?? 0) > 0;
      if (hasContextSplice) {
        let earlySpliceError: string | null = null;
        if ((rawTargetTo && isRemoteA2AUrl(rawTargetTo)) || (targetTo && isRemoteA2AUrl(targetTo))) {
          earlySpliceError = "Remote A2A URL asks cannot be combined with attachDiff or attachFiles.";
        } else if (!options.defaultCurrentDirectory?.trim() || options.defaultCurrentDirectory.trim() === "/") {
          earlySpliceError = "Context splicing requires a configured workspace root.";
        }
        if (earlySpliceError) {
          return presentAskReceipt(
            {
              ok: false,
              state: "failed" as const,
              ids: {},
              error: { code: "invalid_request" as const, message: earlySpliceError },
            },
            {
              resolvedReplyMode,
              timeoutSeconds,
              resolvedCurrentDirectory,
              resolvedSenderId,
              targetLabel: targetTo ?? targetProjectPath,
              targetSession,
              swarmId: resolveAskSwarmId({ workItem, labels, relation }),
            },
          );
        }
      }
      // The callback file is read on this side: the task may run on another host.
      const taskCallback = callback ? await readTaskCallbackFile(resolve(resolvedCurrentDirectory, callback)) : undefined;
      // Decision pictures are read on this side, like the callback, and sent as images.
      const taskDecision = decision === undefined ? undefined : typeof decision === "string"
        ? await readDecisionFile(resolve(resolvedCurrentDirectory, decision))
        : await prepareDecision(decision, resolvedCurrentDirectory);
      const task = { version: 1 as const, operator, ref, continue: predecessor, cancel, steer, fyi, notify, defaultAction, options: answerOptions, permission, because, skill, window,
        ...(taskCallback ? { callback: taskCallback } : {}), ...(taskDecision ? { decision: taskDecision.decision } : {}), ...(subject ? { subject } : {}) };
      const resolvedSandbox = typeof inputSandbox === "string"
        ? { profile: inputSandbox }
        : inputSandbox;
      validateTaskAsk(task, { to: targetTo, channel, capability: !predecessor && Boolean(targetProjectPath || effectiveProfile),
        execution: Boolean(effectiveRuntime || harness || model || reasoningEffort || placement || resolvedSandbox || effectiveOnHost || projectPath || effectiveProfile || shouldResolveRole || workspace === "new_worktree" || session === "new"), relation: Boolean(relation),
        decisionImages: taskDecision?.images.length ?? 0 });
      const taskImage = image ? await readTaskImage(resolve(resolvedCurrentDirectory, image)) : undefined;
      let contextSplice: Awaited<ReturnType<typeof buildCallerContextSplice>> = null;
      let contextSpliceError: string | null = null;
      if (hasContextSplice) {
        // Pin caller-side context splicing strictly to the trusted session workspace
        // (`options.defaultCurrentDirectory`), never letting the tool argument
        // `currentDirectory` override the containment root.
        try {
          contextSplice = await buildCallerContextSplice({
            currentDirectory: options.defaultCurrentDirectory,
            attachDiff,
            attachFiles,
          });
        } catch (error) {
          contextSpliceError = error instanceof ContextSpliceError
            ? error.message
            : (error instanceof Error ? error.message : String(error));
        }
      }
      const resolvedPromptBody = await resolveMcpPromptBody({ body: rawBody, promptFile }, "prompt");
      const body = appendContextSpliceToBody(resolvedPromptBody, contextSplice);
      const effectiveRequestId = requestId ?? `ask-${randomUUID()}`;
      let askDispatchError: unknown = null;
      let structuredContent: ScoutAskReceipt | null = contextSpliceError
        ? {
            ok: false,
            state: "failed" as const,
            ids: {},
            error: { code: "invalid_request" as const, message: contextSpliceError },
          }
        : crewResolution && !crewResolution.ok
        ? {
            ok: false,
            state: "failed" as const,
            ids: {},
            error: { code: "invalid_request" as const, message: crewResolution.error },
          }
        : parsedRuntime && !parsedRuntime.ok
        ? {
            ok: false,
            state: "failed" as const,
            ids: {},
            error: { code: "invalid_request" as const, message: `runtime_spec_invalid: ${parsedRuntime.error}` },
          }
        : runtimeConflict
          ? {
              ok: false,
              state: "failed" as const,
              ids: {},
              error: {
                code: "invalid_request" as const,
                message: `runtime_conflict: conflicting runtime ${runtimeConflict[0]}: explicit ${runtimeConflict[1]} and literal ${runtimeConflict[2]}`,
              },
            }
        : effectiveProfile && targetTo
          ? {
              ok: false,
              state: "failed" as const,
              ids: {},
              error: {
                code: "invalid_request" as const,
                message: "runtime_conflict: profile is a launch target; do not combine it with to",
              },
            }
        : targetTo && targetProjectPath
        ? {
            ok: false,
            state: "failed" as const,
            ids: {},
            error: {
              code: "invalid_request" as const,
              message: "provide either to or projectPath, not both",
            },
          }
        : null;

      const askContextFor = (error: unknown, outcomeUncertain = false) => ({
        error,
        to: targetTo,
        host: effectiveOnHost,
        task,
        channel,
        completion,
        relation,
        env,
        harness: resolvedHarness,
        model: resolvedModel,
        runtimeProfile: effectiveProfile,
        projectPath: targetProjectPath,
        currentDirectory: resolvedCurrentDirectory,
        placement,
        executionMode: resolvedExecutionMode,
        workload: inputWorkload,
        sandbox: resolvedSandbox,
        workspace,
        outcomeUncertain,
        explicitRequestId: Boolean(requestId?.trim()),
      });
      let transientFallbackTrigger: unknown = null;
      let outcomeUncertain = false;
      if (!structuredContent) {
        const askCommand: ScoutAskCommand = {
          requestId: effectiveRequestId,
          task,
          ...(taskImage ? { image: taskImage } : {}),
          ...(taskDecision?.images.length ? { decisionImages: taskDecision.images } : {}),
          ...(completion ? { completion } : {}),
          ...(relation ? { relation } : {}),
          senderId: resolvedSenderId,
          ...(effectiveProfile
            ? {
                runtimeProfile: effectiveProfile,
                ...(targetProjectPath ? { projectPath: targetProjectPath } : {}),
              }
            : targetProjectPath
            ? { projectPath: targetProjectPath }
            : { to: targetTo ?? "" }),
          body,
          ...(resolvedHarness ? { harness: resolvedHarness } : {}),
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(resolvedReasoningEffort ? { reasoningEffort: resolvedReasoningEffort } : {}),
          ...(placement ? { placement } : {}),
          ...(resolvedExecutionMode ? { executionMode: resolvedExecutionMode } : {}),
          ...(inputWorkload ? { workload: inputWorkload } : {}),
          ...(resolvedSandbox ? { sandbox: resolvedSandbox } : {}),
          ...(effectiveRuntime ? { runtimeLiteral: effectiveRuntime } : {}),
          ...(crewResolution?.ok ? { crewRole: crewResolution.role } : {}),
          ...((effectiveRuntime || harness || model || reasoningEffort) ? {
            executionSource: {
              ...(resolvedHarness
                ? { harness: harness ? "flag" as const : "literal" as const }
                : {}),
              ...(resolvedModel
                ? { model: model ? "flag" as const : "literal" as const }
                : {}),
              ...(resolvedReasoningEffort
                ? { reasoningEffort: reasoningEffort ? "flag" as const : "literal" as const }
                : {}),
            },
          } : {}),
          ...(workspace ? { workspace } : {}),
          ...(session ? { session } : {}),
          ...(workItem ? { workItem } : {}),
          ...(labels ? { labels } : {}),
          ...(channel ? { channel } : {}),
          ...(resolveExplicitSessionId(env) ? { requesterSessionId: resolveExplicitSessionId(env)! } : {}),
          ...(resolvedReplyToSessionId ? { replyToSessionId: resolvedReplyToSessionId } : {}),
          ...(claimedSessionHarness(resolvedReplyToSessionId, env) ? { replyToSessionHarness: claimedSessionHarness(resolvedReplyToSessionId, env) } : {}),
          ...((traceparent ?? env.TRACEPARENT) ? { traceparent: traceparent ?? env.TRACEPARENT } : {}),
          replyMode: resolvedReplyMode,
          currentDirectory: resolvedCurrentDirectory,
          source: "scout-mcp",
          ...(effectiveOnHost ? { host: effectiveOnHost } : {}),
          aliasScope: aliasProject || aliasHost ? {
            ...(aliasProject ? { projectRoot: resolve(resolvedCurrentDirectory, aliasProject) } : {}),
            ...(aliasHost ? { nodeId: aliasHost } : {}),
          } : undefined,
        };
        const resolveReconcileRequesterId = () => resolveEffectiveAskRequesterId(deps.resolveBrokerUrl(), askCommand);
        const reconcileReceipt = deps.reconcileRequestReceipt
          ? () => deps.reconcileRequestReceipt!(effectiveRequestId, resolveReconcileRequesterId())
          : deps.scoutAskHandler === defaultScoutAskHandler
            ? () => recoverScoutAskRequestReceipt(deps.resolveBrokerUrl(), {
                requestId: effectiveRequestId,
                requesterId: resolveReconcileRequesterId(),
              })
            : undefined;
        const outcome = await askRuntimeWithRetry({
          ask: () => deps.scoutAskHandler(askCommand),
          baseUrl: () => deps.resolveBrokerUrl(),
          canRetry: (error) => canRetryLocalAsk(askContextFor(error)),
          reconcileReceipt,
          retry: deps.runtimeRetry,
        });
        structuredContent = outcome.receipt;
        askDispatchError = outcome.failure;
        transientFallbackTrigger = outcome.trigger;
        outcomeUncertain = outcome.outcomeUncertain;
      }

      if (transientFallbackTrigger) {
        const fallbackPlan = resolveDirectHarnessFallbackPlan(askContextFor(transientFallbackTrigger, outcomeUncertain));
        if (fallbackPlan) {
          const fallback = await executeDirectHarnessFallback({
            plan: fallbackPlan,
            prompt: body,
            requestId: effectiveRequestId,
            requesterId: resolvedSenderId,
            env,
            runner: deps.directFallbackRunner,
            // An ask that never went to the real runtime must not be recorded there.
            report: deps.reportFallbackRun ?? (deps.scoutAskHandler === defaultScoutAskHandler
              ? (run) => reportFallbackRun(deps.resolveBrokerUrl(), run) : undefined),
          });
          structuredContent = {
            ok: fallback.ok,
            state: fallback.ok ? "completed" : "failed",
            ids: fallback.recorded ? {
              targetAgentId: fallback.recorded.targetAgentId,
              invocationId: fallback.recorded.invocationId,
              flightId: fallback.recorded.flightId,
              conversationId: fallback.recorded.conversationId,
              messageId: fallback.recorded.messageId,
            } : {},
            delivery: "inline",
            mode: fallback.mode,
            fallbackReason: fallback.fallbackReason,
            reply: fallback.reply,
            stdout: fallback.stdout,
            stderr: fallback.stderr,
            ...(fallback.exitCode !== null ? { exitCode: fallback.exitCode } : {}),
            harness: fallback.harness,
            ...(fallback.model ? { model: fallback.model } : {}),
            projectPath: fallback.projectPath,
            ...(fallback.nativeSessionId ? { nativeSessionId: fallback.nativeSessionId } : {}),
            ...(fallback.receiptPath ? { receiptPath: fallback.receiptPath } : {}),
            ...(!fallback.ok
              ? {
                  errorOrigin: "target_harness" as const,
                  retryable: false,
                  error: {
                    code: "flight_failed" as const,
                    message: fallback.error ?? formatTargetHarnessError(fallback.stderr, fallback.harness),
                    errorOrigin: "target_harness" as const,
                    retryable: false,
                  },
                }
              : {}),
          };
        } else if (askDispatchError) {
          if (outcomeUncertain) {
            const detail = askDispatchError instanceof Error ? askDispatchError.message : String(askDispatchError);
            throw new BrokerTransientError(
              `Ask outcome is uncertain for requestId ${effectiveRequestId} after transport disconnect; reuse requestId "${effectiveRequestId}" on retry or call wait with "${effectiveRequestId}" once the runtime is back. (${detail})`,
              { baseUrl: deps.resolveBrokerUrl(), reason: "unreachable", cause: askDispatchError },
            );
          }
          if (isBrokerTransientFailure(askDispatchError) && !(askDispatchError instanceof BrokerTransientError)) {
            const detail = askDispatchError instanceof Error ? askDispatchError.message : String(askDispatchError);
            throw new BrokerTransientError(
              `Broker temporarily unavailable at ${deps.resolveBrokerUrl()} (retryable: runtime may be starting or restarting — retry in a few seconds): ${detail}`,
              { baseUrl: deps.resolveBrokerUrl(), reason: "unreachable", cause: askDispatchError },
            );
          }
          throw askDispatchError;
        }
      }
      if (!structuredContent) {
        throw new Error("Ask did not produce a receipt.");
      }
      if (contextSplice) {
        structuredContent = {
          ...structuredContent,
          contextSplice: contextSplice.summary,
        };
      }

      return presentAskReceipt(structuredContent, { resolvedReplyMode, timeoutSeconds, resolvedCurrentDirectory, resolvedSenderId,
        targetLabel: targetTo ?? targetProjectPath, targetSession, swarmId: resolveAskSwarmId({ workItem, labels, relation }) });
    };

  async function presentAskReceipt(structuredContent: ScoutAskReceipt, context: {
    resolvedReplyMode: "notify" | "inline" | "none"; timeoutSeconds?: number; resolvedCurrentDirectory: string;
    resolvedSenderId: string; targetLabel?: string; targetSession?: string; followUrl?: string; swarmId?: string | null;
  }) {
    const { resolvedReplyMode, timeoutSeconds, resolvedCurrentDirectory, resolvedSenderId, targetSession } = context;
    let observedFlight: ScoutFlightRecord | null = null;
    if (structuredContent.ok && resolvedReplyMode === "inline" && structuredContent.ids.flightId) {
      const inlineResult = await waitInlineForAskReceipt({
        receipt: structuredContent,
        brokerUrl: deps.resolveBrokerUrl(),
        timeoutSeconds,
        waitForFlight: deps.waitForFlight,
        getFlight: deps.getFlight,
      });
      structuredContent = inlineResult.receipt;
      observedFlight = inlineResult.flight;
    } else if (
      structuredContent.ok && resolvedReplyMode === "notify"
      && areMcpReplyNotificationsEnabled(env)
      && structuredContent.ids.flightId
    ) {
      // Queued dispatches materialize their flight after the receipt
      // returns, so schedule by flight id and let the scheduler's wait
      // absorb materialization instead of gating on an immediate fetch.
      const flight = await deps.getFlight(
        deps.resolveBrokerUrl(),
        structuredContent.ids.flightId,
      ).catch(() => null);
      const followArtifacts = buildScoutFollowArtifacts(
        {
          flight,
          workId: structuredContent.ids.workId,
          workPageUnavailable: structuredContent.workPageUnavailable,
          flightId: structuredContent.ids.flightId,
          invocationId: structuredContent.ids.invocationId,
          conversationId: structuredContent.ids.conversationId ?? null,
          workItem: null,
          targetAgentId: structuredContent.ids.targetAgentId ?? flight?.targetAgentId ?? null,
          swarmId: context.swarmId ?? null,
        },
        env, context.followUrl,
      );
      scheduleScoutReplyNotification({
        server,
        deps,
        brokerUrl: deps.resolveBrokerUrl(),
        flight: flight ?? { id: structuredContent.ids.flightId },
        context: {
          currentDirectory: resolvedCurrentDirectory,
          senderId: resolvedSenderId,
          targetAgentId: structuredContent.ids.targetAgentId ?? flight?.targetAgentId ?? null,
          targetLabel: context.targetLabel ?? null,
          conversationId: structuredContent.ids.conversationId ?? null,
          messageId: structuredContent.ids.messageId ?? null,
          bindingRef: structuredContent.ids.bindingRef ? `ref:${structuredContent.ids.bindingRef}` : null,
          flightId: structuredContent.ids.flightId,
          workItem: null,
          workId: structuredContent.ids.workId ?? null,
          workUrl: followArtifacts.links.work,
          ids: followArtifacts.ids,
          links: followArtifacts.links,
          followUrl: followArtifacts.followUrl,
        },
      });
      structuredContent = {
        ...structuredContent,
        delivery: "mcp_notification" as const,
        notification: {
          method: "notifications/scout/reply" as const,
          status: "scheduled" as const,
        },
      };
    }
    if (structuredContent.ok && !structuredContent.delivery) {
      structuredContent = {
        ...structuredContent,
        delivery: resolvedReplyMode === "inline"
          ? "inline"
          : "none",
        ...(resolvedReplyMode === "notify"
          ? {
              notification: {
                method: "notifications/scout/reply" as const,
                status: "not_scheduled" as const,
              },
            }
          : {}),
      };
    }

    const followArtifacts = buildScoutFollowArtifacts({
      flight: observedFlight,
      flightId: structuredContent.ids.flightId,
      invocationId: structuredContent.ids.invocationId,
      workId: structuredContent.ids.workId,
      workPageUnavailable: structuredContent.workPageUnavailable,
      workItem: null,
      conversationId: structuredContent.ids.conversationId ?? null,
      targetAgentId: structuredContent.ids.targetAgentId ?? null,
      targetSessionId: targetSession ?? null,
      swarmId: context.swarmId ?? null,
    }, env, context.followUrl);
    if (!structuredContent.ok || structuredContent.error || structuredContent.wait?.status === "terminal_failure" || structuredContent.wait?.status === "transport_error") {
      const classified = classifyAskReceiptErrorOrigin(structuredContent.error?.code, structuredContent.wait?.status);
      const errorOrigin = structuredContent.errorOrigin ?? structuredContent.error?.errorOrigin ?? classified.errorOrigin;
      const retryable = structuredContent.retryable ?? structuredContent.error?.retryable ?? classified.retryable;
      structuredContent = {
        ...structuredContent,
        errorOrigin,
        retryable,
        ...(structuredContent.error
          ? {
              error: {
                ...structuredContent.error,
                errorOrigin: structuredContent.error.errorOrigin ?? errorOrigin,
                retryable: structuredContent.error.retryable ?? retryable,
              },
            }
          : {}),
      };
    }

    const reactiveWait = structuredContent.ok
      && structuredContent.ids.flightId
      && structuredContent.state !== "completed"
      && structuredContent.wait?.status !== "completed"
      && structuredContent.wait?.status !== "terminal_failure"
      ? buildReactiveWaitGuidance(structuredContent.ids.flightId)
      : undefined;
    return {
      content: createPlainTextContent(
        renderMcpAskPrimitiveSummary(structuredContent) + (context.followUrl ? ` Follow the task: ${context.followUrl}${renderSwarmLinkText(followArtifacts.links)}` : renderFollowLinkText(followArtifacts)),
      ),
      structuredContent: {
        ...structuredContent,
        ...(reactiveWait ? reactiveWait : {}),
        links: followArtifacts.links,
        followUrl: followArtifacts.followUrl,
      },
    };
  }

  server.registerTool("ask", askConfig, handleAsk);

  server.registerTool("skill_list", {
    title: "List Scout skills", description: "List registered Scout skills, descriptions and real paths on the selected host. Set all for a read-only inventory that includes unregistered harness skills.",
    inputSchema: z.object({ all: z.boolean().optional(), on: askConfig.inputSchema.shape.on }).strict(), annotations: { readOnlyHint: true, destructiveHint: false },
  }, async ({ all, on }) => {
    const { skills } = await skillClient(deps.resolveBrokerUrl()).list({ all, host: on });
    return { content: createPlainTextContent(JSON.stringify(skills)), structuredContent: { skills } };
  });
  server.registerTool("skill_run", {
    title: "Run a Scout skill", description: "Ask an agent to use a skill on the target machine with this brief. Returns the receipt and follow link.",
    inputSchema: z.object({ name: z.string().min(1), brief: z.string().trim().min(1),
      projectPath: projectPathInputSchema, harness: askConfig.inputSchema.shape.harness,
      on: askConfig.inputSchema.shape.on, requestId: askConfig.inputSchema.shape.requestId }).strict(),
    outputSchema: askReceiptSchema,
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
  }, async ({ name, brief, projectPath, harness, on, requestId }) => {
    const resolvedCurrentDirectory = options.defaultCurrentDirectory;
    const resolvedSenderId = await resolveMcpSenderId(deps, undefined, resolvedCurrentDirectory, env);
    const replyToSessionId = resolveMcpReplyToSessionId(undefined, env);
    const result = await skillClient(deps.resolveBrokerUrl()).run({
      name, brief, target: { project: projectPath, harness, host: on }, currentDirectory: resolvedCurrentDirectory,
      requestId: requestId ?? `ask-${randomUUID()}`, senderId: resolvedSenderId, replyToSessionId,
      replyToSessionHarness: claimedSessionHarness(replyToSessionId, env), source: "scout-mcp",
    });
    return presentAskReceipt(skillAskReceipt(result), { resolvedReplyMode: "notify", resolvedCurrentDirectory,
      resolvedSenderId, targetLabel: result.receipt.targetLabel, followUrl: result.followUrl });
  });

  if (env.OPENSCOUT_EXPOSE_DEPRECATED_INVOCATIONS_ASK === "1") {
  server.registerTool(
    "invocations_ask",
    {
      title: "Deprecated Scout Invocation Ask",
      description:
        "DEPRECATED compatibility surface. Do not use this as an agent front door; use ask to talk to the broker. Agent/card targets create fresh sessions; only targetSessionId continues exact prior context. Ask creates broker invocation and flight records as side effects, then use flight_get or wait to observe those records. This tool is hidden unless OPENSCOUT_EXPOSE_DEPRECATED_INVOCATIONS_ASK=1 is set for an older client.",
      inputSchema: z
        .object({
          body: z.string().min(1),
          currentDirectory: z.string().optional(),
          senderId: z.string().optional(),
          targetSessionId: targetSessionIdInputSchema,
          targetAgentId: targetAgentIdInputSchema,
          targetLabel: targetLabelInputSchema,
          replyToSessionId: z
            .string()
            .describe(
              "Optional requester session that should receive the eventual reply. When omitted, uses the current native Codex or Claude session id when available.",
            )
            .optional(),
          labels: z.array(z.string()).optional(),
          workItem: workItemInputSchema.optional(),
          channel: z.string().optional(),
          shouldSpeak: z.boolean().optional(),
          awaitReply: z
            .boolean()
            .describe("Compatibility alias for replyMode='inline'.")
            .optional(),
          replyMode: z
            .enum(REPLY_MODE_VALUES)
            .describe(
              "Reply delivery mode (default 'notify'): 'inline' returns a quick acknowledgement or immediate completion, 'notify' returns durable ids and emits notifications/scout/reply when OPENSCOUT_MCP_ENABLE_NOTIFICATIONS=1 (always on for the hosted bridge), and 'none' returns durable ids only. Inline acknowledgement waits use timeoutSeconds only as a caller wait budget.",
            )
            .optional(),
          timeoutSeconds: z
            .number()
            .int()
            .min(1)
            .max(MAX_INLINE_ASK_TIMEOUT_SECONDS)
            .optional()
            .describe(`Caller wait budget in seconds for inline waits only (default ${DEFAULT_INLINE_ASK_TIMEOUT_SECONDS}, max ${MAX_INLINE_ASK_TIMEOUT_SECONDS}); it never cancels or fails the broker ask.`),
        })
        .refine(
          (value) =>
            Boolean(value.targetSessionId?.trim() || value.targetAgentId?.trim() || value.targetLabel?.trim()),
          {
            message: "Provide targetSessionId, targetAgentId, or targetLabel.",
            path: ["targetSessionId"],
          },
        ),
      outputSchema: askResultSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: createToolUiMeta({
        targetSessionId: createAgentPickerFieldMeta({
          selection: "single",
          valueField: "sessionId",
        }),
        targetAgentId: createAgentPickerFieldMeta({
          selection: "single",
          valueField: "agentId",
        }),
        targetLabel: createAgentPickerFieldMeta({
          selection: "single",
          valueField: "label",
          resolveTool: "agent_resolve",
        }),
      }),
    },
    async ({
      body,
      currentDirectory,
      senderId,
      targetSessionId,
      targetAgentId,
      targetLabel,
      replyToSessionId,
      labels,
      workItem,
      channel,
      shouldSpeak,
      awaitReply,
      replyMode,
      timeoutSeconds,
    }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const resolvedSenderId = await resolveMcpSenderId(
        deps,
        senderId,
        resolvedCurrentDirectory,
        env,
      );
      const resolvedReplyMode = resolveAskReplyMode({ awaitReply, replyMode });
      const shouldAwait = resolvedReplyMode === "inline";
      const replyNotificationsEnabled = areMcpReplyNotificationsEnabled(env);
      const resolvedReplyToSessionId = resolveMcpReplyToSessionId(
        replyToSessionId,
        env,
      );

      if (targetSessionId?.trim()) {
        const trimmedTargetSessionId = targetSessionId.trim();
        const result = await deps.askSessionById({
          senderId: resolvedSenderId,
          targetSessionId: trimmedTargetSessionId,
          body,
          workItem,
          channel,
          shouldSpeak,
          labels,
          replyToSessionId: resolvedReplyToSessionId,
          ...(claimedSessionHarness(resolvedReplyToSessionId, env) ? { replyToSessionHarness: claimedSessionHarness(resolvedReplyToSessionId, env) } : {}),
          ...(env.TRACEPARENT ? { traceparent: env.TRACEPARENT } : {}),
          replyMode: resolvedReplyMode,
          currentDirectory: resolvedCurrentDirectory,
          source: "scout-mcp",
        });
        const waitResult = shouldAwait
          ? await waitForFlightForMcp({
              deps,
              brokerUrl: deps.resolveBrokerUrl(),
              flight: result.flight ?? null,
              timeoutSeconds,
            })
          : { flight: null, waitStatus: "not_requested" as const };
        const completedFlight = waitResult.flight;
        const trackedWorkItem = result.workItem ?? null;
        const notificationScheduled =
          resolvedReplyMode === "notify"
          && replyNotificationsEnabled
          && Boolean(result.flight);
        const followArtifacts = buildScoutFollowArtifacts(
          {
            flight: completedFlight ?? result.flight ?? null,
            conversationId: result.conversationId ?? null,
            workItem: trackedWorkItem,
            targetSessionId: trimmedTargetSessionId,
            targetAgentId: result.flight?.targetAgentId ?? null,
          },
          env,
        );
        if (notificationScheduled && result.flight) {
          scheduleScoutReplyNotification({
            server,
            deps,
            brokerUrl: deps.resolveBrokerUrl(),
            flight: result.flight,
            context: {
              currentDirectory: resolvedCurrentDirectory,
              senderId: resolvedSenderId,
              targetAgentId: result.flight.targetAgentId ?? null,
              targetLabel: null,
              conversationId: result.conversationId ?? null,
              messageId: result.messageId ?? null,
              flightId: result.flight.id,
              workItem: trackedWorkItem,
              workId: trackedWorkItem?.id ?? null,
              workUrl: workUrlFor(trackedWorkItem, env),
              ids: followArtifacts.ids,
              links: followArtifacts.links,
              followUrl: followArtifacts.followUrl,
            },
          });
        }
        const unresolvedTargetId = result.unresolvedTargetId ?? null;
        const structuredContent = {
          currentDirectory: resolvedCurrentDirectory,
          senderId: resolvedSenderId,
          targetAgentId: result.flight?.targetAgentId ?? null,
          targetSessionId: trimmedTargetSessionId,
          targetLabel: null,
          replyToSessionId: resolvedReplyToSessionId ?? null,
          usedBroker: result.usedBroker,
          awaited: shouldAwait,
          waitStatus: waitResult.waitStatus,
          replyMode: resolvedReplyMode,
          delivery: notificationScheduled
            ? "mcp_notification" as const
            : shouldAwait
              ? "inline" as const
              : "none" as const,
          notification: resolvedReplyMode === "notify"
            ? {
                method: "notifications/scout/reply" as const,
                status: notificationScheduled ? "scheduled" as const : "not_scheduled" as const,
              }
            : null,
          conversationId: result.conversationId ?? null,
          messageId: result.messageId ?? null,
          flight: completedFlight ?? result.flight ?? null,
          flightId: completedFlight?.id ?? result.flight?.id ?? null,
          output:
            waitResult.waitStatus === "completed" || waitResult.waitStatus === "terminal"
              ? completedFlight?.output ?? completedFlight?.summary ?? null
              : null,
          unresolvedTargetId,
          unresolvedTargetLabel: null,
          workItem: trackedWorkItem,
          workId: trackedWorkItem?.id ?? null,
          workUrl: workUrlFor(trackedWorkItem, env),
          ids: followArtifacts.ids,
          links: followArtifacts.links,
          followUrl: followArtifacts.followUrl,
          targetDiagnostic:
            result.targetDiagnostic ??
            buildExactTargetIdsDiagnostic(unresolvedTargetId ? [unresolvedTargetId] : []),
          startSuggestion: null,
        };
        return {
          content: createPlainTextContent(
            renderMcpAskSummary(structuredContent),
          ),
          structuredContent,
        };
      }

      if (targetAgentId?.trim()) {
        const result = await deps.askAgentById({
          senderId: resolvedSenderId,
          targetAgentId: targetAgentId.trim(),
          body,
          workItem,
          channel,
          shouldSpeak,
          labels,
          replyToSessionId: resolvedReplyToSessionId,
          ...(claimedSessionHarness(resolvedReplyToSessionId, env) ? { replyToSessionHarness: claimedSessionHarness(resolvedReplyToSessionId, env) } : {}),
          ...(env.TRACEPARENT ? { traceparent: env.TRACEPARENT } : {}),
          replyMode: resolvedReplyMode,
          currentDirectory: resolvedCurrentDirectory,
          source: "scout-mcp",
        });
        const waitResult = shouldAwait
          ? await waitForFlightForMcp({
              deps,
              brokerUrl: deps.resolveBrokerUrl(),
              flight: result.flight ?? null,
              timeoutSeconds,
            })
          : { flight: null, waitStatus: "not_requested" as const };
        const completedFlight = waitResult.flight;
        const trackedWorkItem = result.workItem ?? null;
        const notificationScheduled =
          resolvedReplyMode === "notify"
          && replyNotificationsEnabled
          && Boolean(result.flight);
        const followArtifacts = buildScoutFollowArtifacts(
          {
            flight: completedFlight ?? result.flight ?? null,
            conversationId: result.conversationId ?? null,
            workItem: trackedWorkItem,
            targetAgentId: targetAgentId.trim(),
          },
          env,
        );
        if (notificationScheduled && result.flight) {
          scheduleScoutReplyNotification({
            server,
            deps,
            brokerUrl: deps.resolveBrokerUrl(),
            flight: result.flight,
            context: {
              currentDirectory: resolvedCurrentDirectory,
              senderId: resolvedSenderId,
              targetAgentId: targetAgentId.trim(),
              targetLabel: null,
              conversationId: result.conversationId ?? null,
              messageId: result.messageId ?? null,
              flightId: result.flight.id,
              workItem: trackedWorkItem,
              workId: trackedWorkItem?.id ?? null,
              workUrl: workUrlFor(trackedWorkItem, env),
              ids: followArtifacts.ids,
              links: followArtifacts.links,
              followUrl: followArtifacts.followUrl,
            },
          });
        }
        const unresolvedTargetId = result.unresolvedTargetId ?? null;
        const structuredContent = {
          currentDirectory: resolvedCurrentDirectory,
          senderId: resolvedSenderId,
          targetAgentId: targetAgentId.trim(),
          targetSessionId: null,
          targetLabel: null,
          replyToSessionId: resolvedReplyToSessionId ?? null,
          usedBroker: result.usedBroker,
          awaited: shouldAwait,
          waitStatus: waitResult.waitStatus,
          replyMode: resolvedReplyMode,
          delivery: notificationScheduled
            ? "mcp_notification" as const
            : shouldAwait
              ? "inline" as const
              : "none" as const,
          notification: resolvedReplyMode === "notify"
            ? {
                method: "notifications/scout/reply" as const,
                status: notificationScheduled ? "scheduled" as const : "not_scheduled" as const,
              }
            : null,
          conversationId: result.conversationId ?? null,
          messageId: result.messageId ?? null,
          flight: completedFlight ?? result.flight ?? null,
          flightId: completedFlight?.id ?? result.flight?.id ?? null,
          output:
            waitResult.waitStatus === "completed" || waitResult.waitStatus === "terminal"
              ? completedFlight?.output ?? completedFlight?.summary ?? null
              : null,
          unresolvedTargetId,
          unresolvedTargetLabel: null,
          workItem: trackedWorkItem,
          workId: trackedWorkItem?.id ?? null,
          workUrl: workUrlFor(trackedWorkItem, env),
          ids: followArtifacts.ids,
          links: followArtifacts.links,
          followUrl: followArtifacts.followUrl,
          targetDiagnostic:
            result.targetDiagnostic ??
            buildExactTargetIdsDiagnostic(unresolvedTargetId ? [unresolvedTargetId] : []),
          startSuggestion: null,
        };
        return {
          content: createPlainTextContent(
            renderMcpAskSummary(structuredContent),
          ),
          structuredContent,
        };
      }

      const targetCheck = await diagnosePreciseTargetLabel({
        deps,
        targetLabel,
        currentDirectory: resolvedCurrentDirectory,
      });
      if (targetCheck.blocked) {
        const structuredContent = {
          currentDirectory: resolvedCurrentDirectory,
          senderId: resolvedSenderId,
          targetAgentId: null,
          targetSessionId: null,
          targetLabel: targetLabel!.trim(),
          replyToSessionId: resolvedReplyToSessionId ?? null,
          usedBroker: true,
          awaited: shouldAwait,
          waitStatus: "not_requested" as const,
          replyMode: resolvedReplyMode,
          delivery: "none" as const,
          notification: null,
          conversationId: null,
          messageId: null,
          flight: null,
          flightId: null,
          output: null,
          unresolvedTargetId: null,
          unresolvedTargetLabel: targetLabel!.trim(),
          workItem: null,
          workId: null,
          workUrl: null,
          targetDiagnostic: targetCheck.diagnostic,
          startSuggestion: targetCheck.startSuggestion,
        };
        return {
          content: createPlainTextContent(
            renderMcpAskSummary(structuredContent),
          ),
          structuredContent,
        };
      }

      const result = await deps.askQuestion({
        senderId: resolvedSenderId,
        targetLabel: targetLabel!.trim(),
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId: resolvedReplyToSessionId,
        ...(claimedSessionHarness(resolvedReplyToSessionId, env) ? { replyToSessionHarness: claimedSessionHarness(resolvedReplyToSessionId, env) } : {}),
        ...(env.TRACEPARENT ? { traceparent: env.TRACEPARENT } : {}),
        replyMode: resolvedReplyMode,
        currentDirectory: resolvedCurrentDirectory,
        source: "scout-mcp",
      });
      const waitResult = shouldAwait
        ? await waitForFlightForMcp({
            deps,
            brokerUrl: deps.resolveBrokerUrl(),
            flight: result.flight ?? null,
            timeoutSeconds,
          })
        : { flight: null, waitStatus: "not_requested" as const };
      const completedFlight = waitResult.flight;
      const trackedWorkItem = result.workItem ?? null;
      const notificationScheduled =
        resolvedReplyMode === "notify"
        && replyNotificationsEnabled
        && Boolean(result.flight);
      const followArtifacts = buildScoutFollowArtifacts(
        {
          flight: completedFlight ?? result.flight ?? null,
          conversationId: result.conversationId ?? null,
          workItem: trackedWorkItem,
          targetAgentId: result.flight?.targetAgentId ?? null,
        },
        env,
      );
      if (notificationScheduled && result.flight) {
        scheduleScoutReplyNotification({
          server,
          deps,
          brokerUrl: deps.resolveBrokerUrl(),
          flight: result.flight,
          context: {
            currentDirectory: resolvedCurrentDirectory,
            senderId: resolvedSenderId,
            targetAgentId: result.flight.targetAgentId ?? null,
            targetLabel: targetLabel!.trim(),
            conversationId: result.conversationId ?? null,
            messageId: result.messageId ?? null,
            bindingRef: result.bindingRef ? `ref:${result.bindingRef}` : null,
            flightId: result.flight.id,
            workItem: trackedWorkItem,
            workId: trackedWorkItem?.id ?? null,
            workUrl: workUrlFor(trackedWorkItem, env),
            ids: followArtifacts.ids,
            links: followArtifacts.links,
            followUrl: followArtifacts.followUrl,
          },
        });
      }
      const startSuggestion = result.unresolvedTarget
        ? await buildStartSuggestionForTarget(
            result.unresolvedTarget,
            resolvedCurrentDirectory,
          )
        : null;
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        senderId: resolvedSenderId,
        targetAgentId: result.flight?.targetAgentId ?? null,
        targetSessionId: null,
        targetLabel: targetLabel!.trim(),
        replyToSessionId: resolvedReplyToSessionId ?? null,
        usedBroker: result.usedBroker,
        awaited: shouldAwait,
        waitStatus: waitResult.waitStatus,
        replyMode: resolvedReplyMode,
        delivery: notificationScheduled
          ? "mcp_notification" as const
          : shouldAwait
            ? "inline" as const
            : "none" as const,
        notification: resolvedReplyMode === "notify"
          ? {
              method: "notifications/scout/reply" as const,
              status: notificationScheduled ? "scheduled" as const : "not_scheduled" as const,
            }
          : null,
        conversationId: result.conversationId ?? null,
        messageId: result.messageId ?? null,
        bindingRef: result.bindingRef ? `ref:${result.bindingRef}` : null,
        flight: completedFlight ?? result.flight ?? null,
        flightId: completedFlight?.id ?? result.flight?.id ?? null,
        output:
          waitResult.waitStatus === "completed" || waitResult.waitStatus === "terminal"
            ? completedFlight?.output ?? completedFlight?.summary ?? null
            : null,
        unresolvedTargetId: null,
        unresolvedTargetLabel: result.unresolvedTarget ?? null,
        workItem: trackedWorkItem,
        workId: trackedWorkItem?.id ?? null,
        workUrl: workUrlFor(trackedWorkItem, env),
        ids: followArtifacts.ids,
        links: followArtifacts.links,
        followUrl: followArtifacts.followUrl,
        targetDiagnostic: result.targetDiagnostic ?? null,
        startSuggestion,
      };
      return {
        content: createPlainTextContent(
          renderMcpAskSummary(structuredContent),
        ),
        structuredContent,
      };
    },
  );
  }

  server.registerTool(
    "work_start",
    {
      title: "Start Multi-Agent Scout Work",
      description:
        "Start multi-agent Scout work (panel, relay, bakeoff, pool, or sweep). Returns workId and Follow URL; pass dryRun=true to preview resolved workers.",
      inputSchema: z.object({
        brief: z.string().min(1).describe("Task brief."),
        title: z.string().min(1).optional().describe("Concise title."),
        mode: z.enum(WORK_PLAN_MODES).optional().describe("panel (default) | relay | bakeoff | pool | sweep."),
        workers: z.array(z.string().min(1)).optional().describe("Worker specs (roles, harnesses, profiles, RuntimeSpecs, or @host)."),
        synthesize: z.union([z.string().min(1), z.literal(false)]).optional().describe("Synthesizer/judge target, or false to disable."),
        items: z.array(z.string().min(1)).optional().describe("Work items (pool mode)."),
        concurrency: z.number().int().min(1).optional().describe("Max concurrent items (pool mode)."),
        worktrees: z.boolean().optional().describe("Isolate contenders in git worktrees (default true for bakeoff)."),
        projectPath: z.string().min(1).optional().describe("Project root (default cwd)."),
        representativePage: z.string().min(1).optional().describe("Representative route (sweep mode)."),
        pages: z.array(z.string().min(1)).optional().describe("Routes (sweep mode)."),
        lifecycle: z.string().min(1).optional().describe("Lifecycle preset id."),
        channel: z.string().min(1).optional(),
        role: z.string().min(1).optional(),
        lead: z.string().min(1).optional(),
        requestId: z.string().min(1).max(256).optional().describe("Idempotency key."),
        dryRun: z.boolean().optional().describe("Preview plan without dispatching."),
        currentDirectory: z.string().optional(),
      }).strict(),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_FLIGHT_TAIL_TOOL_META,
    },
    async (input) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        input.currentDirectory,
        options.defaultCurrentDirectory,
      );
      const brokerUrl = deps.resolveBrokerUrl();
      const spec: WorkPlanSpec = {
        brief: input.brief.trim(),
        projectPath: input.projectPath?.trim() || resolvedCurrentDirectory,
        ...(input.title ? { title: input.title } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.workers?.length ? { workers: input.workers } : {}),
        ...(input.synthesize !== undefined ? { synthesize: input.synthesize } : {}),
        ...(input.items?.length ? { items: input.items } : {}),
        ...(input.concurrency !== undefined ? { concurrency: input.concurrency } : {}),
        ...(input.worktrees !== undefined ? { worktrees: input.worktrees } : {}),
        ...(input.representativePage ? { representativePage: input.representativePage } : {}),
        ...(input.pages?.length ? { pages: input.pages } : {}),
        ...(input.lifecycle ? { lifecycle: input.lifecycle } : {}),
        ...(input.channel ? { channel: input.channel } : {}),
        ...(input.role ? { role: input.role } : {}),
        ...(input.lead ? { lead: input.lead } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.dryRun ? { dryRun: true } : {}),
        requesterId: await resolveMcpSenderId(deps, undefined, resolvedCurrentDirectory, env),
      };
      const result = deps.startWorkPlan
        ? await deps.startWorkPlan(brokerUrl, spec)
        : await requestScoutBrokerJson<WorkStartResponse>(brokerUrl, "/v1/work/start", {
            method: "POST",
            body: spec,
            signal: AbortSignal.timeout(30_000),
          });
      const firstFlightId = result.workers.find((w) => w.flightId)?.flightId ?? null;
      const structuredContent = {
        ...result,
        flightId: firstFlightId,
        workUrl: result.followUrl,
      };
      const workerLines = result.workers.map((w, i) =>
        `  ${i + 1}. ${w.label}${w.flightId ? ` (${w.flightId})` : ""} — ${w.state}`,
      );
      if (result.synthesizer) {
        workerLines.push(`  -> ${result.synthesizer.label} — ${result.synthesizer.state}`);
      }
      const text = [
        `${result.dryRun ? "Dry-run plan" : "Started"} ${result.workId} (${result.mode} · ${result.topology.kind})`,
        `Follow: ${result.followUrl}`,
        ...workerLines,
      ].join("\n");
      return {
        content: [{ type: "text" as const, text }],
        structuredContent,
      };
    },
  );

  server.registerTool(
    "flight_get",
    {
      title: "Get Scout Task",
      description:
        "Fetch the current broker flight state for a previously-created Scout task. Use this with a flightId returned by ask to observe long-running work without blocking the original ask call.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        flightId: z.string().min(1),
      }),
      outputSchema: invocationLookupResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_FLIGHT_TAIL_TOOL_META,
    },
    async ({ currentDirectory, flightId }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const trimmedFlightId = flightId.trim();
      const brokerUrl = deps.resolveBrokerUrl();
      const flight = await deps.getFlight(brokerUrl, trimmedFlightId);
      const lifecycle = await loadInvocationLifecycleForFlight({
        deps,
        brokerUrl,
        flight,
      });
      const structuredContent = buildInvocationLookupContent({
        currentDirectory: resolvedCurrentDirectory,
        flightId: trimmedFlightId,
        flight,
        lifecycle,
        waitStatus: "not_requested",
        env,
      });
      return {
        content: createPlainTextContent(
          renderInvocationLookupSummary(structuredContent),
        ),
        structuredContent,
      };
    },
  );

  const invocationsWaitInputSchema = z.object({
    currentDirectory: z.string().optional(),
    flightId: z.string().min(1),
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(300)
      .default(30)
      .describe("Caller wait budget in seconds; elapsed time returns the latest state and does not cancel or fail the ask."),
  });
  async function handleInvocationsWait(
    { currentDirectory, flightId, timeoutSeconds }: z.infer<typeof invocationsWaitInputSchema>,
    extra?: {
      signal?: AbortSignal;
      _meta?: { progressToken?: string | number };
      sendNotification?: (notification: {
        method: "notifications/progress";
        params: {
          progressToken: string | number;
          progress: number;
          total?: number;
          message?: string;
        };
      }) => Promise<void>;
    },
  ) {
    const resolvedCurrentDirectory = resolveToolCurrentDirectory(
      currentDirectory,
      options.defaultCurrentDirectory,
    );
    const requestedId = flightId.trim();
    const brokerUrl = deps.resolveBrokerUrl();
    // Accept an invocation id too, or a caller/generated requestId after an
    // uncertain disconnect (resolved via requester-scoped GET /v1/request-receipts/:id).
    let requestedInvocationId = requestedId.startsWith("inv-") ? requestedId : undefined;
    let trimmedFlightId = requestedInvocationId
      ? (await deps.getFlight(brokerUrl, requestedInvocationId))?.id ?? requestedId
      : requestedId;
    if (!requestedId.startsWith("flt-") && !requestedId.startsWith("inv-")) {
      const requesterId = await resolveMcpSenderId(deps, undefined, resolvedCurrentDirectory, env);
      const requesterCandidates = resolveWaitReceiptRequesterCandidates(
        brokerUrl,
        requesterId,
        resolvedCurrentDirectory,
        env,
      );
      let lookup: Awaited<ReturnType<typeof lookupScoutAskRequestReceipt>> = { state: "absent" };
      for (const candidate of requesterCandidates) {
        lookup = await (deps.lookupRequestReceipt ?? lookupScoutAskRequestReceipt)(brokerUrl, {
          requestId: requestedId,
          requesterId: candidate,
          operation: "deliver",
        });
        if (lookup.state !== "absent") break;
      }
      if (lookup.state === "done") {
        if (lookup.invocationId) requestedInvocationId = lookup.invocationId;
        trimmedFlightId = lookup.flightId
          ?? (lookup.invocationId ? (await deps.getFlight(brokerUrl, lookup.invocationId))?.id : undefined)
          ?? trimmedFlightId;
      } else if (lookup.state === "unknown") {
        throw new Error(
          `Request receipt for ${requestedId} is still unknown on the runtime; wait for reconciliation instead of launching a replacement ask.`,
        );
      }
    }
    let flight: ScoutFlightRecord | null = null;
    let waitStatus: "completed" | "terminal" | "pending" = "pending";

    // Emit periodic MCP progress notifications (~15s) when the client supplied
    // `_meta.progressToken` so clients honoring progress keep single waits alive.
    const progressToken = extra?._meta?.progressToken;
    const sendNotification = extra?.sendNotification;
    const waitStartedAt = Date.now();
    const progressHeartbeatMs = deps.progressHeartbeatMs ?? 15_000;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    if (progressToken !== undefined && typeof sendNotification === "function" && progressHeartbeatMs > 0) {
      progressTimer = setInterval(() => {
        const elapsedSeconds = Math.max(1, Math.round((Date.now() - waitStartedAt) / 1000));
        void sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: Math.min(elapsedSeconds, timeoutSeconds),
            total: timeoutSeconds,
            message: `Waiting for flight ${trimmedFlightId} (${elapsedSeconds}s / ${timeoutSeconds}s)`,
          },
        }).catch(() => {});
      }, progressHeartbeatMs);
      progressTimer.unref?.();
    }

    try {
      flight = await deps.waitForFlight(
        brokerUrl,
        trimmedFlightId,
        {
          timeoutSeconds,
          ...(requestedInvocationId ? { invocationId: requestedInvocationId } : {}),
          ...(extra?.signal ? { signal: extra.signal } : {}),
        },
      );
      waitStatus = "completed";
    } catch (error) {
      if (error instanceof ScoutFlightWaitError && error.flight) {
        flight = error.flight;
      } else {
        const lookupId = error instanceof ScoutFlightWaitError
          ? (error.invocationId ?? error.flightId ?? trimmedFlightId)
          : trimmedFlightId;
        flight = await deps.getFlight(brokerUrl, lookupId);
      }
      if (isTerminalFlightState(flight?.state)) {
        waitStatus = "terminal";
      } else if (!isScoutFlightWaitTimeoutError(error)) {
        throw error;
      }
    } finally {
      if (progressTimer) {
        clearInterval(progressTimer);
      }
    }
    const lifecycle = await loadInvocationLifecycleForFlight({
      deps,
      brokerUrl,
      flight,
    });

    const structuredContent = buildInvocationLookupContent({
      currentDirectory: resolvedCurrentDirectory,
      flightId: flight?.id ?? trimmedFlightId,
      flight,
      lifecycle,
      waitStatus,
      env,
    });
    return {
      content: createPlainTextContent(
        renderInvocationLookupSummary(structuredContent),
      ),
      structuredContent,
    };
  }

  server.registerTool(
    "wait",
    {
      title: "Wait For Scout Task",
      description:
        "Wait briefly for a previously-created Scout task to finish, then return the latest flight state. This is a bounded follow-up wait, not the long-running ask submission path.",
      inputSchema: invocationsWaitInputSchema,
      outputSchema: invocationLookupResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: codex ? undefined : SCOUT_FLIGHT_TAIL_TOOL_META,
    },
    handleInvocationsWait,
  );

  server.registerTool(
    "label_brief",
    {
      title: "Brief Scout Label",
      description:
        "Fetch a compact, non-chatty brief for records sharing a Scout label. Labels are lightweight coordination metadata: they can mean a goal, release, milestone, incident, or any local convention without creating a lifecycle.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        label: z.string().min(1),
      }),
      outputSchema: labelBriefSchema.extend({
        currentDirectory: z.string(),
        found: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ currentDirectory, label }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const trimmedLabel = label.trim();
      const brief = await deps.readLabelBrief(trimmedLabel, deps.resolveBrokerUrl());
      if (!brief) {
        const empty = {
          currentDirectory: resolvedCurrentDirectory,
          found: false,
          label: trimmedLabel,
          generatedAt: Date.now(),
          lastActivityAt: null,
          participants: [],
          counts: {
            flights: 0,
            activeFlights: 0,
            workItems: 0,
          },
          flightsByState: {},
          activeFlights: [],
          recentFlights: [],
          workItems: [],
        };
        return {
          content: createPlainTextContent("Scout broker is not reachable; label brief is unavailable."),
          structuredContent: empty,
        };
      }
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        found: true,
        ...brief,
      };
      return {
        content: createPlainTextContent(renderMcpLabelBriefSummary(structuredContent)),
        structuredContent,
      };
    },
  );

  server.registerTool(
    "label_feed",
    {
      title: "Read Scout Label Feed",
      description:
        "Fetch a normalized firehose-style event backlog for records sharing a Scout label. Use this to see whether label-scoped work is moving without parsing harness-native session files.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        label: z.string().min(1),
        since: z.number().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
      }),
      outputSchema: labelFeedSchema.extend({
        currentDirectory: z.string(),
        found: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ currentDirectory, label, since, limit }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const trimmedLabel = label.trim();
      const feed = await deps.readLabelFeed(trimmedLabel, deps.resolveBrokerUrl(), {
        since: since ?? null,
        limit: limit ?? 80,
      });
      if (!feed) {
        const empty = {
          currentDirectory: resolvedCurrentDirectory,
          found: false,
          label: trimmedLabel,
          generatedAt: Date.now(),
          cursor: null,
          since: since ?? null,
          counts: {
            events: 0,
            messages: 0,
            invocations: 0,
            flights: 0,
            workEvents: 0,
          },
          events: [],
        };
        return {
          content: createPlainTextContent("Scout broker is not reachable; label feed is unavailable."),
          structuredContent: empty,
        };
      }
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        found: true,
        ...feed,
      };
      return {
        content: createPlainTextContent(renderMcpLabelFeedSummary(structuredContent)),
        structuredContent,
      };
    },
  );

  server.registerTool(
    "label_cancel",
    {
      title: "Cancel Scout Work by Label",
      description:
        "Cancel every unfinished task you asked for that carries a label, running or not. Each one is cancelled as ask with ref and cancel would: the worker is interrupted and the task ends cancelled. Tasks other agents asked for are left alone, even with the same label. Use labels on ask to group work you may want to stop together.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        label: z.string().trim().min(1).max(200),
        because: z.string().trim().min(1).max(2000).optional().describe("Why the work is stopped; each worker's task records it."),
      }),
      outputSchema: z.object({
        label: z.string(),
        found: z.boolean(),
        counts: z.object({ matched: z.number(), cancelled: z.number(), failed: z.number() }),
        results: z.array(z.object({
          invocationId: z.string(),
          flightId: z.string(),
          targetAgentId: z.string(),
          ok: z.boolean(),
          workerInterrupted: z.boolean().optional(),
          error: z.string().optional(),
        })),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true, openWorldHint: false },
    },
    async ({ currentDirectory, senderId, label, because }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(currentDirectory, options.defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(deps, senderId, resolvedCurrentDirectory, env);
      const targets = await (deps.readLabelCancelTargets ?? readScoutLabelCancelTargets)(label, resolvedSenderId, deps.resolveBrokerUrl());
      if (!targets) {
        return {
          content: createPlainTextContent("Scout broker is not reachable; nothing was cancelled."),
          structuredContent: { label, found: false, counts: { matched: 0, cancelled: 0, failed: 0 }, results: [] },
          isError: true,
        };
      }
      const body = because ?? `Cancelled with everything labelled ${label}.`;
      // One request id per task and reason, so a retried call is the same cancel.
      const requestKey = createHash("sha256").update(`${label}\n${body}`).digest("hex").slice(0, 12);
      const results = [];
      for (const target of targets) {
        const receipt = await deps.scoutAskHandler({
          requestId: `cancel-label-${requestKey}-${target.invocationId}`,
          task: { version: 1, ref: target.invocationId, cancel: true },
          senderId: resolvedSenderId,
          to: "",
          body,
        }).catch((error: unknown): ScoutAskReceipt => ({ ok: false, state: "failed", ids: {},
          error: { code: "task_followup_not_sent", message: error instanceof Error ? error.message : String(error) } }));
        results.push({
          invocationId: target.invocationId, flightId: target.flightId, targetAgentId: target.targetAgentId, ok: receipt.ok,
          ...(receipt.workerInterrupted !== undefined ? { workerInterrupted: receipt.workerInterrupted } : {}),
          ...(!receipt.ok ? { error: receipt.error?.message ?? "Cancel was not confirmed." } : {}),
        });
      }
      const cancelled = results.filter(result => result.ok).length;
      const failed = results.length - cancelled;
      const lines = results.length === 0
        ? [`No unfinished tasks you asked for carry the label ${label}.`]
        : [`Label ${label}: cancelled ${cancelled} of ${results.length} tasks.`,
          ...results.map(result => `- ${result.invocationId} (${result.targetAgentId}): ${result.ok ? "cancelled" : `not cancelled: ${result.error}`}`)];
      return {
        content: createPlainTextContent(lines.join("\n")),
        structuredContent: { label, found: true, counts: { matched: results.length, cancelled, failed }, results },
        ...(failed > 0 ? { isError: true } : {}),
      };
    },
  );

  server.registerTool(
    "work_update",
    {
      title: "Update Scout Work",
      description:
        "Update a durable Scout work item and append a matching collaboration event. Use this for progress, waiting, review, and done transitions instead of sending a second ad hoc status message.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        work: workItemUpdateSchema,
      }),
      outputSchema: workUpdateResultSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ currentDirectory, senderId, work }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        options.defaultCurrentDirectory,
      );
      const resolvedSenderId = await resolveMcpSenderId(
        deps,
        senderId,
        resolvedCurrentDirectory,
        env,
      );
      const sessionAddress = claimedSessionId(env);
      const workItem = await deps.updateWorkItem({
        ...work,
        actorId: resolvedSenderId,
        source: "scout-mcp",
        ...(sessionAddress ? { sessionAddress } : {}),
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        senderId: resolvedSenderId,
        usedBroker: workItem !== null,
        workItem,
        workId: workItem?.id ?? null,
        workUrl: workUrlFor(workItem, env),
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  server.registerTool("work_retry", {
    title: "Retry Failed Scout Work",
    description: "Send the original ask again to the same target in a fresh session, whatever the failure cause; the item's retryable flag is only a hint. Omit attempt for the next one. Reuse an attempt to recover its receipt after an uncertain result. Never retries automatically.",
    inputSchema: z.object({ workId: z.string(), attempt: z.number().int().positive().optional() }),
    outputSchema: z.object({ workId: z.string(), attempt: z.number(), requestId: z.string(), invocationId: z.string(), flightId: z.string() }),
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  }, async input => {
    const structuredContent = { ...await (deps.retryWorkItem ?? retryScoutWorkItem)(input) };
    return { content: createTextContent(structuredContent), structuredContent };
  });

  const workMoveResultSchema = z.object({
    senderId: z.string(),
    applied: z.boolean(),
    verdict: z.enum(["allow", "deny", "hold", "consult"]),
    from: z.string(),
    to: z.string(),
    state: z.string(),
    review: z.string(),
    reasons: z.array(z.string()),
    moveId: z.string().nullable(),
    revision: z.number().nullable(),
  });

  server.registerTool(
    "work_move",
    {
      title: "Move Scout Work",
      description:
        "Move a work item to another station of its lifecycle. The runtime runs the lifecycle's checks: allow applies the move, hold and consult record it without moving, deny explains why. Moves into stations with review criteria are applied and marked for review. Use work_lifecycle first to see the stations open to the item. Use dryRun to check without recording.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        workId: z.string(),
        to: z.string().describe("Target station id, for example doing, waiting, review, done, dropped."),
        note: z.string().optional().describe("Why. Required by some stations, for example dropping work."),
        waitingOn: z.object({
          label: z.string(),
          kind: z.enum(["actor", "work_item", "approval", "artifact", "condition"]).optional(),
          targetId: z.string().optional(),
        }).optional().describe("What the item waits on. Required for waiting stations."),
        evidence: z.array(z.object({ kind: z.string(), ref: z.string() })).optional().describe("Links that back the move, for example a PR or a test run."),
        claim: z.boolean().optional().describe("Claim the item before the checks run: you become the owner under a lease. Fails with a conflict naming the holder when someone else holds an active claim."),
        dryRun: z.boolean().optional(),
      }),
      outputSchema: workMoveResultSchema,
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ currentDirectory, senderId, workId, to, note, waitingOn, evidence, claim, dryRun }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(currentDirectory, options.defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(deps, senderId, resolvedCurrentDirectory, env);
      const sessionAddress = claim ? claimedSessionId(env) : undefined;
      const result = await (deps.moveWorkItem ?? moveScoutWorkItem)({
        workId, to, note, waitingOn, evidence, claim, dryRun, actorId: resolvedSenderId,
        ...(sessionAddress ? { sessionAddress } : {}),
      });
      const structuredContent = {
        senderId: resolvedSenderId,
        applied: result.applied,
        verdict: result.decision.verdict,
        from: result.decision.from,
        to: result.decision.to,
        state: result.decision.toState,
        review: result.decision.review,
        reasons: result.decision.reasons
          .filter((reason) => reason.outcome === "fail")
          .map((reason) => `${reason.shadow ? "shadow " : ""}${reason.effect}: ${reason.message}`),
        moveId: result.move?.id ?? null,
        revision: result.move?.revision ?? null,
      };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  registerVercelBoardPlanTool(server, {
    plan: deps.planBoardTasks ?? planScoutBoardTasks,
    resolveSwarmUrl: planningTaskId => buildScoutSwarmUrl(resolveScoutWebOrigin(env), planningTaskId),
    resolveSender: async (senderId, currentDirectory) => resolveMcpSenderId(deps, senderId, resolveToolCurrentDirectory(currentDirectory, options.defaultCurrentDirectory), env),
  });
  registerVercelBoardDispatcherTool(server, { status: readScoutBoardDispatcher, explain: explainScoutBoardDispatch });

  registerBoardTools(server, {
    ...boardReadDeps,
    claim: request => (deps.claimWorkItem ?? claimScoutWorkItem)(request, deps.resolveBrokerUrl()),
    planWorkSwarm: request => (deps.planWorkSwarm ?? planScoutWorkSwarm)(deps.resolveBrokerUrl(), request),
    checkpointWorkItem: request => (deps.checkpointWorkItem ?? checkpointScoutWorkItem)(deps.resolveBrokerUrl(), request),
    resolveSender: async (senderId, currentDirectory) => resolveMcpSenderId(deps, senderId, resolveToolCurrentDirectory(currentDirectory, options.defaultCurrentDirectory), env),
    sessionAddress: () => claimedSessionId(env),
  });

  server.registerTool(
    "work_review",
    {
      title: "Review Scout Work Move",
      description:
        "Settle a move that is pending review: confirm it, reopen it (the item goes back to where it came from), or consult (ask a person). Pass the revision you judged; if the item moved since, the review is recorded as stale and changes nothing.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        workId: z.string(),
        moveId: z.string(),
        revision: z.number().int(),
        verdict: z.enum(["confirm", "reopen", "consult"]),
        note: z.string().optional(),
      }),
      outputSchema: z.object({ senderId: z.string(), status: z.string(), station: z.string().nullable() }),
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ currentDirectory, senderId, workId, moveId, revision, verdict, note }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(currentDirectory, options.defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(deps, senderId, resolvedCurrentDirectory, env);
      const result = await (deps.reviewWorkMove ?? reviewScoutWorkMove)({ workId, moveId, revision, verdict, note, actorId: resolvedSenderId });
      const structuredContent = { senderId: resolvedSenderId, status: result.status, station: result.station ?? null };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  server.registerTool(
    "derived_read",
    {
      title: "Read Scout Derived Record",
      description:
        "Read a derived record on a work item: something made from it, such as a presentation. status is current, stale (the item changed since) or missing. currentVersion is the version to pass to derived_write.",
      inputSchema: z.object({ workId: z.string(), kind: z.string() }),
      outputSchema: z.object({ status: z.string(), currentVersion: z.string(), record: z.record(z.string(), z.unknown()).nullable() }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ workId, kind }) => {
      const result = await (deps.readDerivedRecord ?? readScoutDerivedRecord)({ workId, kind });
      const structuredContent = { status: result.status, currentVersion: result.currentVersion, record: (result.record ?? null) as Record<string, unknown> | null };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  server.registerTool(
    "derived_write",
    {
      title: "Write Scout Derived Record",
      description:
        "Write a derived record on a work item. Pass the sourceVersion you read; if the item changed since, nothing is written and the answer is stale with the current version. It never changes the item itself.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        workId: z.string(),
        kind: z.string(),
        sourceVersion: z.string(),
        body: z.unknown(),
        producerVersion: z.string().optional(),
      }),
      outputSchema: z.object({ senderId: z.string(), status: z.string(), currentVersion: z.string().nullable() }),
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ currentDirectory, senderId, workId, kind, sourceVersion, body, producerVersion }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(currentDirectory, options.defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(deps, senderId, resolvedCurrentDirectory, env);
      const result = await (deps.writeDerivedRecord ?? writeScoutDerivedRecord)({
        workId, kind, sourceVersion, body, producerId: resolvedSenderId, producerKind: "agent",
        ...(producerVersion ? { producerVersion } : {}),
      });
      const structuredContent = { senderId: resolvedSenderId, status: result.status, currentVersion: result.status === "stale" ? result.currentVersion : null };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  server.registerTool(
    "derived_pending",
    {
      title: "List Pending Scout Derived Records",
      description:
        "List open work items whose lifecycle station names a derived record they have no current version of. A producer that pulls work reads this, then calls derived_write.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(1000).optional() }),
      outputSchema: z.object({ pending: z.array(z.record(z.string(), z.unknown())) }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ limit }) => {
      const pending = await (deps.readDerivedPending ?? readScoutDerivedPending)(limit);
      const structuredContent = { pending: pending as unknown as Record<string, unknown>[] };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  server.registerTool(
    "work_lifecycle",
    {
      title: "Read Scout Work Lifecycle",
      description:
        "Read work lifecycles: their stations, the moves between them, and each station's rules and review criteria. With workId, also returns where that item sits, the stations it can move to, and its recent moves.",
      inputSchema: z.object({ workId: z.string().optional() }),
      outputSchema: z.object({
        lifecycles: z.array(z.object({
          id: z.string(), name: z.string(), version: z.number(),
          stations: z.array(z.object({ id: z.string(), name: z.string(), state: z.string(), rules: z.array(z.string()), judges: z.array(z.string()) })),
        })),
        position: z.object({
          workId: z.string(), lifecycleId: z.string(), station: z.string(), stationName: z.string(), state: z.string(),
          reviewPending: z.boolean(), revision: z.number(), next: z.array(z.object({ station: z.string(), name: z.string(), state: z.string() })),
        }).nullable(),
        moves: z.array(z.object({
          id: z.string(), from: z.string(), to: z.string(), moverId: z.string(), verdict: z.string(), review: z.string(),
          revision: z.number().nullable(), note: z.string().nullable(), at: z.number(),
        })),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ workId }) => {
      const result = await (deps.readWorkLifecycles ?? readScoutWorkLifecycles)(workId?.trim() || undefined);
      const structuredContent = {
        lifecycles: result.lifecycles.map(({ lifecycle }) => ({
          id: lifecycle.id, name: lifecycle.name, version: lifecycle.version,
          stations: lifecycle.stations.map((station) => ({
            id: station.id, name: station.name, state: station.state,
            rules: (station.rules ?? []).map((rule) => `${rule.effect}: ${rule.message}`),
            judges: (station.judges ?? []).map((judge) => judge.criterion),
          })),
        })),
        position: result.position
          ? {
              workId: result.position.workId, lifecycleId: result.position.lifecycleId, station: result.position.station,
              stationName: result.position.stationName, state: result.position.state, reviewPending: result.position.reviewPending,
              revision: result.position.revision, next: result.position.next,
            }
          : null,
        moves: (result.moves ?? []).map((move) => ({
          id: move.id, from: move.from, to: move.to, moverId: move.moverId, verdict: move.verdict, review: move.review,
          revision: move.revision ?? null, note: move.note ?? null, at: move.createdAt,
        })),
      };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  const observedSessionIdentitySchema = z.object({
    nodeId: z.string(),
    harness: z.string(),
    nativeSessionId: z.string(),
  });

  const observedSessionLinkSchema = z.object({
    kind: z.enum(["agent", "conversation", "terminal"]),
    id: z.string(),
  });

  const observedSessionActivitySchema = z.object({
    state: z.enum(["working", "waiting_for_approval", "idle", "errored", "unknown"]),
    lastActivityAt: z.number().nullable(),
    ageSeconds: z.number().nullable(),
    activeTool: z.string().nullable(),
  });

  const observedSessionSourceSchema = z.object({
    harness: z.string(),
    availability: z.enum(["not_scanned", "available", "unavailable", "unknown"]),
    processes: z.enum(["not_scanned", "available", "unavailable", "unknown"]),
  });

  const observedSessionFleetSessionSchema = z.object({
    host: z.string(),
    local: z.boolean(),
    identity: observedSessionIdentitySchema,
    links: z.array(observedSessionLinkSchema),
    handle: z.string(),
    title: z.string().nullable(),
    cwd: z.string().nullable(),
    repoName: z.string().nullable(),
    branch: z.string().nullable(),
    activity: observedSessionActivitySchema,
    goal: z.string().nullable(),
    headline: z.string().nullable(),
    files: z.array(z.string()),
    changedFileCount: z.number(),
    hasBlocker: z.boolean(),
    blockers: z.array(z.string()),
    approval: z.string().nullable(),
    parentSessionId: z.string().nullable(),
    subagentId: z.string().nullable(),
    agentNickname: z.string().nullable(),
    model: z.string().nullable().optional(),
  });

  const observedSessionFleetParentRefSchema = z.object({
    host: z.string(),
    local: z.boolean(),
    nodeId: z.string(),
    harness: z.string(),
    nativeSessionId: z.string(),
    handle: z.string(),
    state: z.enum(["working", "waiting_for_approval", "idle", "errored", "unknown", "unseen"]),
    title: z.string().nullable(),
    repoName: z.string().nullable(),
    branch: z.string().nullable(),
  });

  const observedSessionFleetFinishedGroupSchema = z.object({
    session: observedSessionFleetSessionSchema.nullable(),
    parent: observedSessionFleetParentRefSchema.nullable(),
    subagents: z.array(observedSessionFleetSessionSchema),
  });

  const observedSessionFleetCantSeeSchema = z.object({
    host: z.string(),
    nodeId: z.string(),
    local: z.boolean(),
    kind: z.enum(["unreachable", "refused", "partial", "not_scanned", "unavailable", "truncated"]),
    why: z.string(),
    missing: z.array(z.string()).optional(),
    fix: z.string(),
    fixOn: z.enum(["this machine", "that machine"]),
    then: z.string().optional(),
  });

  const observedSessionFleetMachineSummarySchema = z.object({
    host: z.string(),
    nodeId: z.string(),
    local: z.boolean(),
    status: z.enum(["ok", "partial", "unavailable"]),
    availability: z.enum(["not_scanned", "available", "unavailable", "unknown", "partial"]).nullable(),
    scannedAt: z.number().nullable(),
    returned: z.number(),
    totalMatched: z.number(),
    truncated: z.boolean(),
  });

  const observedSessionRadarSchema = z.object({
    schema: z.enum([OBSERVED_SESSION_RADAR_SCHEMA, OBSERVED_SESSION_FLEET_RADAR_SCHEMA]),
    scannedAt: z.number().nullable(),
    // Single-machine radar fields (`scout.session-radar/v1`)
    nodeId: z.string().optional(),
    availability: z.enum(["not_scanned", "available", "unavailable", "unknown", "partial"]).optional(),
    sources: z.array(observedSessionSourceSchema).optional(),
    totalMatched: z.number().optional(),
    truncated: z.boolean().optional(),
    sessions: z.array(
      z.object({
        identity: observedSessionIdentitySchema,
        links: z.array(observedSessionLinkSchema),
        title: z.string().nullable(),
        cwd: z.string().nullable(),
        repoName: z.string().nullable(),
        branch: z.string().nullable(),
        activity: observedSessionActivitySchema,
        headline: z.string().nullable(),
        changedFileCount: z.number(),
        hasBlocker: z.boolean(),
        goal: z.string().nullable().optional(),
        blockers: z.array(z.string()).optional(),
        files: z.array(z.string()).optional(),
        parentSessionId: z.string().nullable().optional(),
        subagentId: z.string().nullable().optional(),
        agentNickname: z.string().nullable().optional(),
        model: z.string().nullable().optional(),
      }),
    ).optional(),
    // Cross-machine fleet radar fields (`scout.session-fleet-radar/v1`, when `allHosts: true`)
    perMachineLimit: z.number().optional(),
    machines: z.array(observedSessionFleetMachineSummarySchema).optional(),
    waitingOnOperator: z.array(observedSessionFleetSessionSchema).optional(),
    workingNow: z.array(observedSessionFleetSessionSchema).optional(),
    recentlyFinished: z.array(observedSessionFleetFinishedGroupSchema).optional(),
    cantSee: z.array(observedSessionFleetCantSeeSchema).optional(),
  });

  const observedSessionBriefSchema = z.object({
    schema: z.literal(OBSERVED_SESSION_BRIEF_SCHEMA),
    identity: observedSessionIdentitySchema,
    links: z.array(observedSessionLinkSchema),
    title: z.string().nullable(),
    cwd: z.string().nullable(),
    model: z.string().nullable().optional(),
    activity: observedSessionActivitySchema,
    workspace: z.object({
      available: z.boolean(),
      repoRoot: z.string().nullable(),
      repoName: z.string().nullable(),
      branch: z.string().nullable(),
      headCommit: z.string().nullable(),
      dirtyFiles: z.array(z.string()),
      changedCount: z.number(),
      ahead: z.number().nullable(),
      behind: z.number().nullable(),
    }),
    goal: z.string().nullable(),
    latestIntent: z.string().nullable(),
    recentActions: z.array(
      z.object({
        kind: z.enum(["command", "file_change", "tool_call", "subagent", "other"]),
        tool: z.string(),
        target: z.string().nullable(),
        status: z.enum(["running", "completed", "failed"]),
        at: z.number().nullable(),
      }),
    ),
    touchedFiles: z.array(
      z.object({
        path: z.string(),
        state: z.enum(["read", "modified"]),
        touches: z.number(),
        lastTouchedAt: z.number().nullable(),
      }),
    ),
    blockers: z.array(z.string()),
    coverage: z.object({
      transcriptBytes: z.number(),
      headTailTruncated: z.boolean(),
      gitAvailable: z.boolean(),
      redacted: z.literal(true),
      scannedAt: z.number(),
    }),
  });

  server.registerTool(
    "session_radar",
    {
      title: "Read Live Session Radar",
      description:
        "Non-interrupting live radar of observed harness sessions on this host, another mesh host (`on`), or all hosts (`allHosts: true`). Default window: active + last 2h. Pass any returned session id to `session_peek`.",
      inputSchema: z.object({
        on: z.string().trim().min(1).max(256).optional().describe("Mesh host name/node id (mutually exclusive with allHosts)."),
        allHosts: z.boolean().optional().describe("Scan all visible mesh hosts live (mutually exclusive with on)."),
        project: z.string().trim().min(1).max(4096).optional().describe("Repo path, basename, or cross-repo touched worktree filter."),
        query: z.string().trim().min(1).max(300).optional().describe("Filter and rank by topic, file path, turn milestone, or agent/subagent attribution."),
        model: z.string().trim().min(1).max(96).optional().describe("Filter by recorded model substring (e.g. 'astra', 'opus')."),
        activeOnly: z.boolean().optional().describe("Only active or blocked sessions."),
        since: z.string().trim().min(2).max(32).optional().describe("Recency window, e.g. '30m', '2h' (default), '24h', '7d'."),
        all: z.boolean().optional().describe("Disable recency window (return historical up to limit)."),
        limit: z.number().int().min(1).max(100).optional().describe("Max sessions per host (default 25; 8 with allHosts)."),
      }),
      outputSchema: observedSessionRadarSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_RADAR_TOOL_META,
    },
    async ({ on, allHosts, project, query, model, activeOnly, since, all, limit }) => {
      if (allHosts && on !== undefined) {
        throw new Error("allHosts cannot be combined with on");
      }
      if (all && since !== undefined) {
        throw new Error("all cannot be combined with since");
      }
      const maxAgeSeconds = since !== undefined ? parseRadarSinceSeconds(since) : undefined;
      const resolvedProject = project
        ? (on || allHosts ? project.trim() : resolveRadarProjectFilter(project, options.defaultCurrentDirectory))
        : undefined;
      if (allHosts) {
        const fleet = await (deps.readSessionFleetRadar ?? ((input) => readObservedSessionFleetRadar({ env }, input)))({
          ...(resolvedProject !== undefined ? { project: resolvedProject } : {}),
          ...(query !== undefined ? { query } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(activeOnly !== undefined ? { activeOnly } : {}),
          ...(all ? { all: true } : {}),
          ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return {
          content: createPlainTextContent(renderObservedSessionFleetRadar(fleet)),
          structuredContent: fleet,
        };
      }
      const radar = await (deps.readSessionRadar ?? ((input) => readObservedSessionRadar({ env }, input)))({
        ...(on !== undefined ? { on } : {}),
        ...(resolvedProject !== undefined ? { project: resolvedProject } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(activeOnly !== undefined ? { activeOnly } : {}),
        ...(all ? { all: true } : {}),
        ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return {
        content: createPlainTextContent(renderSessionRadarText(radar)),
        structuredContent: radar,
      };
    },
  );

  server.registerTool(
    "session_peek",
    {
      title: "Peek Live Session Brief",
      description:
        "Read a bounded, redacted brief for one observed session without interrupting it (state, git footprint, goal, recent actions, blockers). Pass `ref` or exact (`nodeId`, `harness`, `nativeSessionId`).",
      inputSchema: z.object({
        on: z.string().trim().min(1).max(256).optional().describe("Mesh host name/node id (canonical refs auto-route)."),
        ref: z.string().trim().min(1).max(1024).optional().describe("Observed session id, linked agent id, or <nodeId>/<harness>/<nativeSessionId>."),
        nodeId: z.string().trim().min(1).max(1024).optional().describe("Node id for exact tuple or narrowing ref."),
        harness: z.string().trim().min(1).max(1024).optional().describe("Harness name (claude, codex, pi, etc.)."),
        nativeSessionId: z.string().min(1).max(1024).optional().describe("Exact native session id (requires nodeId + harness; exclusive with ref)."),
      }),
      outputSchema: observedSessionBriefSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_RADAR_TOOL_META,
    },
    async ({ on, ref, nodeId, harness, nativeSessionId }) => {
      const brief = await (deps.readSessionBrief ?? ((input) => readObservedSessionBrief({ env }, input)))({
        ...(on !== undefined ? { on } : {}),
        ...(ref !== undefined ? { ref } : {}),
        ...(nodeId !== undefined ? { nodeId } : {}),
        ...(harness !== undefined ? { harness } : {}),
        ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
      });
      return {
        content: createPlainTextContent(renderObservedSessionBrief(brief)),
        structuredContent: brief,
      };
    },
  );

  const providersWatchInputSchema = z.object({
    remainingBelow: z
      .number()
      .min(1)
      .max(100)
      .optional()
      .describe("Fire a one-shot guardrail when any fresh quota window on self drops to or below this percent."),
    remainingAtLeast: z.number().min(1).max(100).optional()
      .describe("Instead of remainingBelow, signal when all watched quota windows have this much fresh capacity on a provider read."),
    note: z
      .string()
      .trim()
      .min(1)
      .max(400)
      .describe("Agent-authored strategy reminder delivered when the threshold crosses."),
    ttlMinutes: z
      .number()
      .int()
      .min(5)
      .max(10_080)
      .optional()
      .describe("Watch lifetime in minutes (default 360)."),
  }).refine(w => (w.remainingBelow === undefined) !== (w.remainingAtLeast === undefined),
    "Choose one of remainingBelow or remainingAtLeast.");

  const providersInputSchema = z.object({
    on: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .optional()
      .describe("Read provider quotas and harness readiness from another mesh host (machine label or node id)."),
    allHosts: z
      .boolean()
      .optional()
      .describe("Fan out across every visible mesh host in parallel and return fleet-wide provider quotas and harness readiness."),
    role: z
      .enum(ORCHESTRATION_ROLE_IDS)
      .optional()
      .describe("Dispatch role to evaluate for stay | delegate | insufficient_evidence advice."),
    bias: z
      .enum(["capability", "balanced", "quota"])
      .optional()
      .describe("Routing bias when role is set (default balanced)."),
    watch: providersWatchInputSchema
      .optional()
      .describe("Register a durable one-shot self-scoped quota guardrail watch."),
    unwatch: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Cancel an active quota watch by id."),
    refresh: z
      .boolean()
      .optional()
      .describe("Request a fresh provider quota read before evaluating (default false)."),
  }).strict();

  async function runProvidersMcpAction(input: ProvidersActionInput) {
    const readUsage = deps.readProviderUsage ?? ((readOpts: { refresh?: boolean }) =>
      readProviderUsage(
        {
          cwd: options.defaultCurrentDirectory,
          env,
        } as Parameters<typeof readProviderUsage>[0],
        { refresh: readOpts.refresh ?? false },
      )
    );
    const onWatchFired = env.OPENSCOUT_MCP_ENABLE_NOTIFICATIONS === "1"
      ? async (payload: import("@openscout/protocol").ProviderQuotaWatchCallbackPayload) => {
        try {
          await server.server.notification({
            method: "notifications/scout/quota_watch",
            params: payload as unknown as Record<string, unknown>,
          });
        } catch {
          // Best-effort notification: triggered watches are also returned directly in tool output.
        }
      }
      : undefined;

    return executeProvidersAction(input, {
      env,
      readUsage,
      watchStorePath: deps.providerQuotaWatchStorePath,
      identity: deps.providerExecutionIdentity,
      now: deps.providerNow?.(),
      onWatchFired,
    });
  }

  server.registerTool(
    "providers",
    {
      title: "Scout Provider Quotas & Guardrails",
      description:
        "Inspect provider quota posture and peer headroom (locally, on a named mesh host via `on`, or across all mesh hosts via `allHosts: true`), ask for role-based routing advice (`stay | delegate | insufficient_evidence`), or register/cancel a one-shot self-scoped quota guardrail watch.",
      inputSchema: providersInputSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const { on: onHost, allHosts, ...localArgs } = args;
      if (onHost && allHosts) {
        throw new Error("providers accepts either `on` or `allHosts`, not both.");
      }
      if ((onHost || allHosts) && (localArgs.watch || localArgs.unwatch)) {
        throw new Error("providers quota watches are local-only; omit `on` and `allHosts` when registering or cancelling watches.");
      }
      const readLocalUsage = deps.readProviderUsage ?? ((readOpts: { refresh?: boolean }) =>
        readProviderUsage(
          {
            cwd: options.defaultCurrentDirectory,
            env,
          } as Parameters<typeof readProviderUsage>[0],
          { refresh: readOpts.refresh ?? false },
        )
      );
      if (allHosts) {
        const fleet = deps.readProviderUsageAllHosts
          ? await deps.readProviderUsageAllHosts({ refresh: Boolean(localArgs.refresh) })
          : await readProviderUsageAllHosts({
              brokerUrl: deps.resolveBrokerUrl(),
              now: deps.providerNow?.(),
              readLocalUsage: () => readLocalUsage({ refresh: Boolean(localArgs.refresh) }),
            });
        return {
          content: createPlainTextContent(renderFleetProviderUsageText(fleet)),
          structuredContent: fleet as unknown as Record<string, unknown>,
        };
      }
      if (onHost) {
        const remote = deps.readProviderUsageOnMachine
          ? await deps.readProviderUsageOnMachine(onHost, { refresh: Boolean(localArgs.refresh) })
          : await readProviderUsageOnMachine(onHost, {
              brokerUrl: deps.resolveBrokerUrl(),
              now: deps.providerNow?.(),
              readLocalUsage: () => readLocalUsage({ refresh: Boolean(localArgs.refresh) }),
            });
        const actionResult = await executeProvidersAction(localArgs, {
          remoteObservation: true,
          env,
          readUsage: async () => remote.usage,
          watchStorePath: deps.providerQuotaWatchStorePath,
          identity: deps.providerExecutionIdentity,
          now: deps.providerNow?.(),
        });
        const structured = {
          ...actionResult,
          host: remote.host,
          nodeId: remote.nodeId,
          local: remote.local,
          harnesses: remote.harnesses,
        };
        const harnessNote = remote.harnesses.length > 0
          ? `\nHarnesses: ${remote.harnesses.map((h) => `${h.harness} (${h.online}/${h.total} online${h.working ? `, ${h.working} working` : ""})`).join(", ")}`
          : "";
        return {
          content: createPlainTextContent(`Host: ${remote.host} (${remote.nodeId})${harnessNote}\n\n${renderProvidersActionText(actionResult)}`),
          structuredContent: structured as unknown as Record<string, unknown>,
        };
      }
      const result = await runProvidersMcpAction(localArgs);
      return {
        content: createPlainTextContent(renderProvidersActionText(result)),
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  type ScoutQueryRequestContext = {
    sessionCwd: string;
    requestEnv: NodeJS.ProcessEnv;
    brokerUrl: string;
    explicitAgentId: string | null;
    explicitSessionId: string | null;
    resolveSenderId: () => Promise<string>;
    signal?: AbortSignal;
  };

  function resolveExplicitQueryAgentId(sourceEnv: NodeJS.ProcessEnv): string | null {
    const replyContext = parseScoutReplyContextFromEnv(sourceEnv);
    return (
      replyContext?.toAgentId?.trim()
      || sourceEnv.OPENSCOUT_AGENT?.trim()
      || null
    );
  }

  function buildScoutQueryOperations(ctx: ScoutQueryRequestContext): ScoutQueryOperation<any, any>[] {
    const ops: ScoutQueryOperation<any, any>[] = [];
    const {
      sessionCwd,
      requestEnv,
      brokerUrl,
      explicitAgentId,
      explicitSessionId,
      resolveSenderId,
      signal,
    } = ctx;
    const readProviderUsageSnapshot = deps.readProviderUsage ?? ((readOpts: { refresh?: boolean }) =>
      readProviderUsage(
        {
          cwd: sessionCwd,
          env: brokerUrl ? { ...requestEnv, OPENSCOUT_BROKER_URL: brokerUrl } : requestEnv,
        } as Parameters<typeof readProviderUsage>[0],
        {
          refresh: readOpts.refresh ?? false,
          ...(signal ? { signal } : {}),
        },
      )
    );
    const addressService = createAddressQueryService(deps.addressServiceDeps);

    if (!options.remotePrincipal && queryGrantFilter("whoami")) {
      ops.push({
        id: "whoami",
        section: "core",
        methodName: "whoami",
        methodDts:
          "/** Session-pinned local Scout identity, detected harness, workspace, and broker URL (local-only; never probes remote hosts). */\n  whoami(): Promise<{ brokerUrl: string; defaultSenderId: string; currentDirectory: string; explicitAgentId: string | null; explicitSessionId: string | null; harness?: string; harnessSignal?: string }>;",
        inputSchema: z.object({}).strict().optional(),
        execute: async () => {
          const { OPENSCOUT_AGENT: _agent, OPENSCOUT_MANAGED_AGENT: _managed, ...harnessEnv } = requestEnv;
          let detectedHost = detectCodingAgentHost(harnessEnv) ?? detectCodingAgentHost(requestEnv);
          const [resolvedSenderId, rexHost] = await Promise.all([
            resolveSenderId(),
            (!detectedHost || detectedHost.harness === "scout") && requestEnv.REX_BLOCK?.trim()
              ? detectRexBlockHarness(requestEnv).catch(() => null)
              : Promise.resolve(null),
          ]);
          if (rexHost) detectedHost = rexHost;
          return {
            brokerUrl,
            defaultSenderId: resolvedSenderId,
            currentDirectory: sessionCwd,
            explicitAgentId,
            explicitSessionId,
            ...(detectedHost ? { harness: detectedHost.harness, harnessSignal: detectedHost.signal } : {}),
          };
        },
      });
    }

    if (queryGrantFilter("agents")) {
      ops.push({
        id: "agents",
        section: "core",
        methodName: "agents",
        methodDts:
          "/** Search local broker/discovered Scout agent metadata candidates (local-only; never performs remote mesh lookups). */\n  agents(opts?: { query?: string; limit?: number }): Promise<{ candidates: Array<{ agentId: string; label: string; displayName: string; handle: string | null; selector: string | null; state: string; registrationKind: string; routable: boolean; harness: string | null; model: string | null; workspace: string | null; node: string | null }>; total: number }>;",
        inputSchema: z.object({
          query: z.string().trim().min(1).max(200).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }).strict().optional(),
        execute: async (opts) => {
          const candidates = await deps.searchAgents({
            ...(opts?.query ? { query: opts.query } : {}),
            currentDirectory: sessionCwd,
            ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
            brokerUrl,
            ...(signal ? { signal } : {}),
          } as Parameters<typeof deps.searchAgents>[0]);
          const list = Array.isArray(candidates)
            ? candidates.map((c) => ({
              agentId: c.agentId,
              label: c.label,
              displayName: c.displayName,
              handle: c.handle ?? null,
              selector: c.selector ?? null,
              state: c.state,
              registrationKind: c.registrationKind,
              routable: Boolean(c.routable),
              harness: c.harness ?? null,
              model: c.model ?? null,
              workspace: c.workspace ?? null,
              node: c.node ?? null,
            }))
            : [];
          return { candidates: list, total: list.length };
        },
      });
    }

    if (queryGrantFilter("sessions")) {
      ops.push({
        id: "sessions",
        section: "core",
        methodName: "sessions",
        methodDts:
          "/** Local observed harness session metadata only (no remote hosts, no transcript/headline bodies). */\n  sessions(opts?: { activeOnly?: boolean; project?: string; limit?: number }): Promise<{ nodeId: string | null; scannedAt: number | null; totalMatched: number; truncated: boolean; sessions: Array<{ nodeId: string; harness: string; nativeSessionId: string; state: string; lastActivityAt: number | null; ageSeconds: number | null; repoName: string | null; branch: string | null; changedFileCount: number; hasBlocker: boolean; linkedAgentIds: string[] }> }>;",
        inputSchema: z.object({
          activeOnly: z.boolean().optional(),
          project: z.string().trim().min(1).max(256).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }).strict().optional(),
        execute: async (opts) => {
          const resolvedProject = opts?.project
            ? resolveRadarProjectFilter(opts.project, sessionCwd)
            : undefined;
          const radarInput: ReadObservedSessionRadarOptions = {
            ...(resolvedProject !== undefined ? { project: resolvedProject } : {}),
            ...(opts?.activeOnly !== undefined ? { activeOnly: opts.activeOnly } : {}),
            ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
          };
          const radarWithSignal = { ...radarInput, ...(signal ? { signal } : {}) };
          const radar = deps.readSessionRadar
            ? await deps.readSessionRadar(radarWithSignal, requestEnv)
            : await readObservedSessionRadar({ env: requestEnv }, radarWithSignal);
          if (radar.availability === "unavailable") {
            throw new ScoutQueryOperationError("Observed session radar is unavailable.", { retryable: true });
          }
          const rawSessions = Array.isArray(radar.sessions) ? radar.sessions : [];
          return {
            nodeId: radar.nodeId ?? null,
            scannedAt: radar.scannedAt ?? null,
            totalMatched: radar.totalMatched ?? rawSessions.length,
            truncated: Boolean(radar.truncated),
            sessions: rawSessions.map((entry) => ({
              nodeId: entry.identity.nodeId,
              harness: entry.identity.harness,
              nativeSessionId: entry.identity.nativeSessionId,
              state: entry.activity.state,
              lastActivityAt: entry.activity.lastActivityAt ?? null,
              ageSeconds: entry.activity.ageSeconds ?? null,
              repoName: entry.repoName ?? null,
              branch: entry.branch ?? null,
              changedFileCount: entry.changedFileCount,
              hasBlocker: entry.hasBlocker,
              linkedAgentIds: entry.links
                .filter((link) => link.kind === "agent")
                .map((link) => link.id),
            })),
          };
        },
      });

      ops.push(
        ...createToolUseQueryOperations({
          env: requestEnv,
          ...deps.toolUseQueryDeps,
        }),
      );
    }

    // Radar grants metadata, not transcript content, even on a built-in profile.
    if (!options.remotePrincipal && queryGrantFilter("sessions")
      && toolFilter("tail_events")
      && URL.canParse(brokerUrl) && isLoopbackProofOrigin(new URL(brokerUrl))) {
      const sessionEnv = {
        ...requestEnv,
        OPENSCOUT_BROKER_URL: brokerUrl,
        OPENSCOUT_BROKER_SOCKET_PATH: resolveBrokerSocketPathForBaseUrl(brokerUrl) ?? undefined,
      };
      const selectorPart = z.string().trim().min(1).max(1024).regex(/^[^\x00-\x1f]+$/u);
      const toQueryError = (error: unknown): ScoutQueryOperationError => {
        const message = error instanceof Error ? error.message : String(error);
        return new ScoutQueryOperationError(message, { retryable: /HTTP (?:503|504)\b/u.test(message) });
      };

      ops.push({
        id: "session.normalized",
        section: "session",
        namespace: "session",
        methodName: "normalized",
        methodDts:
          "/** Normalized, typed view of one local session: state (incl. waiting_on_operator / blocked), blockers, and the newest turns with replies and tool calls. Every item carries a rawRef deep link for session.raw. Bounded and redacted; local machine only. Select with `ref` (session id, agent id, or canonical ref) or the exact { nodeId, harness, nativeSessionId } tuple. */\n  normalized(opts: { ref?: string; nodeId?: string; harness?: string; nativeSessionId?: string; turns?: number }): Promise<NormalizedSession>;",
        inputSchema: z.object({
          ref: selectorPart.optional(),
          nodeId: selectorPart.optional(),
          harness: z.string().trim().min(1).max(64).optional(),
          nativeSessionId: selectorPart.optional(),
          turns: z.number().int().min(1).max(NORMALIZED_SESSION_LIMITS.maxTurns).optional(),
        }).strict().refine((opts) => (opts.ref === undefined) !== (opts.nativeSessionId === undefined), {
          message: "pass exactly one of ref or nativeSessionId",
          path: ["ref"],
        }),
        execute: async (opts) => {
          try {
            const input = { ...opts, ...(signal ? { signal } : {}) };
            return deps.readNormalizedSession
              ? await deps.readNormalizedSession(input)
              : await readNormalizedSession({ env: sessionEnv }, opts, signal ? { signal } : {});
          } catch (error) {
            throw toQueryError(error);
          }
        },
      });

      ops.push({
        id: "session.raw",
        section: "session",
        namespace: "session",
        methodName: "raw",
        methodDts:
          "/** Follow one rawRef from session.normalized to the original transcript records behind it (<= 64 KB, redacted). The ref names no file: it resolves only within that session's own transcript. */\n  raw(opts: { rawRef: SessionRawRef; nodeId?: string }): Promise<SessionRawSlice>;",
        inputSchema: z.object({
          rawRef: SessionRawRefSchema,
          nodeId: selectorPart.optional(),
        }).strict(),
        execute: async (opts) => {
          try {
            return deps.readSessionRawSlice
              ? await deps.readSessionRawSlice({ ...opts, ...(signal ? { signal } : {}) })
              : await readSessionRawSlice({ env: sessionEnv }, opts, signal ? { signal } : {});
          } catch (error) {
            throw toQueryError(error);
          }
        },
      });

      ops.push({
        id: "session.jsonSchema",
        section: "session",
        namespace: "session",
        methodName: "jsonSchema",
        methodDts:
          "/** JSON Schema (draft 2020-12) of NormalizedSession, SessionRawRef and SessionRawSlice, derived from the protocol's Zod contract. */\n  jsonSchema(): Promise<{ normalizedSession: Record<string, unknown>; rawRef: Record<string, unknown>; rawSlice: Record<string, unknown> }>;",
        inputSchema: z.object({}).strict().optional(),
        execute: async () => normalizedSessionJsonSchemas(),
      });
    }

    if (queryGrantFilter("flights")) {
      const QUERY_FLIGHT_STATES = [
        "queued",
        "waking",
        "running",
        "waiting",
        "completed",
        "failed",
        "cancelled",
      ] as const;

      const fetchScopedBrokerFlights = async (filter: {
        requesterSessionId?: string;
        requesterId?: string;
        flightId?: string;
        state?: string;
        limit?: number;
        ownership?: "exact" | "causal";
      }): Promise<{
        flights: ScoutFlightRecord[];
        totalMatched?: number;
        stateFiltered?: boolean;
        flightIdFiltered?: boolean;
        ownership?: "exact" | "causal";
      }> => {
        if (deps.listFlights) {
          return deps.listFlights(brokerUrl, { ...filter, ...(signal ? { signal } : {}) });
        }
        const params = new URLSearchParams();
        if (filter.requesterSessionId) {
          params.set("requesterSessionId", filter.requesterSessionId);
        }
        if (filter.requesterId) {
          params.set("requesterId", filter.requesterId);
        }
        if (filter.flightId) {
          params.set("flightId", filter.flightId);
        }
        if (filter.ownership) {
          params.set("ownership", filter.ownership);
        }
        if (filter.state) {
          params.set("state", filter.state);
        }
        if (filter.limit !== undefined) {
          params.set("limit", String(filter.limit));
        }
        const query = params.toString();
        const path = query ? `/v1/flights?${query}` : "/v1/flights";
        const effectiveSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
          : AbortSignal.timeout(10_000);
        const payload = await requestScoutBrokerJson<{
          flights?: ScoutFlightRecord[];
          totalMatched?: number;
          truncated?: boolean;
          stateFiltered?: boolean;
          flightIdFiltered?: boolean;
          ownership?: "exact" | "causal";
        }>(
          brokerUrl,
          path,
          {
            signal: effectiveSignal,
            socketPath: resolveBrokerSocketPathForBaseUrl(brokerUrl),
          },
        );
        const flights = Array.isArray(payload?.flights) ? payload.flights : [];
        return {
          flights,
          ...(typeof payload?.totalMatched === "number" ? { totalMatched: payload.totalMatched } : {}),
          ...(typeof payload?.truncated === "boolean" ? { truncated: payload.truncated } : {}),
          ...(typeof payload?.stateFiltered === "boolean" ? { stateFiltered: payload.stateFiltered } : {}),
          ...(typeof payload?.flightIdFiltered === "boolean" ? { flightIdFiltered: payload.flightIdFiltered } : {}),
          ...(payload?.ownership ? { ownership: payload.ownership } : {}),
        };
      };

      ops.push({
        id: "flights",
        section: "core",
        methodName: "flights",
        methodDts:
          "/** Caller-owned flights via scoped /v1/flights (no reply bodies). Requires an explicit session or agent identity binding (e.g. session id, agent env, or active reply context); otherwise returns ownerScope: \"unavailable\" and flights: []. */\n  flights(opts?: { flightId?: string; state?: \"queued\" | \"waking\" | \"running\" | \"waiting\" | \"completed\" | \"failed\" | \"cancelled\"; limit?: number }): Promise<{ ownerId: string | null; ownerScope: \"session\" | \"agent\" | \"unavailable\"; totalMatched: number; truncated: boolean; flights: Array<{ id: string; invocationId: string; requesterId: string; targetAgentId: string; state: string; startedAt: number | null; completedAt: number | null; labels: string[]; waitingOnKind: string | null }> }>;",
        inputSchema: z.object({
          flightId: z.string().trim().min(1).max(200).optional(),
          state: z.enum(QUERY_FLIGHT_STATES).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }).strict().optional(),
        execute: async (opts) => {
          const ownerScope: "session" | "agent" | "unavailable" = explicitSessionId
            ? "session"
            : explicitAgentId ? "agent" : "unavailable";
          const ownerId = explicitSessionId ?? explicitAgentId;

          const projectFlight = (flight: ScoutFlightRecord) => projectFlightBriefSummary(flight);

          if (ownerScope === "unavailable" || !ownerId) {
            return {
              ownerId: null,
              ownerScope: "unavailable" as const,
              totalMatched: 0,
              truncated: false,
              flights: [],
            };
          }

          if (opts?.flightId) {
            if (ownerScope === "session" && explicitSessionId) {
              let sessionResult: {
                flights: ScoutFlightRecord[];
                totalMatched?: number;
                truncated?: boolean;
                flightIdFiltered?: boolean;
                ownership?: "exact" | "causal";
              };
              try {
                sessionResult = await fetchScopedBrokerFlights({
                  requesterSessionId: explicitSessionId,
                  ...(explicitAgentId ? { requesterId: explicitAgentId } : {}),
                  flightId: opts.flightId,
                  ownership: "exact",
                  ...(opts.state ? { state: opts.state } : {}),
                  limit: 1,
                });
              } catch (error) {
                throw new ScoutQueryOperationError(
                  `Broker unavailable while reading flight '${opts.flightId}': ${error instanceof Error ? error.message : String(error)}`,
                  { retryable: true },
                );
              }
              if (sessionResult.ownership !== "exact") {
                throw new ScoutQueryOperationError(
                  "Broker does not support exact session-owned flight queries.",
                  { retryable: false },
                );
              }
              let bySession = sessionResult.flights.find((f) => (
                f.id === opts.flightId
                && (!explicitAgentId || f.requesterId === explicitAgentId)
                && (!opts.state || f.state === opts.state)
              ));
              if (!bySession && sessionResult.flightIdFiltered !== true) {
                const initialHasTotal = typeof sessionResult.totalMatched === "number";
                const morePagesExist =
                  sessionResult.truncated === true
                  || (initialHasTotal
                    ? sessionResult.totalMatched! > sessionResult.flights.length
                    : sessionResult.truncated !== false && sessionResult.flights.length >= 1);
                if (morePagesExist) {
                  let compatResult: {
                    flights: ScoutFlightRecord[];
                    totalMatched?: number;
                    truncated?: boolean;
                    ownership?: "exact" | "causal";
                  };
                  try {
                    compatResult = await fetchScopedBrokerFlights({
                      requesterSessionId: explicitSessionId,
                      ...(explicitAgentId ? { requesterId: explicitAgentId } : {}),
                      ownership: "exact",
                      ...(opts.state ? { state: opts.state } : {}),
                      limit: 200,
                    });
                  } catch (error) {
                    throw new ScoutQueryOperationError(
                      `Broker unavailable while reading flight '${opts.flightId}': ${error instanceof Error ? error.message : String(error)}`,
                      { retryable: true },
                    );
                  }
                  if (compatResult.ownership !== "exact") {
                    throw new ScoutQueryOperationError(
                      "Broker does not support exact session-owned flight queries.",
                      { retryable: false },
                    );
                  }
                  bySession = compatResult.flights.find((f) => (
                    f.id === opts.flightId
                    && (!explicitAgentId || f.requesterId === explicitAgentId)
                    && (!opts.state || f.state === opts.state)
                  ));
                  const knownTotal = typeof compatResult.totalMatched === "number"
                    ? Math.max(compatResult.totalMatched, sessionResult.totalMatched ?? 0)
                    : sessionResult.totalMatched;
                  const initialImpliedMinimum = sessionResult.truncated === true
                    ? sessionResult.flights.length + 1
                    : 0;
                  const compatIncomplete =
                    compatResult.truncated === true
                    || initialImpliedMinimum > compatResult.flights.length
                    || (typeof knownTotal === "number"
                      ? knownTotal > compatResult.flights.length
                      : compatResult.truncated !== false && compatResult.flights.length >= 200);
                  if (!bySession && compatIncomplete) {
                    throw new ScoutQueryOperationError(
                      "Broker does not support server-side flightId filtering across paginated session flights.",
                      { retryable: false },
                    );
                  }
                }
              }
              if (!bySession) {
                // Never silently widen a session-scoped lookup to agent scope.
                return { ownerId, ownerScope, totalMatched: 0, truncated: false, flights: [] };
              }
              return {
                ownerId,
                ownerScope,
                totalMatched: 1,
                truncated: false,
                flights: [projectFlight(bySession)],
              };
            }

            let flight: ScoutFlightRecord | null;
            try {
              flight = await deps.getFlight(brokerUrl, opts.flightId);
            } catch (error) {
              throw new ScoutQueryOperationError(
                `Broker unavailable while reading flight '${opts.flightId}': ${error instanceof Error ? error.message : String(error)}`,
                { retryable: true },
              );
            }
            if (!flight || !explicitAgentId || flight.requesterId !== explicitAgentId) {
              return { ownerId, ownerScope, totalMatched: 0, truncated: false, flights: [] };
            }
            if (opts.state && flight.state !== opts.state) {
              return { ownerId: explicitAgentId, ownerScope: "agent" as const, totalMatched: 0, truncated: false, flights: [] };
            }
            return {
              ownerId: explicitAgentId,
              ownerScope: "agent" as const,
              totalMatched: 1,
              truncated: false,
              flights: [projectFlight(flight)],
            };
          }

          const limit = opts?.limit ?? 20;
          const requestLimit = opts?.state ? 200 : Math.min(200, limit);
          let scopedResult: { flights: ScoutFlightRecord[]; totalMatched?: number; stateFiltered?: boolean; ownership?: "exact" | "causal" };
          try {
            if (ownerScope === "session" && explicitSessionId) {
              scopedResult = await fetchScopedBrokerFlights({
                requesterSessionId: explicitSessionId,
                ...(explicitAgentId ? { requesterId: explicitAgentId } : {}),
                ownership: "exact",
                ...(opts?.state ? { state: opts.state } : {}),
                limit: requestLimit,
              });
            } else {
              scopedResult = await fetchScopedBrokerFlights({
                requesterId: explicitAgentId!,
                ownership: "exact",
                ...(opts?.state ? { state: opts.state } : {}),
                limit: requestLimit,
              });
            }
          } catch (error) {
            throw new ScoutQueryOperationError(
              `Broker unavailable while listing flights: ${error instanceof Error ? error.message : String(error)}`,
              { retryable: true },
            );
          }

          if (ownerScope === "session" && explicitSessionId && scopedResult.ownership !== "exact") {
            throw new ScoutQueryOperationError(
              "Broker does not support exact session-owned flight queries.",
              { retryable: false },
            );
          }

          const hasBackendTotal = typeof scopedResult.totalMatched === "number";
          const backendTotal = hasBackendTotal
            ? scopedResult.totalMatched!
            : scopedResult.flights.length;
          const backendTruncated = hasBackendTotal
            ? backendTotal > scopedResult.flights.length
            : scopedResult.flights.length >= requestLimit;
          const ownedFlights = scopedResult.flights.filter((flight) => (
            (!explicitAgentId || flight.requesterId === explicitAgentId)
            && (!opts?.state || flight.state === opts.state)
          ));
          const sorted = ownedFlights
            .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
          const sliced = sorted.slice(0, limit);
          const stateRequested = Boolean(opts?.state);
          const backendConfirmedExact = scopedResult.ownership === "exact"
            && (!stateRequested || scopedResult.stateFiltered === true);
          const filteredOutClientSide = ownedFlights.length < scopedResult.flights.length;
          const backendConfirmedStateFilter = !stateRequested || scopedResult.stateFiltered === true;
          const legacyUnfilteredTruncated = ((stateRequested && !backendConfirmedStateFilter) || filteredOutClientSide)
            && backendTruncated;
          const totalMatched = backendConfirmedExact || (backendConfirmedStateFilter && !filteredOutClientSide)
            ? Math.max(backendTotal, sorted.length)
            : sorted.length;
          return {
            ownerId,
            ownerScope,
            totalMatched,
            truncated: totalMatched > sliced.length || legacyUnfilteredTruncated,
            flights: sliced.map(projectFlight),
          };
        },
      });
    }

    if (queryGrantFilter("providers")) {
      const snapshotDeps = () => ({
        env: requestEnv,
        readUsage: readProviderUsageSnapshot,
        watchStorePath: deps.providerQuotaWatchStorePath,
        identity: deps.providerExecutionIdentity,
        now: deps.providerNow?.(),
      });

      ops.push({
        id: "providers.snapshot",
        section: "providers",
        namespace: "providers",
        methodName: "snapshot",
        methodDts:
          "/** Pure read-only quota snapshot (no refresh, no watch evaluation, no notifications). When no explicit session id is bound, watchScope is \"unavailable\" and watches is null. */\n  snapshot(): Promise<{ schema: \"scout.providers-status/v1\"; generatedAt: number; watchScope: \"session\" | \"unavailable\"; self: Record<string, unknown>; peers: Array<Record<string, unknown>>; watches: Array<Record<string, unknown>> | null }>;",
        inputSchema: z.object({}).strict().optional(),
        execute: async () => {
          const snapshot = await readProvidersSnapshot(snapshotDeps());
          const hasExplicitSession = Boolean(
            deps.providerExecutionIdentity !== undefined
              ? deps.providerExecutionIdentity.sessionId?.trim()
              : explicitSessionId,
          );
          return {
            ...snapshot,
            watchScope: hasExplicitSession ? ("session" as const) : ("unavailable" as const),
            watches: hasExplicitSession ? snapshot.watches : null,
          };
        },
      });

      ops.push({
        id: "providers.advise",
        section: "providers",
        namespace: "providers",
        methodName: "advise",
        methodDts:
          "/** Pure read-only routing advice from cached observations (no refresh, no watch evaluation). */\n  advise(opts: { role: OrchestrationRoleId; bias?: RoutingBias }): Promise<{ schema: \"scout.provider-advice/v1\"; role: OrchestrationRoleId; bias: RoutingBias; recommendation: \"stay\" | \"delegate\" | \"insufficient_evidence\"; rationale: string; selfScore: number | null; scoreDelta: number | null; posture: string | null; confidence: \"fresh\" | \"stale\" | \"unknown\"; bestAlternative: Record<string, unknown> | null }>;",
        inputSchema: z.object({
          role: z.enum(ORCHESTRATION_ROLE_IDS),
          bias: z.enum(["capability", "balanced", "quota"]).optional(),
        }).strict(),
        execute: async (opts) => readProvidersAdvice(opts, snapshotDeps()),
      });
    }

    if (queryGrantFilter("address")) {
      ops.push(
        {
          id: "address.list",
          section: "address",
          namespace: "address",
          methodName: "list",
          methodDts:
            "/** List local scoped A2A addresses from this host's store (local-only; never uses remote host credentials). */\n  list(): Promise<{ local: Array<{ agentId: string; workloadId: string; scope: AddressScope; posture: AddressPosture; cardVisibility: \"private\" | \"members\" | \"public\"; offlineQueue: \"hub\" | \"reject\"; canonicalUrl: string | null; workloadUrl: string | null; updatedAt: string }> }>;",
          inputSchema: addressListQueryInputSchema,
          execute: async () => addressService.list(),
        },
        {
          id: "address.previewSet",
          section: "address",
          namespace: "address",
          methodName: "previewSet",
          methodDts:
            "/** Dry-run structured diff for listing or updating an agent's scoped A2A address. Never mutates state. */\n  previewSet(opts: { agent: string; scope?: AddressScope; team?: string; owner?: string; node?: string; slug?: string; posture?: AddressPosture; card?: \"private\" | \"members\" | \"public\"; offlineQueue?: \"hub\" | \"reject\"; issuers?: string[]; subjects?: string[]; maxTtlSeconds?: number; localOnly?: boolean }): Promise<{ dryRun: true; requiresApproval: true; action: \"set\"; agentId: string; workloadId: string; before: Record<string, unknown> | null; after: Record<string, unknown>; changes: AddressDiffChange[]; canonicalUrl: string | null; workloadUrl: string | null; edgeSync: \"upsert\" | \"revoke\" | \"skipped\" }>;",
          inputSchema: addressPreviewSetQueryInputSchema,
          execute: async (opts) => addressService.previewSet(opts),
        },
        {
          id: "address.previewUnlist",
          section: "address",
          namespace: "address",
          methodName: "previewUnlist",
          methodDts:
            "/** Dry-run structured diff for unlisting an agent from a2a.openscout.app. Never mutates state. */\n  previewUnlist(opts: { target: string; localOnly?: boolean }): Promise<{ dryRun: true; requiresApproval: true; action: \"unlist\"; workloadId: string; agentId?: string; before: Record<string, unknown> | null; after: null; changes: AddressDiffChange[]; edgeSync: \"revoke\" | \"skipped\" }>;",
          inputSchema: addressPreviewUnlistQueryInputSchema,
          execute: async (opts) => addressService.previewUnlist(opts),
        },
        {
          id: "address.previewGrant",
          section: "address",
          namespace: "address",
          methodName: "previewGrant",
          methodDts:
            "/** Dry-run structured diff for granting explicit A2A actions to a principal. Requires explicit actions; never mutates state. */\n  previewGrant(opts: { target: string; principal: string; actions: AddressGrantAction[]; expiresAt?: string }): Promise<{ dryRun: true; requiresApproval: true; action: \"grant\"; workloadId: string; agentId?: string; before: null; after: { principalId: string; allowedActions: AddressGrantAction[]; expiresAt?: string }; changes: AddressDiffChange[] }>;",
          inputSchema: addressPreviewGrantQueryInputSchema,
          execute: async (opts) => addressService.previewGrant(opts),
        },
        {
          id: "address.previewUngrant",
          section: "address",
          namespace: "address",
          methodName: "previewUngrant",
          methodDts:
            "/** Dry-run preview of an intended principal grant revocation (remote grant presence is not queried locally). Never mutates state. */\n  previewUngrant(opts: { target: string; principal: string }): Promise<{ dryRun: true; requiresApproval: true; action: \"ungrant\"; workloadId: string; agentId?: string; before: null; after: null; intendedRevoke: { principalId: string }; changes: AddressDiffChange[]; note: string }>;",
          inputSchema: addressPreviewUngrantQueryInputSchema,
          execute: async (opts) => addressService.previewUngrant(opts),
        },
      );
    }

    return ops;
  }

  server.registerTool(
    "query",
    {
      title: "Query Scout · read-only brief & QuickJS sandbox",
      description: buildScoutQueryDescription(queryGrantFilter),
      inputSchema: z.object({
        code: z
          .string()
          .optional()
          .describe("Async JS snippet body (auto-wrapped) or ES module (`export default async ({ scout }) => ...`). Omit both `code` and `describe` for a fast zero-arg local brief."),
        describe: z
          .enum(SCOUT_QUERY_DESCRIBE_SECTIONS)
          .optional()
          .describe("Return the TypeScript API declaration for available read-only operations without executing code. Mutually exclusive with `code`."),
        timeoutMs: z
          .number()
          .int()
          .min(50)
          .max(60_000)
          .optional()
          .describe("Wall-clock budget in milliseconds (zero-arg brief: 50..5000ms, default 1500; code mode: clamped to 1000..60000ms, default 15000)."),
      }).strict(),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ code, describe, timeoutMs }) => {
      const startedMono = performance.now();
      const hasCodeParam = code !== undefined;
      const hasDescribeParam = describe !== undefined;

      if (hasCodeParam && hasDescribeParam) {
        const message = "Pass at most one of `code` or `describe`, not both.";
        const structuredContent = {
          ok: false,
          error: message,
          field: "describe",
          retryable: false,
          truncated: false,
          logs: [] as string[],
        };
        return {
          isError: true,
          content: createPlainTextContent(`query error: ${message}`),
          structuredContent,
        };
      }

      if (hasCodeParam && !code.trim()) {
        const message = "`code` must be a non-empty JavaScript snippet.";
        const structuredContent = {
          ok: false,
          error: message,
          field: "code",
          retryable: false,
          truncated: false,
          logs: [] as string[],
        };
        return {
          isError: true,
          content: createPlainTextContent(`query error: ${message}`),
          structuredContent,
        };
      }

      // Snapshot request-scoped ALS state synchronously before any worker callbacks run.
      const sessionCwd = options.defaultCurrentDirectory;
      const requestEnv: NodeJS.ProcessEnv = { ...env };
      const brokerUrl = deps.resolveBrokerUrl();
      const explicitAgentId = resolveExplicitQueryAgentId(requestEnv);
      const explicitSessionId = resolveExplicitSessionId(requestEnv);

      const isBriefMode = !hasCodeParam && !hasDescribeParam;
      const briefBudgetMs = Math.max(50, Math.min(5_000, timeoutMs ?? 1_500));
      const briefDeadlineMono = startedMono + briefBudgetMs;

      let cachedSenderPromise: Promise<string> | undefined;
      const resolveSenderLazy = (): Promise<string> => {
        if (!cachedSenderPromise) {
          cachedSenderPromise = hasDescribeParam
            ? Promise.resolve(explicitAgentId ?? "")
            : resolveMcpSenderId(deps, undefined, sessionCwd, requestEnv);
        }
        return cachedSenderPromise;
      };

      const briefAbort = isBriefMode ? new AbortController() : undefined;
      const briefAbortTimer = briefAbort
        ? setTimeout(() => briefAbort.abort(new Error("Brief budget exceeded")), briefBudgetMs)
        : undefined;

      const operations = buildScoutQueryOperations({
        sessionCwd,
        requestEnv,
        brokerUrl,
        explicitAgentId,
        explicitSessionId,
        resolveSenderId: resolveSenderLazy,
        ...(briefAbort ? { signal: briefAbort.signal } : {}),
      });

      if (hasDescribeParam) {
        if (briefAbortTimer) clearTimeout(briefAbortTimer);
        const api = describeScoutQueryApi(describe, operations);
        return {
          content: createPlainTextContent(api),
          structuredContent: {
            ok: true,
            mode: "describe",
            section: describe,
            operations: operations
              .filter((op) => describe === "all" || op.section === describe)
              .map((op) => op.id),
          },
        };
      }

      // Zero-arg `query({})`: cooperatively budgeted, local-only brief strictly scoped
      // to the active profile's read grants (zero JS output tokens, zero `next` field).
      // Consumes runtime GET /v1/brief in one round trip when available (falling back cleanly
      // to grant-scoped parallel ops on legacy brokers or injected per-section test mocks),
      // while running `whoami` and `providers` in parallel with zero serial sender stall.
      if (isBriefMode) {
        try {
          const opById = new Map(operations.map((op) => [op.id, op]));

          type BriefOutcome =
            | { status: "ok"; value: unknown }
            | { status: "unscoped"; value: unknown }
            | { status: "timed_out" }
            | { status: "unavailable" };

          const runSection = (opId: string, arg?: unknown): Promise<BriefOutcome> => {
            const op = opById.get(opId);
            if (!op) {
              return Promise.resolve({ status: "unavailable" });
            }
            const remaining = Math.floor(briefDeadlineMono - performance.now());
            if (remaining <= 0) {
              return Promise.resolve({ status: "timed_out" });
            }
            return new Promise<BriefOutcome>((resolveSection) => {
              let settled = false;
              const done = (outcome: BriefOutcome) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolveSection(outcome);
              };
              const timer = setTimeout(() => done({ status: "timed_out" }), remaining);
              Promise.resolve()
                .then(() => op.execute(arg))
                .then(
                  (value) => {
                    if (performance.now() > briefDeadlineMono) {
                      done({ status: "timed_out" });
                      return;
                    }
                    done({ status: "ok", value });
                  },
                  () => {
                    if (briefAbort?.signal.aborted || performance.now() > briefDeadlineMono) {
                      done({ status: "timed_out" });
                      return;
                    }
                    done({ status: "unavailable" });
                  },
                );
            });
          };

          const hasCustomBrokerSectionDeps = Boolean(
            options.dependencies?.searchAgents
            || options.dependencies?.readSessionRadar
            || options.dependencies?.listFlights,
          );
          const brokerSectionDefs: Array<{ key: "agents" | "sessions" | "flights"; opId: string; arg: unknown }> = [];
          if (opById.has("agents")) brokerSectionDefs.push({ key: "agents", opId: "agents", arg: { limit: 12 } });
          if (opById.has("sessions")) brokerSectionDefs.push({ key: "sessions", opId: "sessions", arg: { limit: 8 } });
          if (opById.has("flights")) brokerSectionDefs.push({ key: "flights", opId: "flights", arg: { limit: 10 } });

          const runBrokerSections = async (): Promise<Array<{ key: "agents" | "sessions" | "flights"; outcome: BriefOutcome }>> => {
            if (brokerSectionDefs.length === 0) return [];
            if (!hasCustomBrokerSectionDeps) {
              const remaining = Math.max(50, Math.min(5_000, Math.floor(briefDeadlineMono - performance.now())));
              const params = new URLSearchParams();
              params.set("budgetMs", String(remaining));
              params.set("agentLimit", "12");
              params.set("sessionLimit", "8");
              params.set("flightLimit", "10");
              if (opById.has("flights")) {
                if (explicitSessionId) params.set("requesterSessionId", explicitSessionId);
                if (explicitAgentId) params.set("requesterId", explicitAgentId);
              }
              try {
                const brokerBrief = await requestScoutBrokerJson<BrokerBriefPayload>(
                  brokerUrl,
                  `/v1/brief?${params.toString()}`,
                  {
                    signal: briefAbort!.signal,
                    socketPath: resolveBrokerSocketPathForBaseUrl(brokerUrl),
                  },
                );
                if (brokerBrief && brokerBrief.schema === "scout.brief/v1") {
                  if (performance.now() > briefDeadlineMono) {
                    return brokerSectionDefs.map((def) => ({ key: def.key, outcome: { status: "timed_out" } }));
                  }
                  return brokerSectionDefs.map((def) => {
                    const secStatus = brokerBrief.coverage?.sections?.[def.key] ?? "unavailable";
                    if (secStatus === "unscoped") {
                      return {
                        key: def.key,
                        outcome: { status: "unscoped", value: def.key === "flights" ? brokerBrief.flights : undefined },
                      };
                    }
                    if (secStatus !== "ok") {
                      return { key: def.key, outcome: { status: secStatus } };
                    }
                    if (def.key === "agents") {
                      const candidates = (brokerBrief.agents?.candidates ?? []).map((c) => ({
                        agentId: c.agentId,
                        label: c.displayName,
                        displayName: c.displayName,
                        handle: c.handle,
                        selector: c.selector,
                        state: c.state,
                        registrationKind: "broker",
                        routable: c.routable,
                        harness: c.harness,
                        model: c.model,
                        workspace: c.workspace,
                        node: c.node,
                      }));
                      return {
                        key: "agents",
                        outcome: { status: "ok", value: { candidates, total: brokerBrief.agents?.totalMatched ?? candidates.length } },
                      };
                    }
                    if (def.key === "sessions") {
                      return { key: "sessions", outcome: { status: "ok", value: brokerBrief.sessions } };
                    }
                    if (brokerBrief.flights?.ownerScope === "unavailable") {
                      return { key: "flights", outcome: { status: "unscoped", value: brokerBrief.flights } };
                    }
                    return { key: "flights", outcome: { status: "ok", value: brokerBrief.flights } };
                  });
                }
              } catch (error) {
                const isLegacyUnsupported =
                  error instanceof ScoutBrokerHttpError
                  && (error.status === 404 || error.status === 405 || error.status === 501);
                if (!isLegacyUnsupported) {
                  const status: "timed_out" | "unavailable" =
                    briefAbort?.signal.aborted || performance.now() > briefDeadlineMono
                      ? "timed_out"
                      : "unavailable";
                  return brokerSectionDefs.map((def) => ({ key: def.key, outcome: { status } }));
                }
                // Legacy broker without /v1/brief: fall through to per-section parallel ops.
              }
            }
            return Promise.all(
              brokerSectionDefs.map(async (def) => ({
                key: def.key,
                outcome: await runSection(def.opId, def.arg),
              })),
            );
          };

          const nonBrokerDefs: Array<{ key: "whoami" | "providers" | "address"; opId: string }> = [];
          if (opById.has("whoami")) nonBrokerDefs.push({ key: "whoami", opId: "whoami" });
          if (opById.has("providers.snapshot")) nonBrokerDefs.push({ key: "providers", opId: "providers.snapshot" });
          if (brokerSectionDefs.length === 0 && nonBrokerDefs.length === 0 && opById.has("address.list")) {
            nonBrokerDefs.push({ key: "address", opId: "address.list" });
          }

          const [nonBrokerOutcomes, brokerOutcomes] = await Promise.all([
            Promise.all(
              nonBrokerDefs.map(async (def) => ({
                key: def.key,
                outcome: await runSection(def.opId),
              })),
            ),
            runBrokerSections(),
          ]);

          const outcomes: Array<{ key: string; outcome: BriefOutcome }> = [
            ...nonBrokerOutcomes.filter((o) => o.key === "whoami"),
            ...brokerOutcomes,
            ...nonBrokerOutcomes.filter((o) => o.key !== "whoami"),
          ];

          const sectionsStatus: Record<string, "ok" | "unscoped" | "timed_out" | "unavailable"> = {};
          const timedOut: string[] = [];
          const briefBody: Record<string, unknown> = {
            ok: true,
            mode: "brief",
            schema: "scout.query-brief/v1",
            generatedAt: deps.providerNow?.() ?? Date.now(),
          };

          for (const { key, outcome } of outcomes) {
            if (
              key === "flights"
              && outcome.status === "ok"
              && (outcome.value as { ownerScope?: string } | null)?.ownerScope === "unavailable"
            ) {
              sectionsStatus[key] = "unscoped";
              briefBody[key] = outcome.value;
            } else {
              sectionsStatus[key] = outcome.status;
              if (outcome.status === "timed_out") {
                timedOut.push(key);
              } else if (outcome.status === "ok" || outcome.status === "unscoped") {
                briefBody[key] = outcome.value;
              }
            }
          }

          const elapsedMs = Math.max(0, Math.round(performance.now() - startedMono));
          const allOk = Object.values(sectionsStatus).every((status) => status === "ok")
            && elapsedMs <= briefBudgetMs;
          briefBody.coverage = {
            status: allOk ? "complete" : "partial",
            budgetMs: briefBudgetMs,
            elapsedMs,
            sections: sectionsStatus,
            timedOut,
          };

          const renderQueryBriefText = (): string => {
            const lines: string[] = [];
            const nonOk: string[] = [];
            if (timedOut.length > 0) nonOk.push(`timed out: ${timedOut.join(", ")}`);
            const unscoped = Object.entries(sectionsStatus)
              .filter(([, s]) => s === "unscoped")
              .map(([k]) => k);
            if (unscoped.length > 0) nonOk.push(`unscoped: ${unscoped.join(", ")}`);
            const unavailable = Object.entries(sectionsStatus)
              .filter(([, s]) => s === "unavailable")
              .map(([k]) => k);
            if (unavailable.length > 0) nonOk.push(`unavailable: ${unavailable.join(", ")}`);
            const covTag = allOk
              ? `complete in ${elapsedMs}ms`
              : `partial in ${elapsedMs}ms${nonOk.length > 0 ? ` (${nonOk.join("; ")})` : ""}`;
            lines.push(`Scout Brief · ${covTag}`);

            const me = briefBody.whoami as {
              defaultSenderId?: string;
              currentDirectory?: string;
              explicitAgentId?: string | null;
              explicitSessionId?: string | null;
              harness?: string;
            } | undefined;
            if (me) {
              const parts = [
                me.defaultSenderId ?? "unknown",
                me.explicitSessionId ? `session ${me.explicitSessionId}` : null,
                me.explicitAgentId ? `agent ${me.explicitAgentId}` : null,
                me.harness ? `harness ${me.harness}` : null,
                me.currentDirectory ?? null,
              ].filter(Boolean);
              lines.push(`Me: ${parts.join(" · ")}`);
            }

            const ag = briefBody.agents as {
              total?: number;
              candidates?: Array<{
                agentId?: string;
                selector?: string | null;
                state?: string;
                routable?: boolean;
                harness?: string | null;
                model?: string | null;
                workspace?: string | null;
              }>;
            } | undefined;
            if (ag && Array.isArray(ag.candidates)) {
              const total = ag.total ?? ag.candidates.length;
              lines.push(`Agents (${ag.candidates.length}/${total}):`);
              if (ag.candidates.length === 0) {
                lines.push("  none");
              } else {
                const selCounts = new Map<string, number>();
                for (const c of ag.candidates) {
                  const s = c.selector || c.agentId || "unknown";
                  selCounts.set(s, (selCounts.get(s) ?? 0) + 1);
                }
                for (const c of ag.candidates) {
                  const sel = c.selector || c.agentId || "unknown";
                  const disambig = (selCounts.get(sel) ?? 0) > 1 && c.agentId && c.agentId !== sel
                    ? ` [${c.agentId}]`
                    : "";
                  const meta = [c.state, c.routable === false ? "not routable" : null, c.harness, c.model, c.workspace].filter(Boolean).join(" · ");
                  lines.push(`  ${sel}${disambig}${meta ? ` (${meta})` : ""}`);
                }
              }
            }

            const sess = briefBody.sessions as {
              totalMatched?: number;
              truncated?: boolean;
              sessions?: Array<{
                harness?: string;
                nativeSessionId?: string;
                state?: string;
                repoName?: string | null;
                branch?: string | null;
                hasBlocker?: boolean;
              }>;
            } | undefined;
            if (sess && Array.isArray(sess.sessions)) {
              const total = sess.totalMatched ?? sess.sessions.length;
              lines.push(`Sessions (${sess.sessions.length}/${total}${sess.truncated ? "+" : ""}):`);
              if (sess.sessions.length === 0) {
                lines.push("  none");
              } else {
                for (const s of sess.sessions) {
                  const repo = s.repoName || "no-repo";
                  const branch = s.branch ? `@${s.branch}` : "";
                  const blocker = s.hasBlocker ? " · BLOCKER" : "";
                  lines.push(`  ${s.harness ?? "session"}:${s.nativeSessionId ?? "?"} · ${s.state ?? "unknown"} · ${repo}${branch}${blocker}`);
                }
              }
            }

            const flt = briefBody.flights as {
              ownerId?: string | null;
              ownerScope?: string;
              totalMatched?: number;
              truncated?: boolean;
              flights?: Array<{
                id?: string;
                state?: string;
                targetAgentId?: string;
                labels?: string[];
                waitingOnKind?: string | null;
              }>;
            } | undefined;
            if (flt) {
              if (flt.ownerScope === "unavailable") {
                lines.push("Flights: unscoped (no session/agent identity bound; set OPENSCOUT_SESSION_ID or OPENSCOUT_AGENT)");
              } else if (Array.isArray(flt.flights)) {
                const total = flt.totalMatched ?? flt.flights.length;
                lines.push(`Flights [${flt.ownerScope}:${flt.ownerId}] (${flt.flights.length}/${total}${flt.truncated ? "+" : ""}):`);
                if (flt.flights.length === 0) {
                  lines.push("  none");
                } else {
                  for (const f of flt.flights) {
                    const labels = Array.isArray(f.labels) && f.labels.length > 0 ? ` [${f.labels.join(", ")}]` : "";
                    const wait = f.waitingOnKind ? ` (waiting: ${f.waitingOnKind})` : "";
                    lines.push(`  ${f.id} · ${f.state} -> ${f.targetAgentId}${labels}${wait}`);
                  }
                }
              }
            }

            const prov = briefBody.providers as {
              self?: { providerId?: string | null; resolution?: string; remainingPercent?: number | null };
              peers?: Array<{ provider?: string; remainingPercent?: number | null }>;
              watches?: Array<unknown> | null;
            } | undefined;
            if (prov) {
              const peerSummaries = (prov.peers ?? [])
                .slice(0, 4)
                .map((p) => `${p.provider ?? "provider"} ${typeof p.remainingPercent === "number" ? `${Math.round(p.remainingPercent)}% rem` : "observed"}`);
              const selfSummary = prov.self?.providerId
                ? (typeof prov.self.remainingPercent === "number"
                  ? `${prov.self.providerId} ${Math.round(prov.self.remainingPercent)}% rem`
                  : prov.self.resolution && prov.self.resolution !== "unresolved"
                    ? `${prov.self.providerId} ${prov.self.resolution}`
                    : null)
                : null;
              const items = [selfSummary, ...peerSummaries].filter(Boolean);
              if (items.length > 0) {
                lines.push(`Providers: ${items.join(", ")}`);
              } else {
                const res = prov.self?.resolution;
                lines.push(res && res !== "unresolved" ? `Providers: ${res}` : "Providers: none cached");
              }
            }

            const addr = briefBody.address as { addresses?: Array<{ slug?: string; url?: string }> } | undefined;
            if (addr && Array.isArray(addr.addresses)) {
              lines.push(`Addresses (${addr.addresses.length}): ${addr.addresses.map((a) => a.url || a.slug).filter(Boolean).join(", ") || "none"}`);
            }

            return lines.join("\n");
          };

          return {
            content: createPlainTextContent(renderQueryBriefText()),
            structuredContent: briefBody,
          };
        } finally {
          if (briefAbort && !briefAbort.signal.aborted) {
            briefAbort.abort(new Error("Brief finished"));
          }
          if (briefAbortTimer) clearTimeout(briefAbortTimer);
        }
      }

      const run = await runScoutQuery({
        code: code!,
        operations,
        timeoutMs,
      });

      if (!run.ok) {
        const structuredContent = {
          ok: false,
          error: run.error,
          ...(run.operation ? { operation: run.operation } : {}),
          ...(run.field ? { field: run.field } : {}),
          retryable: run.retryable,
          truncated: run.truncated,
          logs: run.logs,
        };
        const text = [
          `query error: ${run.error}`,
          ...(run.logs.length > 0 ? ["Logs:", ...run.logs.map((line) => `  ${line}`)] : []),
        ].join("\n");
        return {
          isError: true,
          content: createPlainTextContent(text),
          structuredContent,
        };
      }

      const structuredContent = {
        ok: true,
        ...(run.value !== undefined ? { value: run.value } : {}),
        truncated: run.truncated,
        logs: run.logs,
      };
      const textParts: string[] = [];
      if (run.value !== undefined) {
        textParts.push(typeof run.value === "string" ? run.value : JSON.stringify(run.value));
      }
      if (run.logs.length > 0) {
        textParts.push(`Logs:\n${run.logs.map((line) => `  ${line}`).join("\n")}`);
      }
      return {
        content: createPlainTextContent(textParts.join("\n\n") || "ok"),
        structuredContent,
      };
    },
  );

  // Before the alias wrapper, so it sees the canonical tool name.
  installScoutMcpAppResultMeta(server, {
    channel: () => resolveScoutBuildChannel(env),
    // Codex opens Scout pages only through scout_work_open, so its cards get no web links.
    webOrigin: () => (codex ? null : resolveScoutWebOrigin(env)),
  });
  installScoutMcpToolAliases(server, { includes: toolFilter });

  return server;
}

/** Derive the local event reader exactly as a tool call with no sender override. */
export async function localEventReader(env: NodeJS.ProcessEnv, directory: string, sessionId: string) {
  const deps = defaultScoutMcpDependencies(env);
  const agentId = await resolveMcpSenderId(deps, undefined, directory, env);
  return { kind: "local_process" as const, transport: "loopback" as const, agentId, sessionId };
}

export async function runScoutMcpServer(options: {
  profile?: LocalMcpProfile;
  defaultCurrentDirectory: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = options.env ?? process.env;
  if (env.CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS === "1" && env.OPENSCOUT_MCP_EVENTS !== "0") {
    const { eventBrokerClient, serveEventStdio } = await import("./mcp-events.ts");
    const { resolveOpenScoutStateDirectory } = await import("@openscout/runtime/config");
    const sessionId = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || randomUUID();
    const reader = await localEventReader(env, options.defaultCurrentDirectory, sessionId);
    const broker = eventBrokerClient(env.OPENSCOUT_BROKER_URL?.trim() || resolveScoutBrokerUrl(), resolveOpenScoutStateDirectory(env));
    // The compatibility client cannot forward asynchronous Scout replies.
    // Keep the original notification setting for the direct stdio fallback.
    if (await serveEventStdio(reader, () => createScoutMcpServer({
      ...options, env: { ...env, OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "0" },
    }), broker)) return;
  }
  const server = createScoutMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await waitForStdioServerClosure({ server, transport });
}

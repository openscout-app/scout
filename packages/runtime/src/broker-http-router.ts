import { RunDoneRefused } from "./work-run.js";
import type { SteerOptions, SteerReceipt } from "./broker-steer.js";
import {
  isSelfTargetedControl,
  resolveSessionControlAuthority,
  type SessionControlAuthorityTier,
  type SuperuserProofVerifier,
} from "./session-control-authority.js";
import {
  SessionControlConflictError,
  type SessionControlIntent,
  type SessionControlOperationRecord,
} from "./session-control-ledger.js";
import {
  formatHookControlResponse,
  isSubagentHookPayload,
} from "./session-control-hooks.js";
import {
  intakeTerminalSession,
  parseTerminalSessionIntakeInput,
  terminalSessionUpsertedEvent,
  type TerminalSessionRegistryStore,
} from "./terminal-session-intake.js";
import { readAgentThreadingSettings, setAgentThreadingSettings, UnknownAgentThreadingTargetError, type AgentThreadingSettingsDeps } from "./broker-agent-threading-settings.js";
import { findConversationBindings, listConversationThreads } from "./broker-conversation-threads.js";
import { brokerPrincipalAccess, PrincipalAccessError } from "./broker-principal-access.js";
import { projectConnectionsSnapshot } from "./connections-projection.js";
import { guestGrantStatus } from "./guest-access.js";
import type { MeshBindState } from "./mesh-bind-controller.js";
import { meshEnrollmentAttention } from "./broker-operator-attention-service.js";
import { applyPrincipalPolicy, computerPolicyPreview, principalPolicyChange, principalPolicyPreview, hubChange, hubObject, notificationPatch, OperatorHubStore } from "./operator-hub.js";
import { flightFriction, applyComputerPolicyChange, evaluateComputerPolicy, evaluatePrincipalAccess, normalizeComputerPolicyAgent, parseComputerPolicyCapability, parseComputerPolicyChange, parsePrincipalAccessTarget, parsePolicyPrincipal, projectFlightRecord, type FlightState, type HubChange, type HubProposal, type ScoutAttribution } from "@openscout/protocol";
import { TRUSTED_PEER_PQ_KEY_METADATA, trustedPeerPqSigningKey } from "./mesh-peer-auth.js";
import { postQuantumStatusWithPairing } from "./post-quantum-refusal-log.js";
import { onLifecycle, lifecycleTail, lifecycleErrors } from "./lifecycle/index.js";
import { hookMetaFromHeaders, resolveRawLifecycle } from "./lifecycle/raw.js";
import { homedir } from "node:os";
import { basename } from "node:path";
import { SkillLookupError } from "./skills.js";
import { skillAsk, skillRunSchema, skillRunResult, targetSkills } from "./broker-skills.js";
import { HostLaunchDeferred } from "./host-launch-admission.js";
import { readSessionCausalGraph, queryFlightsByOrigin } from "./broker-session-graph-read.js";
import { serveTailSseStream } from "./tail/sse-stream.js";
import { readRexStatus, rexBindings, type RexStartInput, type RexStatusInput } from "./rex-terminal.js";
import { TaskReadyError, type BrokerTaskReadyService } from "./broker-task-ready.js";
import { handleShowRoute, type ShowHttpDeps } from "./broker-shows-http.js";
import { handlePostRoute, type PostHttpDeps } from "./broker-posts-http.js";
import { handleRoutineRoute, type RoutineHttpDeps } from "./broker-routines-http.js";
import { handleTrackerRoute, type TrackerHttpDeps } from "./broker-trackers-http.js";
import { handleDeskRoute, type DeskHttpDeps } from "./broker-desk-http.js";
import { handleWorkspaceSuggestionRoute, type WorkspaceSuggestionsHttpDeps } from "./workspace-suggestions/http.js";
import { handleWorktreeRetirementRoute, type WorktreeRetirementHttpDeps } from "./broker-worktree-retirement-http.js";
import { handleFeedWorkRoute, type FeedWorkHttpDeps } from "./broker-feed-work-http.js";
import { budgetRead, budgetWrite, type BudgetQuery } from "./broker-budget.js";
import { RoleSlotError } from "./role-slots-store.js";
import { RolePassError } from "./role-pass-scheduler.js";
import { roleSlotBoardCards } from "./broker-roles-http.js";
import { BrokerVercelBoardService, VercelBoardServiceError, VercelBoardConnectionError } from "./vercel-board/service.js";
import { VercelBoardReadOnlyError } from "./vercel-board/read-only.js";
import { BoardStoreProviderError, BoardStoreProviderService } from "./board-store/index.js";
import { ShareCustodyError, ShareCustodyService } from "./share-store/index.js";
import { LineageProjectionService } from "./lineage/index.js";
import {
  EphemeralPresenceBus,
  FollowupQueueError,
  PresenceBusError,
  SessionFollowupQueueService,
} from "./presence-fleet/index.js";
import { buildActorIdentityCatalog } from "./actor-identity-catalog.js";
import { resolveVercelBoardActors } from "./vercel-board/attribution.js";
import type { ObserverSupervisor } from "./observers/supervisor.js";
import { DEFINED_OPERATIONS, dispatchOperationHttp } from "./operations/index.js";
import type { RoomConveneService } from "./room-convene-service.js";
import { FALLBACK_RUN_BODY_LIMIT_BYTES, type BrokerFallbackRunService } from "./broker-fallback-run-service.js";
import { readHerdrWorkspaces, type HerdrWorkspacesReadDeps } from "./broker-herdr-workspaces-read.js";
import { focusHostAgentTerminal, readHostAgentTerminals, type HostAgentTerminalsDeps } from "./broker-host-agent-terminals.js";
import {
  handleHostAgentComputerRoute,
  handleHostComputerRpc,
  handleMeshComputerRpc,
  type HostAgentComputer,
  type HostComputerRpcProxyContext,
} from "./broker-host-agent-computer.js";
import { createRepoDiffReadHandler, type RepoDiffRead } from "./broker-repo-diff-read.js";
import { readProviderQuotas, summarizeLocalHarnessReadiness } from "./broker-provider-quota-read.js";
import { redactSecretsDeep } from "@openscout/agent-sessions/secret-redaction";
import { resolveMeshHost, type MeshProjectSessionStartInput } from "./broker-session-wake.js";
import type { MeshSessionResolveRequest, MeshSessionResolveResponse } from "./broker-session-address-forward.js";
import { ASSISTANT_CLAIM_HEADER } from "./broker-assistant-claims.js";
import { extractTraceContextFromHeaders, withTraceSpan } from "./trace-context.js";
import { handleAttachmentRoute, executeHostAttachmentRead, ATTACHMENT_READ_PATH, type AttachmentHttpDeps } from "./broker-attachments-http.js";
import { handleOperatorNotificationRoute, type OperatorNotificationHttpDeps } from "./broker-notifications-http.js";
import { handleBrokerTelemetryHttp, type TelemetryHttpDeps } from "./broker-telemetry-http.js";
import { createSessionMaterialsRead } from "./broker-session-materials-read.js";
import { createSessionBriefRead, createSessionRadarRead, type SessionBriefReadDeps } from "./broker-session-brief-read.js";
import { SessionAttributionStore } from "./attribution/index.js";
import { createNormalizedSessionRead, createSessionRawSliceRead } from "./broker-session-normalized-read.js";
import { createBrokerBriefRead, queryExactOwnedFlights } from "./broker-brief-read.js";
import { searchBrokerAgents } from "./broker-agent-search.js";
import { createAgentRepoSlugResolver } from "./agent-repo-slugs.js";
import { createBrokerRoleStageRoutes } from "./broker-role-stage-routes.js";
import { readObservedSessions, type ObservedSessionReadDeps } from "./broker-observed-sessions-read.js";
import { productionHandoffReadiness } from "./supervision-handoff/contracts.js";
import { MeshFeedback, MeshFeedbackError } from "./mesh-feedback.js";
import { MeshBridgeManagement, MeshBridgeManagementError } from "./mesh-bridge-management.js";
import { MeshPingError, type createMeshPing } from "./mesh-ping.js";
import type { MeshNodeStateReport } from "./mesh-node-state.js";
import { MeshPeerReadError, type createMeshPeerRead } from "./mesh-peer-read.js";
import type { MeshDiagnostics } from "./mesh-diagnostics.js";
import { TaskClosedError, isTaskReadyDecision, completionReply, type SessionNameListResult, type SessionNameSetRequest } from "@openscout/protocol";
import { SessionNameTargetError, type SessionNameService } from "./session-names.js";
import { PermissionDeliveryUnconfirmedError, PermissionRequestEndedError, permissionAnswerVia, type BrokerPermissionService } from "./broker-permission-service.js";
import { parsePermissionDesktopReport, type PermissionDesktopReport } from "./permission-alerts.js";
import { DecisionAnswerError, type BrokerDecisionCardService } from "./broker-decision-cards.js";
import { radarQuery, type MemoryRadarService } from "./memory/radar-service.js";
import { isMemoryRadarScope, isMemoryRadarPointer, DeputyRequestSchema, type DeputyRequest } from "@openscout/protocol";
import type { DeputyEvaluator } from "./deputy-evaluator.js";
import { DEPUTY_LEDGER_KINDS, DeputyAckSchema, DeputyLedgerError, type DeputyLedger, type DeputyLedgerKind } from "./deputy-ledger.js";
import { NativePermissionAskError, type NativePermissionAsk, type NativePermissionRequests } from "./native-permission.js";
import { HarnessHooksError, type HarnessHooks } from "./harness-hooks.js";
import { BrokerBusyError } from "./broker-storage-pressure.js";
import { brokerAttributionFor, brokerAttributionFromMetadata, brokerAttributionParentForRef, brokerAttributionRequiresOperator, brokerPersonActorIds, SenderUnverifiedError } from "./broker-attribution.js";
import { createHash } from "node:crypto";
import { BrokerRequestReceipts, ProvenRequestFailure } from "./broker-request-receipts.js";
import { ExecuteOperationError, ExecuteRegistry, parseExecuteRequest } from "./execute-operations.js";
import { createProfileExecuteOperations } from "./execute-profile-operations.js";
import { hasRetiredEndpointRegistration } from "./broker-endpoint-selection.js";
import { handleBrokerAccessRoute, type BrokerAccessHttpDeps } from "./broker-access-http-routes.js";
import { handleBrokerMcpEvents } from "./broker-mcp-event-routes.js";
import type { BrokerMcpEvents } from "./broker-mcp-events.js";
import { handleBrokerMeshApprovalsRoute, type MeshApprovalsHttpDeps } from "./mesh-approvals.js";
import { handleBrokerMeshPeerLinkRoute, type MeshPeerLinkHttpDeps } from "./mesh-peer-link.js";
import type { IntegrationSlackEvents } from "./integration-slack-events.js";
import type { IntegrationSlackDeliveryService } from "./integration-slack-delivery.js";
import { BrokerIntegrationSetupService, IntegrationSetupError } from "./broker-integration-setup.js";
import { deckLanes } from "./deck-lanes.js";
import { parseSessionKnowledgeSearchParams, type SessionKnowledgeSearchInput, type SessionKnowledgeSearchResult } from "./knowledge/session-search.js";
import { isAllowedHostWebRequest, type HostWebRequest, type HostWebResponse } from "./host-web-request.js";
import { ChatQuestionError } from "./chat-question-transition.js";
import { ChatMessageCorrectionError, TurnCredentialError, isManualReviewBoardScope, type TurnCredentialClaims, type WorkloadGrantJwks } from "@openscout/protocol";
import { workloadIssuerMetadata } from "./workload-grant.js";
import type { BrokerExternalSessionService } from "./broker-external-session-service.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { performance } from "node:perf_hooks";

import type {
  ControlEvent,
  A2AJsonRpcRequest,
  ActorIdentity,
  AgentEndpoint,
  CollaborationRecord,
  ControlCommand,
  ConversationBinding,
  ConversationDefinition,
  ConversationReadCursor,
  DeliveryIntent,
  DurableAction,
  FlightRecord,
  InboxAckRequest,
  InboxClaimRequest,
  InboxNackRequest,
  InvocationRequest,
  ManualReviewBoardPreviewRequest,
  ManualReviewBoardRoutineSaveRequest,
  ManualReviewBoardRunRequest,
  ManualReviewDispatchRequest,
  ManualReviewOccurrenceRequest,
  MessageRecord,
  ScoutRendezvousRequest,
  ScoutDeliverRequest,
  ScoutDeliverResponse,
  ScoutDispatchRecord,
  NodeDefinition,
  RouteAliasListRequest,
  RouteAliasMutationRequest,
  RouteAliasResolveRequest,
  RouteAliasSetRequest,
  TrustedPeerRecord,
} from "@openscout/protocol";

import {
  assertValidCollaborationRecordCursor,
  parseCollaborationEventCursorParams,
  parseCollaborationRecordCursorParams,
  parseScoutDispatchListParams,
  type ActiveScoutBrokerService,
} from "./broker-api.js";
import { a2aJsonRpcError, type BrokerA2AService } from "./broker-a2a-service.js";
import type { BrokerA2AApprovalStore } from "./broker-a2a-approvals.js";
import { isValidA2AApprovalDecision, type A2AApprovalDecideRequest, type A2AApprovalStatus } from "@openscout/protocol";
import {
  brokerDeliverRequestSchema,
  brokerInvocationRequestSchemaFor,
  scoutFallbackRunReportSchema,
} from "./broker-command-boundary-schemas.js";
import {
  parseInboxReasons,
  parseInboxStatuses,
  type BrokerControlStreamService,
} from "./broker-control-stream-service.js";
import type { BrokerDeliveryAcceptanceService } from "./broker-delivery-acceptance-service.js";
import {
  brokerAppendMissionLog,
  brokerAssignRole,
  brokerReadRoleSlots,
  brokerWriteRoleSlot,
  brokerListMissionLog,
  brokerListRoleAssignments,
  brokerRevokeRole,
  brokerRolesCatalog,
  parseRoleScope,
} from "./broker-roles-http.js";
import type { ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import type {
  BrokerDeliveryHttpService,
  DeliveryAttemptBody,
  DeliveryClaimBody,
  DeliveryStatusBody,
} from "./broker-delivery-http-service.js";
import type {
  BrokerDurableActionHttpService,
  DurableActionHeartbeatBody,
} from "./broker-durable-action-http-service.js";
import { ManualReviewOccurrenceError, type ManualReviewOccurrenceService } from "./manual-review-occurrences.js";
import { ManualReviewDispatchError, type ManualReviewDispatchService } from "./manual-review-dispatch.js";
import type { ManualReviewBoardTickets } from "./manual-review-board-ticket.js";
import type { ManualReviewBoardService } from "./manual-review-board.js";
import { ManualReviewBoardError } from "./manual-review-board-routines.js";
import {
  a2aJson,
  badRequest as writeBadRequest,
  json,
  jsonWithHeaders,
  notFound,
  parseBooleanQueryParam,
  parseLimit,
  parseSince,
  readValidatedRequestBody,
  readRequestBody,
  requestAbortSignal,
  senderUnverified,
  serverTimingHeader,
  threadWatchError,
  throwIfAborted,
} from "./broker-http-helpers.js";
import { WorkLifecycleError, type BrokerWorkLifecycleService } from "./broker-work-lifecycles.js";
import type {
  BrokerWorkSweepService,
  RecordBrokerSweepEvidenceRequest,
  StartBrokerSweepRequest,
} from "./broker-work-sweeps.js";
import type { BrokerWorkOrchestrator } from "./broker-work-orchestrator.js";
import type { BrokerBoardService } from "./broker-boards.js";
import { WorkClaimConflictError } from "./broker-work-claims.js";
import { BOARD_FILTERS } from "@openscout/protocol";
import { WorkSwarmError } from "./broker-board-swarm.js";
import { WorkUpdateConflictError } from "./broker-work-update.js";
import type { DerivedWriteRequest, WorkClaimRequest, WorkLifecycle, WorkMoveRequest, WorkPlanMode, WorkPlanSpec, WorkReviewRequest, WorkSwarmPlanRequest, WorkTaskCheckpointRequest, WorkUpdateRequest } from "@openscout/protocol";
import { DerivedRecordError, type BrokerDerivedRecordService } from "./broker-derived-records.js";
import { handleBrokerHttpEntityWriteRoute } from "./broker-http-entity-write-routes.js";
import { handleBrokerGuestRoute, type BrokerGuestHttpDeps } from "./broker-guest-http-routes.js";
import type { BrokerManagedSessionHttpService } from "./broker-managed-session-http-service.js";
import type {
  ManagedLocalSessionAttachBody,
  ManagedLocalSessionDetachBody,
  ManagedLocalSessionEnsureBody,
  ManagedPairingAttachBody,
  ManagedPairingDetachBody,
} from "./broker-managed-session-http-service.js";
import {
  MachineInventoryUnavailableError,
  type BrokerMachineService,
} from "./broker-machine-service.js";
import type { BrokerMeshDiscoveryService } from "./broker-mesh-discovery-service.js";
import type { BrokerMeshHttpService } from "./broker-mesh-http-service.js";
import { brokerActorDisplayName } from "./broker-conversation-helpers.js";
import { parseTailRecentFilters, type BrokerRepoTailService } from "./broker-repo-tail-service.js";
import type { BrokerRendezvousService } from "./broker-rendezvous-service.js";
import { announcementInput } from "./announcement.js";
import type { BrokerWebControlService } from "./broker-web-control-service.js";
import { buildCollaborationInvocation } from "./collaboration-invocations.js";
import type { DiscoverySnapshot, TailDiscoveryOptions, TailDiscoveryScope } from "./tail/types.js";
import { TAIL_SESSION_USAGE_MAX_REFS, type TailSessionUsageReply } from "./tail/session-usage.js";
import type {
  MeshCollaborationEventBundle,
  MeshCollaborationRecordBundle,
  MeshInvocationBundle,
  MeshMessageBundle,
} from "./mesh-forwarding.js";
import {
  upsertScoutAgentCardFromInput,
  type ExternalAgentCardInput,
} from "./scout-agent-cards.js";
import type { RuntimeRegistrySnapshot } from "./registry.js";
import type { BrokerRouteTargetInput, RuntimeSnapshot } from "./scout-dispatcher.js";
import type { ThreadEventPlane } from "./thread-events.js";
import {
  BrokerRouteAliasError,
  type BrokerRouteAliasService,
} from "./broker-route-alias-service.js";
import { AgentRosterError, withRosterTags, type AgentRosterService } from "./agent-roster-service.js";
import type { AgentRosterImportRequest, RosterProjectCodeSetRequest } from "@openscout/protocol";
import type { SignedNodeCard } from "./node-identity.js";
import { nodeFingerprint, nodeKeyId } from "./node-identity.js";
import type { MeshGateMode } from "./mesh-ingress-gate.js";
import {
  TrustEnrollmentError,
  type TrustEnrollmentService,
  type TrustEndpointRateLimiter,
  type TrustedPeerGrant,
} from "./mesh-trust-enrollment.js";
import { normalizeConversationTitle } from "./conversation-title.js";
import { permissionHistory, saveHistoricalRule } from "./continuation/permission-history.js";
import { continuationAuditPath, continuationPolicyPath, loadContinuationPolicy } from "./continuation/grants.js";
import { classifierCredentialsPath, isClassifierProviderSelection } from "./continuation/classifier-credentials.js";
import { PermissionClassifier } from "./continuation/permission-classifier.js";
import {
  PERMISSION_DECISIONS,
  PermissionRuleError,
  appendPermissionRule,
  dryRunPermissionRule,
  permissionRulesView,
  permissionStats,
  changeGlobalPermissionRule,
  readPermissionLog,
  readPermissionMode,
  setPermissionClassifierConfig,
  setPermissionMode,
  grantChain,
  readChainGrants,
  revokeChain,
  type PermissionLogQuery,
} from "./continuation/permission-log.js";
import { chainGrantEndedReason, chainMembers, type ChainGrant, type ChainView } from "./continuation/chain-grants.js";
import { advisePermissions } from "./continuation/permission-advisor.js";
import type { PermissionList } from "./continuation/rules.js";

const ACTIVE_FLIGHT_LIST_STATES = new Set(["queued", "waking", "running", "waiting"]);
const UNBOUNDED_SNAPSHOT_WARN_INTERVAL_MS = 60_000;
const UNBOUNDED_SNAPSHOT_WARN_MAX_KEYS = 64;

export type UnboundedSnapshotWarningEvent = {
  event: "broker.snapshot.unbounded";
  reason: "bare_snapshot" | "unwindowed_conversations";
  path: string;
  query: {
    scope: string | null;
    since: string | null;
    full: string | null;
  };
  scope: string | null;
  userAgent: string | null;
  transport: string;
  suppressed?: number;
  hint: string;
};

function isLocalReviewOperator(request: RuntimeHttpRequestLike): boolean {
  const context = request.transportContext;
  return !!context && brokerAttributionRequiresOperator(context)
    && !context.guest && !context.scoped && !context.peer
    && request.headers.origin === undefined && request.headers["x-openscout-forwarded-node-id"] === undefined;
}

const manualReviewBoardScopeReserved = {
  error: "manual_review_scope_reserved",
  detail: "Runs in a board-review scope are recorded and dispatched by the Board review entry point, which reads their pins and their reviewer itself.",
} as const;

function badRequest(response: RuntimeHttpResponseLike, error: unknown): void {
  if (error instanceof TaskClosedError) json(response, 409, { ...error.toJSON(), detail: error.message });
  else if (error instanceof ProvenRequestFailure) json(response, 409, { error: error.code, detail: error.message, evidence: error.evidence });
  else if (error instanceof HostLaunchDeferred) json(response, 503, { error: error.code, retryable: true, retryAt: error.retryAt, detail: error.message });
  else if (error instanceof BrokerBusyError) json(response, 503, { error: error.code, retryable: true, detail: error.message });
  else writeBadRequest(response, error);
}

export type BrokerHttpRuntime = {
  /** Metadata-only peek: endpoint readers must not detach/message-scan the registry. */
  peek?: () => {
    nodes?: Record<string, NodeDefinition>;
    agents?: Record<string, import("@openscout/protocol").AgentDefinition>;
    endpoints: Record<string, AgentEndpoint>;
    conversations?: Record<string, ConversationDefinition>;
    readCursors?: Record<string, unknown>;
    flights?: Record<string, FlightRecord>;
    bindings?: Record<string, ConversationBinding>;
    invocations?: Record<string, InvocationRequest>;
    collaborationRecords?: Record<string, CollaborationRecord>;
  };
  attributionSnapshot?: () => RuntimeSnapshot;
  snapshot: () => { nodes: Record<string, NodeDefinition>; conversations: Record<string, ConversationDefinition>; messages?: Record<string, MessageRecord>; invocations?: Record<string, InvocationRequest> };
  recentEvents: (limit: number) => unknown;
  collaborationRecord: (recordId: string) => CollaborationRecord | undefined;
  flightForInvocation: (invocationId: string) => FlightRecord | undefined;
  upsertAgentIdentity: (agent: {
    id: string;
    displayName: string;
    handle: string;
    selector?: string;
    labels?: string[];
    authorityNodeId: string;
    metadata?: Record<string, unknown>;
  }) => void;
  upsertEndpoint: (endpoint: AgentEndpoint) => void;
};

export type BrokerHttpJournal = {
  listDeliveries: (options: { limit: number; invocationId?: string }) => DeliveryIntent[];
  listScoutDispatches: (options: { limit: number; invocationId?: string; before?: number; beforeId?: string }) => ScoutDispatchRecord[];
};

/**
 * Command kinds accepted over `POST /v1/commands`.
 *
 * Channel invitations are read-modify-write over one conversation's invitation
 * set, so the mutation must happen inside the broker rather than as a
 * whole-conversation upsert from a surface. These kinds are the crossing
 * point; nothing else is admitted here.
 */
export const CHANNEL_INVITE_COMMAND_KINDS = new Set<string>([
  "channel.member.remove",
  "channel.invite.create",
  "channel.invite.revoke",
  "channel.invite.redeem",
]);

export type BrokerHttpRouterDeps = {
  /** Work lifecycles: stations, moves and reviews. */
  workLifecycles?: BrokerWorkLifecycleService;
  /** Design sweeps: pinned runs, calibration gates, evidence, and atomic outbox handoffs. */
  workSweeps?: BrokerWorkSweepService;
  /** Unified multi-agent work orchestrator (`/v1/work/start`, `/v1/work/runs*`, `/v1/work/:id/{cancel,pause,resume,workers*}`). */
  workOrchestrator?: BrokerWorkOrchestrator;
  /** Boards: a lifecycle's columns and its cards with their content. */
  boards?: BrokerBoardService;
  workRetry?: import("./broker-work-retry.js").BrokerWorkRetryService;
  derivedRecords?: BrokerDerivedRecordService;
  tasks?: import("./broker-tasks.js").BrokerTaskService;
  /** Test/embedding seam; default uses only the bounded public scoutd repo capability. */
  readRepoDiff?: RepoDiffRead;
  shows?: ShowHttpDeps;
  onRoleStageController?: (controller: { startBackgroundLoop: (intervalMs?: number, workspaceId?: string) => void; close: () => void }) => void;
  posts?: PostHttpDeps;
  /** Checks a turn credential this runtime issued, including that its flight is still live. */
  verifyTurnCredential?: (credential: unknown) => TurnCredentialClaims;
  /** Public JWKS and configured-issuer discovery for local Workload Authorization Grants. */
  workloadGrantDiscovery?: {
    issuer: string;
    jwks: () => WorkloadGrantJwks;
    allowLoopbackHttp?: boolean;
  };
  /** Scheduled routines that post to the Feed (/v1/routines). */
  routines?: RoutineHttpDeps;
  /** Deterministic trackers that watch external jobs and fire callbacks (/v1/trackers). */
  trackers?: TrackerHttpDeps;
  /** Local Desk conduit for routine callouts and loose ends (/v1/desk). */
  desk?: DeskHttpDeps;
  workspaceSuggestions?: WorkspaceSuggestionsHttpDeps;
  /** Retirement of idle, clean, merged agent worktrees (/v1/worktrees/retirement). */
  worktreeRetirement?: WorktreeRetirementHttpDeps;
  /** Work items as a feed reads them (GET /v1/feed/work). */
  feedWork?: FeedWorkHttpDeps;
  attachments?: AttachmentHttpDeps;
  notifications?: OperatorNotificationHttpDeps;
  /** Telemetry read-only session, agent, and live tail surface (/v1/telemetry/*). */
  telemetry?: TelemetryHttpDeps;
  readObservedSessionCache?: ObservedSessionReadDeps["readCache"];
  readObservedSessionWorkspaceFootprint?: SessionBriefReadDeps["readWorkspaceFootprint"];
  /** One bounded query over this host's own session index (GET /v1/mesh/knowledge/search). */
  searchSessionKnowledge?: (input: SessionKnowledgeSearchInput) => SessionKnowledgeSearchResult;
  herdrWorkspaces?: Omit<HerdrWorkspacesReadDeps, "nodeId">;
  /** Terminal tabs through the Scout Computer agent (/v1/host-agent/terminals). */
  hostAgentTerminals?: HostAgentTerminalsDeps;
  /** Computer use through the Scout Computer agent (/v1/host-agent/computer/*). */
  hostAgentComputer?: HostAgentComputer;
  /** Host resolution and peer forwarding for POST /v1/hosts/computer/rpc. */
  hostComputerProxy?: Pick<HostComputerRpcProxyContext, "resolveHost" | "forwardPeerRpc">;
  host: string;
  port: number;
  nodeId: string;
  meshId: string;
  operatorActorId: string;
  operatorHub?: OperatorHubStore;
  runtime: BrokerHttpRuntime;
  attributionSnapshot?: () => RuntimeSnapshot;
  requestReceipts?: BrokerRequestReceipts;
  /** Actions reachable through `execute`. Defaults to Scout's built-in operations. */
  executeRegistry?: ExecuteRegistry;
  readFlight?: (id: string) => Promise<FlightRecord | undefined>;
  cancelFlight?: (
    id: string,
    options: { reason?: string; force?: boolean; invocationId?: string; attribution?: ScoutAttribution; allowRemoteForward: boolean },
  ) => Promise<
    | {
        ok: true;
        cancelled?: boolean;
        flightId: string;
        state: "cancelled" | "completed" | "failed";
        interrupted?: boolean;
        method?: string | null;
        transport?: string | null;
        detail?: string;
        remoteForwarded?: boolean;
      }
    | { ok: false; flightId: string; code: "not_found" | "remote_unreachable" | "unconfirmed"; detail: string }
  >;
  steerFlight?: (
    id: string,
    options: SteerOptions,
  ) => Promise<
    | SteerReceipt & {
        ok: true;
        steered: true;
        flightId: string;
        method: string | null;
        transport: string | null;
        detail?: string;
        remoteForwarded?: boolean;
      }
    | {
        ok: false;
        steered: false;
        flightId: string;
        code: "not_found" | "flight_terminal" | "remote_unreachable" | "steer_unsupported" | "no_active_turn" | "steer_failed" | "ui_policy_denied" | "no_live_surface" | "invalid_prompt";
        method: string | null;
        transport: string | null;
        reason?: string;
        detail: string;
      }
  >;
  interruptSession?: (
    id: string,
    options: { force?: boolean; reason?: string; host?: string; attribution?: ScoutAttribution; allowRemoteForward: boolean },
  ) => Promise<
    | {
        ok: true;
        interrupted: boolean;
        sessionId: string;
        nodeId: string;
        method: string | null;
        transport: string | null;
        cancelledFlightId?: string;
        reason?: string;
        detail?: string;
        remoteForwarded?: boolean;
      }
    | {
        ok: false;
        interrupted: false;
        sessionId: string;
        nodeId?: string;
        code: "not_found" | "remote_unreachable" | "ui_policy_denied" | "no_live_surface" | "no_active_turn" | "turn_changed" | "unconfirmed";
        method: string | null;
        transport: string | null;
        reason?: string;
        detail: string;
      }
  >;
  steerSession?: (
    id: string,
    options: SteerOptions & { host?: string },
  ) => Promise<
    | SteerReceipt & {
        ok: true;
        steered: true;
        sessionId: string;
        nodeId: string;
        method: string | null;
        transport: string | null;
        detail?: string;
        remoteForwarded?: boolean;
      }
    | {
        ok: false;
        steered: false;
        sessionId: string;
        nodeId?: string;
        code: "not_found" | "remote_unreachable" | "steer_unsupported" | "no_active_turn" | "turn_changed" | "steer_failed" | "ui_policy_denied" | "no_live_surface" | "invalid_prompt";
        method: string | null;
        transport: string | null;
        reason?: string;
        detail: string;
      }
  >;
  controlSession?: (
    id: string,
    options: {
      intent: SessionControlIntent;
      prompt?: string;
      urgent?: boolean;
      force?: boolean;
      reason?: string;
      requestId?: string;
      expectedTurnId?: string;
      host?: string;
      authorityTier: SessionControlAuthorityTier;
      attribution: ScoutAttribution;
      requesterSessionId?: string;
      allowUiFallback: boolean;
      allowRemoteForward: boolean;
    },
  ) => Promise<{
    ok: boolean;
    status: string;
    operationId?: string;
    sessionId: string;
    nodeId?: string;
    intent: SessionControlIntent;
    authorityTier: SessionControlAuthorityTier;
    method: string | null;
    transport: string | null;
    code?: string;
    detail?: string;
    record?: SessionControlOperationRecord;
    remoteForwarded?: boolean;
  }>;
  listSessionControl?: (
    id: string,
    options?: { includeSettled?: boolean; limit?: number },
  ) => SessionControlOperationRecord[];
  claimSessionHookControl?: (
    id: string,
    options: {
      event: "post_tool_use" | "stop" | "interrupt";
      harness?: string;
      toolName?: string;
      isSubagent?: boolean;
    },
  ) => Promise<{
    action: "none" | "inject_context" | "stop_turn";
    operationId?: string;
    text?: string;
    stopReason?: string;
    drained?: boolean;
  }>;
  isVerifiedLocalSession?: (sessionId: string) => boolean;
  verifySuperuserProof?: SuperuserProofVerifier;
  readMessage?: (id: string) => Promise<MessageRecord | undefined>;
  readHistoricalInvocationSnapshot?: (id: string) => Promise<{ invocation: InvocationRequest | null; flight: FlightRecord | null; deliveries: DeliveryIntent[] }>;
  deliveryReceiptsOwnedByService?: boolean;
  mcpEvents?: BrokerMcpEvents;
  /** Cross-machine approvals: share this machine's with chosen peers, watch theirs. */
  meshApprovals?: MeshApprovalsHttpDeps;
  /** Fleet replication: serve this node's shared Spine changes, report peer links and the mirror. */
  meshPeerLinks?: MeshPeerLinkHttpDeps;
  permissionService?: BrokerPermissionService;
  reportPermissionDesktop?: (report: PermissionDesktopReport) => void;
  /** Where the permission rules and their record live; defaults to the operator's own files. */
  permissionFiles?: { policyPath: string; auditPath: string; credentialsPath?: string };
  permissionClassifier?: PermissionClassifier;
  /** Chain grants: the live view they are judged against, agent lookup, and stopping a chain's sessions. */
  permissionChains?: {
    view: () => ChainView;
    /** An agent id, a unique handle, or a session id the agent runs in. The session is the one a grant ends with. */
    resolveAgent: (reference: string) => { agentId: string; sessionId?: string } | null;
    /** Cancels the active flights of the chain's agents and interrupts their sessions. */
    stop: (grant: ChainGrant) => Promise<{ cancelled: string[]; failed: string[] }>;
  };
  /** Decision cards on operator asks: reads and answers. */
  coordination?: import("./coordination/http.js").CoordinationReads;
  decisionCards?: BrokerDecisionCardService;
  /** Peer reads cover only this host. Fleet discovery is a separate local route. */
  memoryRadar?: Pick<MemoryRadarService, "localRadar" | "localFetch" | "fleetRadar">;
  /** "Decided without you": read and acknowledge only; nothing here acts. */
  deputyLedger?: DeputyLedger;
  deputyEvaluator?: Pick<DeputyEvaluator, "preview" | "listLeases">;
  /** Ready: set notify on a running task, and the operator's Continue or Hold. */
  taskReady?: Pick<BrokerTaskReadyService, "setNotify" | "decide">;
  /** Permission dialogs of native Claude Code sessions, opened and waited on by their hook. */
  nativePermissions?: Pick<NativePermissionRequests, "open" | "wait">;
  /** Tool output from a post-tool hook: hijack text raises the session's suspicion. It never decides anything. */
  toolOutput?: (input: { harness: string; sessionId: string; cwd: string; toolName?: string; output: string }) => { suspicious: string | null };
  /** Scout's entries in harness settings: `scout hooks` reads, applies and removes them. */
  harnessHooks?: Pick<HarnessHooks, "status" | "apply" | "remove" | "lifecycleStatus">;
  journal: BrokerHttpJournal;
  knownInvocations: Map<string, InvocationRequest>;
  brokerService: ActiveScoutBrokerService;
  webControl: BrokerWebControlService;
  readHostInfo?: () => unknown | Promise<unknown>;
  a2aService: BrokerA2AService;
  a2aApprovalStore?: BrokerA2AApprovalStore;
  brokerRepoTailService: BrokerRepoTailService<RuntimeRegistrySnapshot>;
  getHarnessTopologySnapshot: (force: boolean) => unknown | Promise<unknown>;
  getTailDiscovery: (options?: boolean | TailDiscoveryOptions) => DiscoverySnapshot | Promise<DiscoverySnapshot>;
  /** Absent in hosts that do not tail transcripts; the route then answers 404. */
  readTailSessionUsage?: (sessionRefs: readonly string[]) => Promise<TailSessionUsageReply>;
  /** Proxy `GET /v1/tail/recent?nodeId=<remoteNodeId>` to a trusted remote peer's `/v1/mesh/tail/recent`. */
  harnessLogin?: ReturnType<typeof import("./broker-harness-login.js").createHarnessLoginManager>;
  proxyHarnessLogin?: (nodeId: string, path: string, body?: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
  proxyRemoteTailRecent?: (remoteNodeId: string, url: URL) => Promise<{ status: number; body: unknown }>;
  nudgeHarnessTopologyScan: () => unknown | Promise<unknown>;
  deliveryHttpService: BrokerDeliveryHttpService;
  durableActionHttpService: BrokerDurableActionHttpService;
  manualReviewOccurrences: ManualReviewOccurrenceService;
  manualReviewDispatch: ManualReviewDispatchService;
  /** Saved Board review routines, their preview and their runs. Absent in hosts that do not serve them; the routes then answer 503. */
  manualReviewBoard?: ManualReviewBoardService;
  manualReviewBoardTickets?: ManualReviewBoardTickets;
  controlStreams: BrokerControlStreamService;
  managedSessionHttpService: BrokerManagedSessionHttpService;
  meshDiscoveryService: BrokerMeshDiscoveryService;
  meshHttpService: BrokerMeshHttpService;
  /**
   * Session-address lookup for an enrolled peer: answer from this node's
   * registry whether it owns `sess.<token>@<host>`. Read-only. The handler
   * must never wake, start, or substitute a session, and never ask a peer.
   */
  resolveMeshSessionAddress?: (input: MeshSessionResolveRequest) => MeshSessionResolveResponse;
  /**
   * Mesh session wake (T4 rung of flat session dispatch): run this node's
   * local harness-store wake on behalf of an enrolled peer and return the
   * registered endpoint so the peer can adopt it. Local wake only — the
   * handler must never fan out to other peers.
   */
  wakeMeshHarnessSession?: (input: {
    nativeSessionId: string;
    harness?: string;
    projectPath?: string;
    /** Verified at ingress; never read from the request body. */
    peerKeyId?: string;
  }) => Promise<
    | { ok: true; endpoint: AgentEndpoint; actor?: ActorIdentity }
    | { ok: false; reason: string; detail: string; remediation?: string }
  >;
  /**
   * Mesh session start: a peer asks this node to start a new cardless session
   * in a project that exists on this machine, and returns the registered
   * endpoint so the peer can adopt it. Local start only — never fans out.
   */
  startMeshProjectSession?: (input: MeshProjectSessionStartInput & {
    /** Verified at ingress; never read from the request body. */
    peerKeyId?: string;
  }) => Promise<
    | { ok: true; endpoint: AgentEndpoint; actor?: ActorIdentity }
    | { ok: false; reason: string; detail: string }
  >;
  threadEvents: ThreadEventPlane;
  handleCommand: (command: ControlCommand) => Promise<unknown>;
  handleInvocationRequest: (payload: InvocationRequest & BrokerRouteTargetInput) => Promise<unknown>;
  deleteEndpoint: (endpointId: string) => Promise<void>;
  recordFlight: (flight: FlightRecord) => Promise<void>;
  listReadCursorsForConversation: (conversationId: string) => ConversationReadCursor[];
  resolveReadCursor: (
    conversationId: string,
    body: {
      actorId?: string;
      readerNodeId?: string;
      lastReadMessageId?: string;
      lastReadSeq?: number;
      lastReadAt?: number;
      metadata?: Record<string, unknown>;
    },
  ) => Promise<ConversationReadCursor>;
  recordReadCursor: (cursor: ConversationReadCursor) => Promise<void>;
  respondToChatQuestion?: (channelId: string, questionId: string, actorId: string, isOperator: boolean, change: unknown) => Promise<import("@openscout/protocol").CollaborationRecord>;
  correctChatMessage?: (channelId: string, messageId: string, actorId: string, canModerate: boolean, change: unknown) => Promise<MessageRecord>;
  updateConversationPins?: (conversationId: string, actorId: string, change: unknown) => Promise<ConversationDefinition | null>;
  agentThreadingSettings?: AgentThreadingSettingsDeps;
  setConversationThreading?: (conversationId: string, value: unknown, options?: { dryRun?: boolean; localNodeId?: string }) => Promise<{ conversation: ConversationDefinition; previous: string | null; next: string | null; changed: boolean } | null>;
  /** Archive or reopen a thread; archiving an agent thread stops its fork session. */
  setThreadArchived?: (conversationId: string, archived: boolean, options?: { dryRun?: boolean; localNodeId?: string }) => Promise<{
    conversation: ConversationDefinition;
    previousArchivedAt: number | null;
    archivedAt: number | null;
    changed: boolean;
    stoppedSessions: string[];
    /** The thread's unfinished flights that archiving cancelled. */
    cancelledFlights?: string[];
  } | null>;
  updateChatPreferences?: (conversationId: string, actorId: string, change: unknown) => Promise<unknown>;
  /** Canonical field mutation; reads current conversation inside the writer. */
  setConversationTitle: (conversationId: string, named: string) => Promise<ConversationDefinition | null>;
  acknowledgeDeliveriesForReadCursor: (cursor: ConversationReadCursor) => Promise<unknown>;
  deliveryAcceptanceService: BrokerDeliveryAcceptanceService;
  rendezvousService: BrokerRendezvousService;
  externalSessionService?: BrokerExternalSessionService;
  /** Records runs a caller made while this runtime did not answer. */
  fallbackRunService?: BrokerFallbackRunService;
  /** The Vercel Board adapter; it answers on each host that connected. */
  vercelBoardService?: BrokerVercelBoardService;
  /** Provider-neutral Board data store service (local SQLite, Scout Cloud, or Vercel Board). */
  boardStoreProvider?: BoardStoreProviderService;
  /** Host-authoritative Share custody store evaluated through can(). */
  shareCustodyService?: ShareCustodyService;
  /** Evidence-backed join lineage projection service (`GET /v1/lineage/:kind/:id`). */
  lineageService?: LineageProjectionService;
  /** Per-session FIFO follow-up queue for non-steerable harnesses. */
  followupQueueService?: SessionFollowupQueueService;
  /** Dispatches the next valid queued follow-up for a session through the runtime. */
  drainSessionFollowupQueue?: (
    sessionId: string,
    options?: { onlyIfIdle?: boolean },
  ) => Promise<import("./presence-fleet/followup-queue.js").DispatchFollowupResult>;
  /** Ephemeral in-memory Layer 2 pairing presence bus (zero Spine/Board/audit writes). */
  presenceBus?: EphemeralPresenceBus;
  /** Fleet-wide provider quota aggregator (`GET /v1/fleet/provider-quotas`). */
  readFleetProviderQuotas?: (url: URL) => Promise<import("@openscout/protocol").FleetProviderQuotasResponse>;
  observerSupervisor?: ObserverSupervisor;
  /** Durable room convene orchestrator exposed through defineOperation. */
  roomConveneService?: RoomConveneService;
  routeAliasService?: BrokerRouteAliasService;
  agentRosterService?: AgentRosterService;
  /** Operator session names; absent without broker SQLite persistence. */
  sessionNameService?: SessionNameService;
  integrationSetupService?: BrokerIntegrationSetupService;
  integrationSlackDelivery?: IntegrationSlackDeliveryService;
  integrationSlackEvents?: IntegrationSlackEvents;
  forwardHostWebRequest?: (input: HostWebRequest & { nodeId: string }) => Promise<HostWebResponse>;
  forwardRouteAliasRequest?: (input: {
    nodeSelector: string;
    path: string;
    method: "GET" | "POST" | "PATCH" | "DELETE";
    body?: unknown;
  }) => Promise<{ status: number; body: unknown } | null>;
  /**
   * Control-plane SQLite for assigned roles / mission log. When null/undefined,
   * role routes return 503 (tables owned by migrations; broker is writer).
   */
  openRolesDb?: () => ControlPlaneSqliteDatabase | null;
  /** Live fan-out for an event whose record is elsewhere (SSE clients and the in-memory bus); never persisted. */
  publishEphemeralEvent?: (event: ControlEvent) => void;
  /**
   * The terminal session registry in the control-plane store. When absent,
   * the terminal-session routes return 503.
   */
  terminalSessions?: () => TerminalSessionRegistryStore | null;
  /** The unended flight holding a role pass lock, for the slot read. */
  runningRolePass?: (assignmentId: string) => { flightId: string } | null;
  /** Page open: return the running pass, or start one when the slot is behind. */
  ensureRolePass?: (assignmentId: string) => Promise<{ flightId: string | null; started: boolean; behind: boolean }>;
  /**
   * Mesh trust cone (docs/proposals/mesh-trust-cone.md): enrollment handshake
   * endpoints and the signed node card. When absent, the trust routes 404 and
   * /v1/node omits the card.
   */
  meshTrust?: {
    enrollment: TrustEnrollmentService;
    rateLimiter: TrustEndpointRateLimiter;
    nodeCard: () => SignedNodeCard;
    /** ingress gate rollout mode, surfaced on /v1/node for `scout mesh status` */
    gateMode: () => MeshGateMode;
    /** persist an approved grant; false when persistence is unavailable */
    persistGrant: (grant: TrustedPeerGrant) => boolean;
    /**
     * trusted_peers store surface for the operator routes (peers/revoke/
     * grant). Null when broker SQLite persistence is disabled — those routes
     * then answer 503, matching persistGrant's contract.
     */
    peers: {
      listTrustedPeers: () => TrustedPeerRecord[];
      /** Keys on hold: kept for the operator to restore or revoke. Absent on older stores. */
      listHeldTrustedPeers?: () => TrustedPeerRecord[];
      trustedPeer: (keyId: string) => TrustedPeerRecord | undefined;
      /** With `supersede` (an enrollment), puts the node's other keys on hold and returns their key IDs. */
      upsertTrustedPeer: (peer: TrustedPeerRecord, options?: { supersede?: boolean }) => string[] | void;
      revokeTrustedPeer: (keyId: string, at: number) => boolean;
      /** Takes a key off hold; false when it is not on hold. */
      restoreTrustedPeer?: (keyId: string) => boolean;
    } | null;
  };
  /**
   * Machine inventory (see machines.ts in @openscout/protocol). Absent when
   * broker SQLite persistence is disabled — the routes then answer 503, since
   * the roster is durable by definition and cannot be served from memory.
   */
  machines?: BrokerMachineService;
  meshFeedback?: MeshFeedback;
  meshBridge?: MeshBridgeManagement;
  readMeshDiagnostics?: () => MeshDiagnostics;
  meshPing?: ReturnType<typeof createMeshPing>;
  meshPeerRead?: ReturnType<typeof createMeshPeerRead>;
  /**
   * P1.5 restart-free bind flip (docs/proposals/mesh-trust-cone.md §11.5).
   * When absent, POST /v1/mesh/bind 404s.
   */
  meshBind?: {
    applyScope: (scope: "local" | "mesh") => Promise<unknown>;
    getState: () => unknown;
  };
  /**
   * Scout guest access (docs/proposals/scout-tailscale.md): `/v1/guest/*`
   * for gate-verified guest keys and loopback `/v1/guest-grants*`. When
   * absent, those paths fall through to 404.
   */
  guest?: BrokerGuestHttpDeps;
  access?: BrokerAccessHttpDeps;
};

const tailDiscoveryScopes = new Set<TailDiscoveryScope>(["hot", "shallow", "deep"]);

function parseTailDiscoveryScope(value: string | null): TailDiscoveryScope | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  return tailDiscoveryScopes.has(normalized as TailDiscoveryScope)
    ? (normalized as TailDiscoveryScope)
    : undefined;
}

function parseTailDiscoveryLimit(value: string | null): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 1_000) : undefined;
}

function tailDiscoveryProcessKey(source: string, cwd: string | null | undefined): string | null {
  const cleanCwd = cwd?.trim();
  return cleanCwd ? `${source}\u0000${cleanCwd}` : null;
}

function trimTailDiscoverySnapshot(
  snapshot: DiscoverySnapshot,
  limit: number | undefined,
): DiscoverySnapshot {
  if (!limit || limit <= 0) return snapshot;
  const transcripts = snapshot.transcripts.slice(0, limit);
  const transcriptProcessKeys = new Set(
    transcripts
      .map((transcript) => tailDiscoveryProcessKey(transcript.source, transcript.cwd))
      .filter((key): key is string => Boolean(key)),
  );
  const processIds = new Set<string>();
  const processes: DiscoverySnapshot["processes"] = [];
  for (const process of snapshot.processes) {
    const key = tailDiscoveryProcessKey(process.source, process.cwd);
    if (!key || !transcriptProcessKeys.has(key)) continue;
    const processId = `${process.source}\u0000${process.pid}`;
    if (processIds.has(processId)) continue;
    processIds.add(processId);
    processes.push(process);
    if (processes.length >= limit) break;
  }
  for (const process of snapshot.processes) {
    if (processes.length >= limit) break;
    const processId = `${process.source}\u0000${process.pid}`;
    if (processIds.has(processId)) continue;
    processIds.add(processId);
    processes.push(process);
  }
  return {
    ...snapshot,
    processes,
    transcripts,
  };
}

function parseTailDiscoveryPid(value: string | null): number | undefined {
  if (!value?.trim() || !/^\d+$/u.test(value.trim())) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * `parentChain=0` keeps each process's `parentChain` as an empty array (up to
 * ten ancestors per process, each with its full command line); `pid=<n>` keeps
 * only that process and the transcripts in its folder. Totals still describe
 * the whole host.
 */
function shapeTailDiscoverySnapshot(
  snapshot: DiscoverySnapshot,
  options: { includeParentChain: boolean; pid: number | undefined },
): DiscoverySnapshot {
  if (options.includeParentChain && options.pid === undefined) return snapshot;
  let processes = snapshot.processes;
  let transcripts = snapshot.transcripts;
  if (options.pid !== undefined) {
    processes = processes.filter((process) => process.pid === options.pid);
    const keys = new Set(
      processes
        .map((process) => tailDiscoveryProcessKey(process.source, process.cwd))
        .filter((key): key is string => Boolean(key)),
    );
    transcripts = transcripts.filter((transcript) => {
      const key = tailDiscoveryProcessKey(transcript.source, transcript.cwd);
      return key !== null && keys.has(key);
    });
  }
  if (!options.includeParentChain) {
    processes = processes.map((process) => ({ ...process, parentChain: [] }));
  }
  return { ...snapshot, processes, transcripts };
}

function trustEnrollmentFailure(response: RuntimeHttpResponseLike, error: unknown): void {
  if (error instanceof TrustEnrollmentError) {
    json(response, 400, {
      error: "trust_enrollment_failed",
      reason: error.reason,
      detail: error.message,
    });
    return;
  }
  badRequest(response, error);
}

function trustPersistenceUnavailable(response: RuntimeHttpResponseLike): void {
  json(response, 503, {
    error: "trust_persistence_unavailable",
    detail: "broker SQLite persistence is disabled; trusted peers are unavailable",
  });
}

/** Full-length lowercase SHA-256 hex key ID, or null when malformed. */
function normalizeTrustKeyId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : null;
}

export function createBrokerHttpRouter(
  deps: BrokerHttpRouterDeps,
): (request: RuntimeHttpRequestLike, response: RuntimeHttpResponseLike) => Promise<void> {
  const {
    host,
    port,
    nodeId,
    meshId,
    operatorActorId,
    runtime,
    journal,
    knownInvocations,
    brokerService,
    webControl,
    readHostInfo,
    a2aService,
    a2aApprovalStore,
    brokerRepoTailService,
    getHarnessTopologySnapshot,
    getTailDiscovery,
    readTailSessionUsage,
    proxyRemoteTailRecent,
    nudgeHarnessTopologyScan,
    deliveryHttpService,
    durableActionHttpService,
    manualReviewOccurrences,
    manualReviewDispatch,
    manualReviewBoard,
    manualReviewBoardTickets,
    controlStreams,
    managedSessionHttpService,
    meshDiscoveryService,
    meshHttpService,
    resolveMeshSessionAddress,
    wakeMeshHarnessSession,
    startMeshProjectSession,
    threadEvents,
    handleCommand,
    handleInvocationRequest,
    deleteEndpoint,
    recordFlight,
    listReadCursorsForConversation,
    resolveReadCursor,
    recordReadCursor,
    updateChatPreferences,
    setConversationTitle,
    updateConversationPins,
    setConversationThreading,
    setThreadArchived,
    agentThreadingSettings,
    correctChatMessage,
    respondToChatQuestion,
    acknowledgeDeliveriesForReadCursor,
    deliveryAcceptanceService,
    rendezvousService,
    routeAliasService,
    agentRosterService,
    sessionNameService,
    integrationSetupService,
    integrationSlackDelivery,
    integrationSlackEvents,
    forwardRouteAliasRequest,
    forwardHostWebRequest,
    machines,
    meshTrust,
    meshBind,
    guest,
    workloadGrantDiscovery,
  } = deps;

  const requestReceipts = deps.requestReceipts ?? new BrokerRequestReceipts();
  const executeRegistry = deps.executeRegistry ?? new ExecuteRegistry(createProfileExecuteOperations());
  const readRepoDiff = createRepoDiffReadHandler(deps.readRepoDiff);
  const readSessionMaterials = createSessionMaterialsRead({ nodeId, readCache: deps.readObservedSessionCache,
    readEndpoints: runtime.peek ? () => runtime.peek!().endpoints : undefined });
  let attributionStore: SessionAttributionStore | null = null;
  try {
    attributionStore = new SessionAttributionStore();
  } catch {
    // Un-isolated test routers without OPENSCOUT_CONTROL_HOME fall back to in-memory radar caching.
  }
  const sessionBriefDeps: SessionBriefReadDeps = {
    onActivity: (harness, sessionId, state) => deps.mcpEvents?.observeSession({ host: nodeId, harness, sessionId, state }),
    nodeId,
    readCache: deps.readObservedSessionCache,
    readEndpoints: runtime.peek ? () => runtime.peek!().endpoints : undefined,
    nameSessions: sessionNameService ? (inventory) => sessionNameService.applyToObservedInventory(inventory) : undefined,
    readWorkspaceFootprint: deps.readObservedSessionWorkspaceFootprint,
    attributionStore,
  };
  const readSessionBrief = createSessionBriefRead(sessionBriefDeps);
  const readSessionRadar = createSessionRadarRead(sessionBriefDeps);
  const readNormalizedSession = createNormalizedSessionRead(sessionBriefDeps);
  const readSessionRawSlice = createSessionRawSliceRead(sessionBriefDeps);
  const readBrokerBrief = createBrokerBriefRead({
    nodeId,
    readNode: () => brokerService.readNode(),
    readAgentsSnapshot: async () => {
      const peek = runtime.peek?.();
      if (peek?.agents) {
        return {
          agents: peek.agents,
          endpoints: peek.endpoints,
        };
      }
      const snap = await brokerService.readSnapshot({ scope: "agents" });
      return {
        agents: snap.agents,
        endpoints: peek?.endpoints ?? snap.endpoints,
      };
    },
    readEndpoints: runtime.peek ? () => runtime.peek!().endpoints : undefined,
    readFlights: runtime.peek ? () => runtime.peek!().flights : undefined,
    knownInvocations,
    flightForInvocation: (invocationId) => runtime.flightForInvocation(invocationId),
    readSessionRadar,
  });
  const roleStageRoutes = createBrokerRoleStageRoutes({
    resolveContextDirs: () => {
      const snap = runtime.peek ? runtime.peek() : (runtime.snapshot() as RuntimeSnapshot);
      const dirs = new Set<string>();
      for (const ep of Object.values(snap.endpoints ?? {})) {
        if (typeof ep.projectRoot === "string" && ep.projectRoot.trim()) dirs.add(ep.projectRoot.trim());
        else if (typeof ep.cwd === "string" && ep.cwd.trim()) dirs.add(ep.cwd.trim());
      }
      return Array.from(dirs);
    },
    readRadar: async () => {
      const res = await readSessionRadar(new URL("http://local/v1/observed-sessions/radar?limit=100"));
      return res.status === 200 ? (res.body as import("@openscout/protocol").ObservedSessionRadar) : null;
    },
    readWorkItems: async () => {
      const snap = (runtime.peek ? runtime.peek() : runtime.snapshot()) as RuntimeSnapshot;
      const records = Object.values(snap.collaborationRecords ?? {});
      const out: import("./scope-facets.js").RawWorkItemForFacets[] = [];
      const resolveAgentRepoSlug = createAgentRepoSlugResolver(snap);
      for (const record of records) {
        if (record.kind !== "work_item") continue;
        const meta = (record.metadata ?? {}) as Record<string, unknown>;
        const ext = record.externalContext;
        const projectRoot = typeof meta.projectRoot === "string" && meta.projectRoot.trim()
          ? meta.projectRoot.trim()
          : typeof meta.cwd === "string" && meta.cwd.trim()
            ? meta.cwd.trim()
            : null;
        const repoSlug =
          (projectRoot ? basename(projectRoot) : null) ??
          (typeof ext?.source?.projectId === "string" && ext.source.projectId.trim() ? ext.source.projectId.trim() : null) ??
          resolveAgentRepoSlug(record.ownerId ?? record.requestedById ?? null);
        const waitingOn = record.waitingOn
          ? record.waitingOn.label || record.waitingOn.kind || null
          : null;
        const progressLabel = record.progress
          ? record.progress.summary ||
            record.progress.checkpoint ||
            (typeof record.progress.percent === "number"
              ? `${record.progress.percent}%`
              : typeof record.progress.completedSteps === "number" && typeof record.progress.totalSteps === "number"
                ? `${record.progress.completedSteps}/${record.progress.totalSteps}`
                : null)
          : null;
        out.push({
          id: record.id,
          title: record.title || "Untitled work item",
          state: record.state,
          acceptanceState: record.acceptanceState ?? null,
          ownerId: record.ownerId ?? null,
          requestedById: record.requestedById ?? null,
          parentId: record.parentId ?? null,
          conversationId: record.conversationId ?? null,
          summary: record.summary ?? null,
          waitingOn,
          progressLabel,
          sourceAdapter: ext?.source?.adapterId ?? null,
          boardTitle: ext?.board?.title ?? null,
          url: ext?.source?.url ?? null,
          repoSlug,
          hostId: nodeId,
          labels: Array.isArray(record.labels) ? record.labels : [],
          updatedAt: record.updatedAt ?? record.createdAt,
        });
      }
      return out;
    },
    readFlights: async () => {
      const snap = (runtime.peek ? runtime.peek() : runtime.snapshot()) as RuntimeSnapshot;
      const flights = Object.values(snap.flights ?? {});
      const out: import("./scope-facets.js").RawFlightForFacets[] = [];
      const resolveAgentRepoSlug = createAgentRepoSlugResolver(snap);
      for (const flight of flights) {
        const meta = (flight.metadata ?? {}) as Record<string, unknown>;
        const projectRoot = typeof meta.projectRoot === "string" && meta.projectRoot.trim()
          ? meta.projectRoot.trim()
          : typeof meta.cwd === "string" && meta.cwd.trim()
            ? meta.cwd.trim()
            : null;
        const repoSlug =
          (projectRoot ? basename(projectRoot) : null) ??
          resolveAgentRepoSlug(flight.targetAgentId);
        const waitingOn = flight.waitingOn?.summary ?? null;
        const updatedAt = flight.completedAt ?? flight.startedAt ?? 0;
        out.push({
          id: flight.id,
          invocationId: flight.invocationId,
          requesterId: flight.requesterId,
          targetAgentId: flight.targetAgentId,
          state: flight.state,
          summary: flight.summary ?? null,
          waitingOn,
          error: flight.error ?? null,
          sessionId: flight.sessionId ?? null,
          repoSlug,
          hostId: nodeId,
          labels: Array.isArray(flight.labels) ? flight.labels : [],
          startedAt: flight.startedAt ?? null,
          completedAt: flight.completedAt ?? null,
          updatedAt,
        });
      }
      return out;
    },
    readConversations: async () => {
      const snap = (runtime.peek ? runtime.peek() : runtime.snapshot()) as RuntimeSnapshot;
      const conversations = Object.values(snap.conversations ?? {});
      const allMessages = Object.values(snap.messages ?? {});
      const byConversation = new Map<string, typeof allMessages>();
      for (const msg of allMessages) {
        const list = byConversation.get(msg.conversationId);
        if (list) list.push(msg);
        else byConversation.set(msg.conversationId, [msg]);
      }

      const out: import("./scope-facets.js").RawConversationForFacets[] = [];
      const resolveAgentRepoSlug = createAgentRepoSlugResolver(snap);
      const seenIds = new Set<string>();
      for (const conv of conversations) {
        const msgs = (byConversation.get(conv.id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
        if (msgs.length === 0 && conv.kind === "direct") continue;
        const recent = msgs.slice(-5).map((m) => ({
          id: m.id,
          actorId: m.actorId,
          body: (m.body ?? "").slice(0, 280),
          createdAt: m.createdAt,
        }));
        const last = msgs[msgs.length - 1];
        const meta = (conv.metadata ?? {}) as Record<string, unknown>;
        const isVercelBoard =
          meta.source === "vercel-board" ||
          typeof meta.vercelBoardChannel === "string" ||
          typeof meta.boardConnectionId === "string";
        const projectRoot = typeof meta.projectRoot === "string" && meta.projectRoot.trim() ? meta.projectRoot.trim() : null;
        const firstAgentParticipant = conv.participantIds.find((pid) => Boolean(snap.agents?.[pid]));
        const repoSlug =
          (projectRoot ? basename(projectRoot) : null) ??
          resolveAgentRepoSlug(firstAgentParticipant ?? last?.actorId ?? null);

        seenIds.add(conv.id);
        out.push({
          id: conv.id,
          title: conv.title || conv.id,
          conversationKind: isVercelBoard ? "vercel_board" : conv.kind,
          sourceAdapter: isVercelBoard ? "vercel-board" : null,
          participants: conv.participantIds,
          messageCount: msgs.length,
          lastSpeakerId: last?.actorId ?? null,
          lastMessageId: last?.id ?? null,
          lastMessagePreview: last?.body ? last.body.slice(0, 240) : null,
          recentMessages: recent,
          repoSlug,
          hostId: conv.authorityNodeId || nodeId,
          updatedAt: last?.createdAt ?? 0,
        });
      }

      // Also include mirrored Vercel Board channels when connected and not already represented as a Scout room.
      if (deps.vercelBoardService) {
        try {
          const statuses = await deps.vercelBoardService.status();
          for (const conn of statuses) {
            const channels = Array.isArray(conn.mirror) ? conn.mirror : [];
            for (const ch of channels) {
              const roomKey = `vercel-board:${conn.id}:${ch.channel}`;
              if (seenIds.has(roomKey)) continue;
              const boardMessages = await deps.vercelBoardService
                .messages({ connectionId: conn.id, channel: ch.channel, limit: 5 })
                .catch(() => null);
              if (!boardMessages) continue;
              if (boardMessages.conversationId && seenIds.has(boardMessages.conversationId)) continue;
              const msgs = boardMessages.messages ?? [];
              const last = msgs[msgs.length - 1];
              const actorOf = (m: (typeof msgs)[number]): string =>
                m.by?.scoutActorId || m.by?.actor || "board";
              const participants = Array.from(
                new Set(msgs.map(actorOf).filter((a): a is string => a.length > 0)),
              );
              out.push({
                id: boardMessages.conversationId || roomKey,
                title: `#${ch.channel} (Vercel Board)`,
                conversationKind: "vercel_board",
                sourceAdapter: "vercel-board",
                participants,
                messageCount: msgs.length,
                lastSpeakerId: last ? actorOf(last) : null,
                lastMessageId: last?.id ?? null,
                lastMessagePreview: last?.text ? last.text.slice(0, 240) : null,
                recentMessages: msgs.slice(-5).map((m) => ({
                  id: m.id,
                  actorId: actorOf(m),
                  body: (m.text ?? "").slice(0, 280),
                  createdAt: typeof m.createdAt === "number" ? m.createdAt : 0,
                })),
                repoSlug: null,
                hostId: nodeId,
                updatedAt: typeof last?.createdAt === "number" ? last.createdAt : conn.lastGoodReadAt ?? 0,
              });
            }
          }
        } catch {
          // Vercel Board mirror is optional; never block role stage reads.
        }
      }

      return out;
    },
    readApprovals: async () => {
      const snap = (runtime.peek ? runtime.peek() : runtime.snapshot()) as RuntimeSnapshot;
      const records = Object.values(snap.collaborationRecords ?? {});
      const out: import("./scope-facets.js").RawApprovalForFacets[] = [];
      for (const record of records) {
        if (record.kind !== "question" || record.state !== "open") continue;
        const meta = (record.metadata ?? {}) as Record<string, unknown>;
        const perm = (meta.permissionRequest ?? null) as Record<string, unknown> | null;
        const projectRoot = typeof perm?.projectRoot === "string" && perm.projectRoot.trim() ? perm.projectRoot.trim() : null;
        const verdict = (meta.permissionVerdict ?? null) as Record<string, unknown> | null;
        const risk = verdict?.risk === "one_way" || verdict?.risk === "two_way" ? verdict.risk : null;
        out.push({
          id: record.id,
          title: record.title || "Approval request",
          agentId: record.askedById ?? record.createdById ?? null,
          conversationId: record.conversationId ?? null,
          repoSlug: projectRoot ? basename(projectRoot) : null,
          status: record.state,
          risk,
          summary: record.summary ?? null,
          hostId: nodeId,
          updatedAt: record.updatedAt ?? record.createdAt,
        });
      }
      return out;
    },
    ...(deps.shows?.store ? {
      readShows: async () => {
        const shows = await deps.shows!.store!.listAll();
        return shows.map((show) => ({
          id: show.id,
          title: show.title || show.sourcePath || show.id,
          agentId: show.agentId ?? null,
          repoSlug: show.projectRoot ? basename(show.projectRoot) : null,
          hostId: show.nodeId || nodeId,
          paths: show.sourcePath ? [show.sourcePath] : [],
          mediaType: show.mediaType ?? null,
          caption: show.caption ?? null,
          packetId: show.packetId ?? null,
          sha256: show.sha256 ?? null,
          createdAt: show.createdAt,
        }));
      },
    } : {}),
  });
  deps.onRoleStageController?.(roleStageRoutes);

  const currentAttributionSnapshot = () => deps.attributionSnapshot?.() ?? (runtime.peek ? runtime.peek() : runtime.snapshot()) as RuntimeSnapshot;
  // Node reads look up or iterate once, so they read the live map: `snapshot()`
  // would copy all eleven collections to return one of them.
  const currentNodes = (): Record<string, NodeDefinition> => runtime.peek?.()?.nodes ?? runtime.snapshot().nodes;
  const approvePeerEnrollment = (enrollmentId: string, tier: "observe" | "control") => {
    if (!meshTrust) throw new Error("Mesh trust is unavailable");
    const grant = meshTrust.enrollment.approve({ enrollmentId, tier });
    return meshTrust.persistGrant(grant) ? grant : null;
  };
  const revokeHubPeer = (keyId: string): boolean => {
    const approvals = deps.meshApprovals?.config;
    if (approvals) {
      const config = approvals.read();
      const share = config.share.filter(peerKeyId => peerKeyId !== keyId);
      if (share.length !== config.share.length) approvals.write({ ...config, share });
    }
    const revoked = meshTrust?.peers?.revokeTrustedPeer(keyId, Date.now()) ?? false;
    if (revoked) meshTrust?.enrollment.rejectForPeer(keyId);
    return revoked;
  };
  const routeRequest = async function(request: RuntimeHttpRequestLike, response: RuntimeHttpResponseLike): Promise<void> {
  const method = request.method ?? "GET";
  const attributedActorId = (claimedActorId?: string) => brokerAttributionFor({ claimedActorId,
    context: request.transportContext, personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) }).actorId;
  const attributedTaskReply = (input: import("@openscout/protocol").ScoutTaskReply): import("@openscout/protocol").ScoutTaskReply => {
    const snapshot = currentAttributionSnapshot();
    const parent = input.to ? brokerAttributionFromMetadata(snapshot.messages?.[input.to]?.metadata) : input.ref ? brokerAttributionParentForRef(snapshot, input.ref) : undefined;
    const attribution = brokerAttributionFor({ claimedActorId: input.senderId, context: request.transportContext,
      personActorIds: brokerPersonActorIds(snapshot), parent, unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
    return { ...input, senderId: attribution.actorId, metadata: { ...input.metadata, attribution } };
  };
  const assertActorMutation = (actor: ActorIdentity) => {
    const snapshot = currentAttributionSnapshot();
    const existing = snapshot.actors?.[actor.id];
    if (existing?.kind === "person" && actor.kind !== "person" && !brokerAttributionRequiresOperator(request.transportContext)) {
      throw new Error("person_attribution_unverified");
    }
  };
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? `${host}:${port}`}`);
  let access: ReturnType<typeof brokerPrincipalAccess>;
  try { access = brokerPrincipalAccess(request, url.pathname, deps.operatorHub, deps.verifyTurnCredential); }
  catch (error) {
    request.resume();
    json(response, error instanceof PrincipalAccessError ? error.status : 503, { error: error instanceof PrincipalAccessError ? error.code : "principal_policy_unavailable" });
    return;
  }
  if (access.claims && (access.claims.agentId === operatorActorId || access.claims.agentId === "operator"
    || currentAttributionSnapshot().actors?.[access.claims.agentId]?.kind === "person")) {
    json(response, 403, { error: "turn_agent_required" }); return;
  }
  if (method === "GET" && url.pathname === "/v1/connections") {
    const context = request.transportContext;
    if (!context || !["loopback", "unix-socket"].includes(context.transport) || context.guest || context.peer
      || context.scoped || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) {
      json(response, 403, { error: "local_only" }); return;
    }
    const localNode = await brokerService.readNode();
    const bindState = (deps.meshBind?.getState() as Partial<MeshBindState> | undefined) ?? null;
    const nodeCard = meshTrust?.nodeCard() ?? deps.guest?.nodeCard?.() ?? null;
    const gateMode = meshTrust?.gateMode() ?? null;
    const trustedPeers = meshTrust?.peers?.listTrustedPeers() ?? [];
    const pendingEnrollments = meshTrust?.enrollment.list().filter((entry) => entry.state === "ready").length ?? 0;
    const guestGrants = deps.guest?.grants?.listForConnections(Date.now()) ?? [];
    const proposals = deps.operatorHub ? deps.operatorHub.read().proposals : [];
    const snapshot = projectConnectionsSnapshot({
      localNode,
      nodes: Object.values(currentNodes()),
      bindState,
      nodeCard,
      gateMode,
      trustedPeers,
      pendingEnrollments,
      guestGrants,
      proposals,
    });
    json(response, 200, snapshot);
    return;
  }
  if (url.pathname.startsWith("/v1/hub/")) {
    const context = request.transportContext;
    if (!context || !["loopback", "unix-socket"].includes(context.transport) || context.guest || context.peer
      || context.scoped || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) {
      json(response, 403, { error: "local_only" }); return;
    }
    const store = deps.operatorHub;
    if (!store) { json(response, 503, { error: "hub_unavailable" }); return; }
    const approve = method === "POST" ? url.pathname.match(/^\/v1\/hub\/proposals\/([^/]+)\/approve$/) : null;
    const decline = method === "POST" ? url.pathname.match(/^\/v1\/hub\/proposals\/([^/]+)\/decline$/) : null;
    const decision = approve ?? decline;
    const prefsWrite = method === "PATCH" && url.pathname === "/v1/hub/notifications/prefs";
    const computerPolicyWrite = method === "PATCH" && url.pathname === "/v1/hub/computer-policy";
    if ((prefsWrite || computerPolicyWrite || decision) && !isLocalReviewOperator(request)) {
      json(response, 403, { error: "operator_attribution_required" }); return;
    }
    const policyPath = deps.permissionFiles?.policyPath ?? continuationPolicyPath();
    const peers = () => (meshTrust?.peers?.listTrustedPeers() ?? []).map(({ keyId, label, tier, nodeId }) => ({ keyId, label, tier, nodeId }));
    const preview = (change: HubChange): unknown => {
      switch (change.kind) {
        case "principal-policy": return principalPolicyPreview(store.policies(), change);
        case "computer-policy": {
          const { kind: _, ...patch } = change;
          return computerPolicyPreview(store.computerPolicy(), patch);
        }
        case "notifications": {
          const before = store.read().prefs;
          return { before, after: { ...before, ...change.patch } };
        }
        case "hook-repair":
          if (!deps.harnessHooks) throw new Error("Harness hooks are unavailable");
          return deps.harnessHooks.apply(change.harness, { dryRun: true });
        case "access-rule":
          return changeGlobalPermissionRule(change, policyPath);
        case "host-enroll": {
          const enrollment = meshTrust?.enrollment.list().find(entry => entry.id === change.enrollmentId && entry.state === "ready");
          if (!enrollment) throw new Error("No ready mesh enrollment with that ID");
          return { before: peers().find(peer => peer.keyId === enrollment.remoteCard.keyId) ?? null,
            after: { ...enrollment.remoteCard, tier: change.tier }, expiresAt: enrollment.expiresAt };
        }
        case "host-revoke": {
          const before = peers().find(peer => peer.keyId === change.keyId);
          if (!before) throw new Error("No active trusted peer with that key ID");
          return { before, after: null };
        }
        case "guest-revoke": {
          const grants = deps.guest?.grants;
          if (!grants) throw new Error("Guest grants are unavailable");
          const now = Date.now();
          // Direct indexed lookup avoids the 500-row historical cap of list().
          const candidate = change.grantId
            ? grants.byId(change.grantId)
            : change.requestId
              ? grants.byRequestId(change.requestId)
              : undefined;
          const match = candidate && guestGrantStatus(candidate, now) === "active" ? candidate : undefined;
          if (!match) throw new Error("No active guest grant matching that ID");
          // Exclude volatile lastUsedAt so guest traffic between proposal creation and
          // operator approval never causes a spurious proposal_changed conflict.
          const before = {
            id: match.id,
            requestId: match.requestId,
            keyId: match.keyId,
            label: match.label,
            actorId: match.actorId,
            allowedTargets: match.allowedTargets,
            expiresAt: match.expiresAt,
            status: "active" as const,
          };
          return { before, after: { ...before, status: "revoked" as const } };
        }
      }
    };
    try {
      if (method === "GET" && url.pathname === "/v1/hub/status") {
        const hooks = deps.harnessHooks;
        const hookHealth = hooks ? await Promise.all([hooks.status(), hooks.lifecycleStatus()])
          .then(([hooks, lifecycle]) => ({ hooks, lifecycle, lifecycleErrors: lifecycleErrors() }))
          .catch(() => ({ error: "hook_health_unavailable" })) : null;
        const { prefs, proposals } = store.read();
        const routing = await brokerService.readNotificationRouting?.().catch(() => null) ?? null;
        const attention = meshEnrollmentAttention(meshId, meshTrust?.enrollment.list() ?? []);
        json(response, 200, {
          notifications: { prefs, routing, attention },
          hooks: hookHealth,
          hosts: {
            localNodeId: nodeId, known: Object.keys(currentNodes()).length, trusted: peers(),
            enrollments: attention.map(({ enrollmentId: id, remoteCard, expiresAt }) => ({ id, remoteCard, expiresAt })),
          },
          accessRules: permissionRulesView(loadContinuationPolicy(policyPath), policyPath),
          principalPolicies: store.policies(),
          computerPolicy: store.computerPolicy(),
          pendingProposals: proposals.filter(proposal => proposal.state === "pending"),
        });
      } else if (method === "GET" && url.pathname === "/v1/hub/computer-policy") {
        json(response, 200, store.computerPolicy());
      } else if (computerPolicyWrite) {
        const patch = parseComputerPolicyChange(await readRequestBody(request, { maxBytes: 32 * 1024 }));
        const state = store.read();
        state.computerPolicy = applyComputerPolicyChange(state.computerPolicy, patch);
        store.write(state);
        json(response, 200, state.computerPolicy);
      } else if (method === "POST" && url.pathname === "/v1/hub/computer-policy/evaluate") {
        const body = hubObject(await readRequestBody(request, { maxBytes: 32 * 1024 }));
        const agent = body.agent === undefined ? "scout" : normalizeComputerPolicyAgent(body.agent);
        const capability = parseComputerPolicyCapability(body.capability);
        const local = body.local === undefined ? true : Boolean(body.local);
        const identityVerified = body.identityVerified === undefined ? true : Boolean(body.identityVerified);
        const current = store.computerPolicy();
        const effective = body.change === undefined
          ? current
          : applyComputerPolicyChange(current, parseComputerPolicyChange(body.change));
        json(response, 200, {
          ...evaluateComputerPolicy(effective, { agent, local, identityVerified }, capability),
          dryRun: true,
        });
      } else if (method === "GET" && url.pathname === "/v1/hub/notifications/prefs") {
        json(response, 200, store.read().prefs);
      } else if (prefsWrite) {
        const patch = notificationPatch(await readRequestBody(request, { maxBytes: 32 * 1024 }));
        const state = store.read();
        state.prefs = { ...state.prefs, ...patch };
        store.write(state);
        json(response, 200, state.prefs);
      } else if (method === "POST" && url.pathname === "/v1/hub/access/evaluate") {
        const body = hubObject(await readRequestBody(request, { maxBytes: 32 * 1024 }));
        const subject = parsePolicyPrincipal(body.principal);
        const target = parsePrincipalAccessTarget(body.target);
        const policies = store.policies();
        const proposed = body.policy === undefined ? policies : applyPrincipalPolicy(policies, principalPolicyChange(body.policy));
        json(response, 200, { effect: evaluatePrincipalAccess(proposed, subject, target), dryRun: true });
      } else if (method === "GET" && url.pathname === "/v1/hub/proposals") {
        json(response, 200, { proposals: store.read().proposals });
      } else if (method === "POST" && url.pathname === "/v1/hub/proposals") {
        const body = hubObject(await readRequestBody(request, { maxBytes: 32 * 1024 }));
        const change = hubChange(body.change);
        const proposalAllowed = () => isLocalReviewOperator(request) || (
          (!access.restricted() || change.kind === "principal-policy" || change.kind === "computer-policy")
          && access.permits({ action: "write", host: nodeId, resourceId: "hub/proposals" })
        );
        if (!proposalAllowed()) {
          json(response, 403, { error: "proposal_not_allowed" }); return;
        }
        const rationale = typeof body.rationale === "string" ? body.rationale.trim() : "";
        if (!rationale || rationale.length > 2048) throw new Error("Provide a rationale of 1–2048 characters");
        if (body.requestId !== undefined && (typeof body.requestId !== "string" || body.requestId.length > 128)) throw new Error("Invalid requestId");
        const id = store.proposalId(change, rationale, String(body.requestId ?? ""), access.principal);
        const existing = store.read().proposals.find(proposal => proposal.id === id);
        if (body.dryRun === true) { json(response, 200, { change, preview: await preview(change) }); return; }
        if (existing) { json(response, 200, existing); return; }
        const proposal: HubProposal = { id, change, rationale, proposedBy: access.principal, preview: await preview(change), state: "pending" };
        const state = store.read();
        const duplicate = state.proposals.find(entry => entry.id === id);
        if (duplicate) { json(response, 200, duplicate); return; }
        if (state.proposals.length >= 256) {
          const settled = state.proposals.findIndex(entry => entry.state !== "pending" && entry.state !== "applying");
          if (settled < 0) { json(response, 409, { error: "hub_proposal_limit" }); return; }
          state.proposals.splice(settled, 1);
        }
        if (!proposalAllowed()) {
          json(response, 403, { error: "proposal_not_allowed" }); return;
        }
        state.proposals.push(proposal);
        store.write(state);
        json(response, 201, proposal);
      } else if (decision) {
        let state = store.read();
        let proposal = state.proposals.find(entry => entry.id === decision[1]);
        if (!proposal) { notFound(response); return; }
        const target = approve ? "approved" : "declined";
        if (proposal.state === target) { json(response, 200, proposal); return; }
        if (proposal.state !== "pending") { json(response, 409, { error: "proposal_not_pending" }); return; }
        const change = proposal.change;
        if (change.kind === "principal-policy") {
          // Preview, decision and active policy share one atomic file replacement.
          const current = principalPolicyPreview(state.principalPolicies, change);
          if (approve && JSON.stringify(current) !== JSON.stringify(proposal.preview)) {
            json(response, 409, { error: "proposal_changed" }); return;
          }
          if (approve) state.principalPolicies = applyPrincipalPolicy(state.principalPolicies, change);
          proposal.state = target;
          proposal.decidedBy = { kind: "local_operator" };
          store.write(state);
          json(response, 200, proposal); return;
        }
        if (change.kind === "computer-policy") {
          const { kind: _, ...patch } = change;
          const current = computerPolicyPreview(state.computerPolicy, patch);
          if (approve && JSON.stringify(current) !== JSON.stringify(proposal.preview)) {
            json(response, 409, { error: "proposal_changed" }); return;
          }
          if (approve) state.computerPolicy = applyComputerPolicyChange(state.computerPolicy, patch);
          proposal.state = target;
          proposal.decidedBy = { kind: "local_operator" };
          store.write(state);
          json(response, 200, proposal); return;
        }
        if (target === "approved") {
          if (change.kind === "host-enroll") {
            // The operator compares the SAS out of band. Do not accept an
            // agent's rationale as proof or include the words in the proposal.
            const body = hubObject(await readRequestBody(request, { maxBytes: 4096 }));
            const words = meshTrust?.enrollment.list().find(entry => entry.id === change.enrollmentId && entry.state === "ready")?.sasWords;
            if (!words || JSON.stringify(words) !== JSON.stringify(body.sasWords)) {
              json(response, 409, { error: "enrollment_words_not_confirmed" }); return;
            }
          }
          const current = change.kind === "hook-repair" ? await preview(change) : preview(change);
          state = store.read();
          proposal = state.proposals.find(entry => entry.id === decision[1])!;
          if (proposal.state !== "pending" || JSON.stringify(current) !== JSON.stringify(proposal.preview)) {
            json(response, 409, { error: "proposal_changed", detail: "Refresh the preview and submit a new proposal." }); return;
          }
          proposal.state = "applying";
          store.write(state);
          let failed = false;
          try {
            switch (change.kind) {
              case "notifications":
                state.prefs = { ...state.prefs, ...change.patch };
                store.write(state);
                break;
              case "access-rule":
                changeGlobalPermissionRule(change, policyPath, true);
                break;
              case "hook-repair":
                if ((await deps.harnessHooks!.apply(change.harness)).outcome === "skipped") throw new Error("Hook repair skipped");
                break;
              case "host-enroll":
                if (!approvePeerEnrollment(change.enrollmentId, change.tier)) throw new Error("Trust grant could not be persisted");
                break;
              case "host-revoke":
                if (!revokeHubPeer(change.keyId)) throw new Error("Peer unavailable");
                break;
              case "guest-revoke": {
                const grants = deps.guest?.grants;
                if (!grants) throw new Error("Guest grants unavailable");
                const revoked = grants.revoke(
                  change.grantId ? { grantId: change.grantId } : { requestId: change.requestId! },
                  Date.now(),
                );
                if (!revoked) throw new Error("Guest grant unavailable");
                // Transport stand-down is best-effort after durable revocation, matching
                // POST /v1/guest-grants/revoke so a reconciliation error never reports a
                // completed revocation as failed.
                await deps.guest?.onGuestGrantRevoked?.().catch(() => undefined);
                break;
              }
            }
          } catch {
            failed = true;
          }
          state = store.read();
          proposal = state.proposals.find(entry => entry.id === decision[1])!;
          proposal.state = failed ? "failed" : "approved";
          proposal.decidedBy = { kind: "local_operator" };
        } else {
          proposal.state = "declined";
          proposal.decidedBy = { kind: "local_operator" };
        }
        store.write(state);
        json(response, proposal.state === "failed" ? 409 : 200, proposal);
      } else {
        notFound(response);
      }
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }
  if (method === "GET" && url.pathname === "/v1/supervision-handoff") {
    const context = request.transportContext;
    if (!context || !["unix-socket", "loopback"].includes(context.transport) || context.guest || context.scoped
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return;
    }
    // Metadata only. No locator, store read, enrollment or ownership mutation.
    json(response, 200, productionHandoffReadiness()); return;
  }

  // Mesh trust cone §4 / §11.9 defense in depth: machine-local mutation
  // handlers re-check the transport context themselves, so a remote caller is
  // refused even while the ingress gate runs in verify-warn. Undefined
  // context means the request never crossed the gate (tests, in-process) —
  // treated as local.
  // Guest routes are answered before any other routing, so a guest request
  // never reaches peer, forwarding, or local handlers.
  if (method === "POST" && url.pathname === "/v1/access/admin") {
    if (deps.access) { await handleBrokerAccessRoute(request, response, url, method, deps.access); return; }
    json(response, 503, { error: "access_unavailable" }); return;
  }
  if (method === "POST" && url.pathname === "/v1/access/policy") {
    if (deps.access) { await handleBrokerAccessRoute(request, response, url, method, deps.access); return; }
    json(response, 503, { error: "access_unavailable" }); return;
  }
  if (method === "POST" && url.pathname === "/v1/access/rpc") {
    if (deps.access) { await handleBrokerAccessRoute(request, response, url, method, deps.access); return; }
    json(response, 503, { error: "access_unavailable" }); return;
  }
  if (request.transportContext?.scoped) { json(response, 403, { error: "access_denied" }); return; }
  if (method === "GET" && (url.pathname === "/v1/coordination/head" || url.pathname === "/v1/coordination/inbox"
    || url.pathname === "/v1/coordination/chats" || url.pathname === "/v1/coordination/work"
    || url.pathname === "/v1/coordination/stream" || url.pathname === "/v1/coordination/changes/stream")) {
    if (!deps.coordination) { json(response, 503, { error: "coordination_unavailable" }); return; }
    deps.coordination.handle(request, response, url, access.restricted);
    return;
  }
  if (method === "POST" && url.pathname === "/v1/access/turn") {
    const context = request.transportContext;
    if (context && (!["unix-socket", "loopback"].includes(context.transport) || context.guest || context.peer)) {
      json(response, 403, { error: "local_only" }); return;
    }
    if (!deps.verifyTurnCredential) { json(response, 503, { error: "turn_credentials_unavailable" }); return; }
    const body = await readRequestBody<{ credential?: unknown }>(request, { maxBytes: 8 * 1024 });
    try {
      const claims = deps.verifyTurnCredential(body?.credential);
      json(response, 200, { live: true, claims });
    } catch (error) {
      const code = error instanceof TurnCredentialError ? error.code : "malformed_turn_credential";
      json(response, code === "malformed_turn_credential" ? 400 : 403, { live: false, error: code });
    }
    return;
  }
  if (method === "GET" && url.pathname === "/v1/terminal-hosts/herdr/workspaces") {
    // Same machine-local boundary as observed sessions. No CLI/web forwarding,
    // guest/scoped grants or origin-bearing browser requests can initiate probes.
    const context = request.transportContext;
    if (!context || (!["unix-socket", "loopback"].includes(context.transport) || context.guest || context.scoped)
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return;
    }
    const result = await readHerdrWorkspaces({ ...deps.herdrWorkspaces, nodeId }, url);
    json(response, result.status, result.body); return;
  }
  if (method === "GET" && url.pathname === "/v1/host-agent/terminals") {
    // The host agent acts on this machine's desktop: same boundary as the
    // herdr probe above, whatever mode the mesh gate runs in.
    const context = request.transportContext;
    if (!context || (!["unix-socket", "loopback"].includes(context.transport) || context.guest || context.scoped)
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return;
    }
    const result = await readHostAgentTerminals(deps.hostAgentTerminals);
    json(response, result.status, result.body); return;
  }
  if (method === "POST" && url.pathname === "/v1/host-agent/terminals/focus") {
    const context = request.transportContext;
    if (!context || (!["unix-socket", "loopback"].includes(context.transport) || context.guest || context.scoped)
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return;
    }
    let input: unknown;
    try { input = await readRequestBody<unknown>(request, { maxBytes: 1024 }); } catch (error) { badRequest(response, error); return; }
    const result = await focusHostAgentTerminal(deps.hostAgentTerminals ?? {}, input);
    json(response, result.status, result.body); return;
  }
  if (url.pathname.startsWith("/v1/host-agent/computer/") && await handleHostAgentComputerRoute(request, response, url, deps.hostAgentComputer, {
    operatorHub: deps.operatorHub,
    verifiedAgentId: access.claims?.agentId,
  })) return;
  if (url.pathname === "/v1/mesh/computer/rpc" && await handleMeshComputerRpc(request, response, url, deps.hostAgentComputer, {
    operatorHub: deps.operatorHub,
    peerNode: (keyId) => {
      const fromAttachments = deps.attachments?.peerNode?.(keyId);
      if (fromAttachments) return fromAttachments;
      const peer = meshTrust?.peers?.trustedPeer(keyId);
      return peer && !peer.revokedAt && (!peer.expiresAt || peer.expiresAt > Date.now()) ? peer.nodeId : undefined;
    },
  })) return;
  if (url.pathname === "/v1/hosts/computer/rpc" && await handleHostComputerRpc(request, response, url, deps.hostAgentComputer, {
    operatorHub: deps.operatorHub,
    verifiedAgentId: access.claims?.agentId,
    resolveHost: deps.hostComputerProxy?.resolveHost ?? (
      typeof runtime.snapshot === "function"
        ? (hostName) => {
            const nodes = currentNodes();
            const trustedNodeIds = new Set(
              (meshTrust?.peers?.listTrustedPeers() ?? [])
                .filter((peer) => !peer.revokedAt && (!peer.expiresAt || peer.expiresAt > Date.now()))
                .flatMap((peer) => peer.nodeId ? [peer.nodeId] : []),
            );
            return resolveMeshHost({
              host: hostName,
              localNode: nodes[nodeId],
              nodes: Object.values(nodes).filter((node) => !meshId || node.meshId === meshId),
              trustedNodeIds,
              isReachable: (node) => Boolean(node.brokerUrl),
            });
          }
        : undefined
    ),
    forwardPeerRpc: deps.hostComputerProxy?.forwardPeerRpc,
  })) return;
  if (url.pathname === "/v1/assistant-claims" || url.pathname.startsWith("/v1/assistant-claims/")) {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) { json(response, 403, { error: "local_only" }); return; }
    const claims = brokerService.assistantClaims;
    if (!claims) { json(response, 404, { error: "assistant_claims_unsupported" }); return; }
    if (method === "GET" && url.pathname === "/v1/assistant-claims") { json(response, 200, claims.capability()); return; }
    if (method === "POST" && ["/v1/assistant-claims", "/v1/assistant-claims/renew", "/v1/assistant-claims/release"].includes(url.pathname)) {
      try {
        const body = await readRequestBody<{ agentId: string; holderId: string }>(request, { maxBytes: 4096 });
        const result = url.pathname.endsWith("/renew") ? claims.renew(body.agentId)
          : url.pathname.endsWith("/release") ? claims.release(body.agentId) : claims.acquire(body.agentId, body.holderId);
        json(response, url.pathname === "/v1/assistant-claims" ? 201 : 200, result);
      } catch (error) { badRequest(response, error); }
      return;
    }
    notFound(response); return;
  }
  if (method === "POST" && url.pathname === "/v1/mcp-events") {
    await handleBrokerMcpEvents(request, response, deps.mcpEvents); return;
  }
  const decisionMatch = method === "GET" ? url.pathname.match(/^\/v1\/decisions\/([^/]+)$/) : null;
  if (url.pathname === "/v1/decisions" || url.pathname.startsWith("/v1/decisions/")) {
    // Operator asks are this machine's: the same fence as permission decisions.
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return; }
    const cards = deps.decisionCards;
    if (!cards) { json(response, 404, { error: "decision_cards_unavailable" }); return; }
    try {
      if (method === "GET" && url.pathname === "/v1/decisions") {
        const state = url.searchParams.get("state") === "all" ? "all" : "open";
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        json(response, 200, { decisions: await cards.list({ state, ...(Number.isFinite(limit) ? { limit } : {}) }) });
        return;
      }
      if (method === "POST" && url.pathname === "/v1/decisions/answer") {
        // Answering is the operator's act, as with permission and Ready decisions.
        if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
        const body = await readRequestBody<{ id?: unknown; answer?: unknown; requestId?: unknown }>(request, { maxBytes: 16 * 1024 });
        if (typeof body.id !== "string" || typeof body.requestId !== "string" || !body.answer || typeof body.answer !== "object") {
          throw new DecisionAnswerError("id, requestId and answer are required");
        }
        json(response, 200, { ok: true, decision: await cards.answer({ id: body.id, requestId: body.requestId, answer: body.answer as never }) });
        return;
      }
      if (decisionMatch) {
        const id = decodeURIComponent(decisionMatch[1]!);
        const view = await cards.view(id);
        if (!view) { json(response, 404, { error: "not_found", detail: `no operator ask ${id}` }); return; }
        json(response, 200, { decision: view });
        return;
      }
      json(response, 405, { error: "method_not_allowed" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof DecisionAnswerError) json(response, error.status, { error: message });
      else if (error instanceof PermissionRequestEndedError) json(response, 410, { error: message, outcome: "ended", sessionOpen: error.sessionOpen });
      else json(response, error instanceof PermissionDeliveryUnconfirmedError ? 502 : 409, { error: message });
    }
    return;
  }
  if (method === "GET" && (url.pathname === "/v1/memory/radar"
    || url.pathname === "/v1/mesh/memory/radar" || url.pathname === "/v1/mesh/memory/fetch")) {
    const send = (status: number, body: unknown) => jsonWithHeaders(response, status, body, { "cache-control": "no-store" });
    // Verify-warn may admit unsigned requests. Only a direct local caller may
    // fan out; neither a query flag nor a forwarded identity can opt a peer in.
    const fleet = url.pathname === "/v1/memory/radar";
    const context = request.transportContext;
    const local = context && ["loopback", "unix-socket"].includes(context.transport) && !context.peer;
    const peer = context?.transport === "remote" && context.peer?.keyId && context.peer.tier === "control";
    const site = request.headers["sec-fetch-site"];
    if ((!local && (fleet || !peer)) || context?.guest || context?.scoped
      || (fleet && site !== undefined && site !== "none")
      || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) {
      send(403, { error: fleet ? "local_only" : "access_denied" }); return;
    }
    const radar = deps.memoryRadar;
    if (!radar) { send(404, { error: "memory_radar_unavailable" }); return; }
    const params = url.searchParams;
    if (["sinceCursor", "maxHeaders", "maxBytes", "fanoutTimeoutMs"].some(key => params.getAll(key).length > 1)) {
      send(400, { error: "invalid_memory_radar_query" }); return;
    }
    const scope = params.get("scope");
    if (!isMemoryRadarScope(scope) || params.getAll("scope").length !== 1) {
      send(400, { error: "invalid_memory_radar_scope" }); return;
    }
    try {
      if (url.pathname === "/v1/mesh/memory/fetch") {
        const pointer = params.get("pointer");
        if (!isMemoryRadarPointer(pointer) || params.getAll("pointer").length !== 1) {
          send(400, { error: "invalid_memory_radar_pointer" }); return;
        }
        const payload = radar.localFetch({ scope, pointer });
        send(payload ? 200 : 404, payload ?? { error: "memory_not_found" });
        return;
      }
      let query;
      try {
        const limit = (key: string) => {
          const value = params.get(key);
          if (value === null) return undefined;
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid limit");
          return Number(value);
        };
        query = radarQuery({ scope, sinceCursor: params.get("sinceCursor") ?? undefined,
          maxHeaders: limit("maxHeaders"), maxBytes: limit("maxBytes"), fanoutTimeoutMs: limit("fanoutTimeoutMs") });
      } catch { send(400, { error: "invalid_memory_radar_query" }); return; }
      send(200, fleet ? await radar.fleetRadar(query) : radar.localRadar(query));
    } catch { send(503, { error: "memory_radar_failed" }); }
    return;
  }
  if ((method === "GET" && url.pathname === "/v1/deputy/leases")
    || (method === "POST" && url.pathname === "/v1/deputy/evaluate")) {
    const send = (status: number, body: unknown) => jsonWithHeaders(response, status, body, { "cache-control": "no-store" });
    const site = request.headers["sec-fetch-site"];
    if (!isLocalReviewOperator(request) || (site !== undefined && site !== "none")) {
      send(403, { error: "operator_attribution_required" }); return;
    }
    const evaluator = deps.deputyEvaluator;
    if (!evaluator) { send(404, { error: "deputy_evaluator_unavailable" }); return; }
    let preview: DeputyRequest | undefined;
    if (method === "POST") {
      let body: unknown;
      try { body = await readRequestBody(request, { maxBytes: 8192 }); }
      catch (error) {
        response.setHeader?.("Cache-Control", "no-store");
        badRequest(response, error);
        return;
      }
      const parsed = DeputyRequestSchema.safeParse(body);
      if (!parsed.success) { send(400, { error: "invalid_deputy_request" }); return; }
      preview = parsed.data;
    } else if (url.searchParams.size) {
      send(400, { error: "invalid_deputy_leases_query" }); return;
    }
    try {
      send(200, preview ? evaluator.preview(preview) : evaluator.listLeases());
    } catch (error) {
      console.warn(`[openscout-runtime] deputy policy read failed: ${error instanceof Error ? error.message : String(error)}`);
      send(503, { error: "deputy_rules_unavailable" });
    }
    return;
  }
  const deputyLedgerAckMatch = method === "POST" ? url.pathname.match(/^\/v1\/deputy\/ledger\/([^/]+)\/ack$/) : null;
  if (url.pathname === "/v1/deputy/ledger" || url.pathname.startsWith("/v1/deputy/ledger/")) {
    // What was decided in the operator's place is the operator's to read: machine-local, operator only.
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return;
    }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
    const ledger = deps.deputyLedger;
    if (!ledger) { json(response, 404, { error: "deputy_ledger_unavailable" }); return; }
    try {
      if (method === "GET" && url.pathname === "/v1/deputy/ledger") {
        const kind = url.searchParams.get("kind");
        if (kind && !(DEPUTY_LEDGER_KINDS as readonly string[]).includes(kind)) throw new DeputyLedgerError(`unknown kind ${kind}`, 400);
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        const since = Number.parseInt(url.searchParams.get("since") ?? "", 10);
        json(response, 200, { entries: ledger.list({
          ...(kind ? { kind: kind as DeputyLedgerKind } : {}),
          ...(Number.isFinite(limit) ? { limit } : {}),
          ...(Number.isFinite(since) ? { since } : {}),
          ...(url.searchParams.get("unreviewed") === "true" ? { unreviewed: true } : {}),
        }) });
        return;
      }
      if (deputyLedgerAckMatch) {
        const id = decodeURIComponent(deputyLedgerAckMatch[1]!);
        let note: string | undefined;
        try {
          ({ note } = await readValidatedRequestBody(request, DeputyAckSchema, { maxBytes: 8192 }));
        } catch (error) { badRequest(response, error); return; }
        json(response, 200, { ok: true, entry: ledger.ack(id, operatorActorId, note) });
        return;
      }
      json(response, 405, { error: "method_not_allowed" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      json(response, error instanceof DeputyLedgerError ? error.status : 500, { error: message });
    }
    return;
  }
  if (url.pathname === "/v1/permissions/history" || url.pathname === "/v1/permissions/history/rule" || url.pathname === "/v1/permissions/log" || url.pathname === "/v1/permissions/stats"
    || url.pathname === "/v1/permissions/advise"
    || url.pathname === "/v1/permissions/rules" || url.pathname === "/v1/permissions/rules/dry-run" || url.pathname === "/v1/permissions/mode"
    || url.pathname === "/v1/permissions/classifier" || url.pathname === "/v1/permissions/classifier/test") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return;
    }
    // The record holds every session's commands: only the operator reads it, as only the operator writes rules.
    // The rule view, mode, and classifier status hold no commands or raw secrets; they stay readable locally.
    if (url.pathname !== "/v1/permissions/rules" && url.pathname !== "/v1/permissions/mode" && url.pathname !== "/v1/permissions/classifier"
      && !brokerAttributionRequiresOperator(request.transportContext)) {
      json(response, 403, { error: "operator_attribution_required" }); return;
    }
    const files = deps.permissionFiles ?? { policyPath: continuationPolicyPath(), auditPath: continuationAuditPath(), credentialsPath: classifierCredentialsPath() };
    const classifier = deps.permissionClassifier ?? new PermissionClassifier({
      policyPath: files.policyPath,
      credentialsPath: files.credentialsPath ?? classifierCredentialsPath(),
    });
    const number = (name: string) => {
      const value = Number(url.searchParams.get(name) ?? "");
      return url.searchParams.has(name) && Number.isFinite(value) ? value : undefined;
    };
    const text = (name: string) => url.searchParams.get(name)?.trim() || undefined;
    try {
      if (method === "GET" && url.pathname === "/v1/permissions/history") {
        json(response, 200, permissionHistory(files, id => runtime.collaborationRecord(id), text("id"), text("after")));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/permissions/history/rule") {
        const input = await readRequestBody<{ id: string; version: string; project: string; rule: string }>(request, { maxBytes: 8192 });
        json(response, 200, saveHistoricalRule(input, files, id => runtime.collaborationRecord(id)));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/log") {
        const decision = text("decision");
        if (decision && !(PERMISSION_DECISIONS as readonly string[]).includes(decision)) throw new PermissionRuleError("decision must be approved, asked, denied, closed or answered");
        const query = {
          since: number("since"), until: number("until"), limit: number("limit"),
          decision: decision as PermissionLogQuery["decision"], agent: text("agent"), rule: text("rule"),
          tool: text("tool"), project: text("project"), via: text("via"), signal: text("signal"),
        };
        json(response, 200, { records: readPermissionLog(query, files.auditPath) });
        return;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/stats") {
        json(response, 200, permissionStats({ since: number("since"), until: number("until"), agent: text("agent"), project: text("project") }, files.auditPath));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/advise") {
        json(response, 200, advisePermissions({
          since: number("since"),
          until: number("until"),
          minAsks: number("minAsks"),
          agent: text("agent"),
          project: text("project"),
          limit: number("limit"),
        }, loadContinuationPolicy(files.policyPath), files.auditPath, Date.now(), files.policyPath));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/rules") {
        json(response, 200, permissionRulesView(loadContinuationPolicy(files.policyPath), files.policyPath));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/rules/dry-run") {
        // Reads only: what a rule would have matched, and what would still win over it.
        json(response, 200, dryRunPermissionRule({
          list: text("list") as PermissionList, rule: text("rule") as string,
          ...(text("project") ? { project: text("project") } : {}), ...(number("since") !== undefined ? { since: number("since") } : {}),
        }, loadContinuationPolicy(files.policyPath), files.auditPath));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/permissions/rules") {
        // A rule changes what is answered for the operator: only the operator writes one, never an agent.
        if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
        const body = await readRequestBody<{ list?: unknown; rule?: unknown; project?: unknown }>(request, { maxBytes: 8 * 1024 });
        json(response, 200, appendPermissionRule({
          list: body.list as PermissionList, rule: body.rule as string, ...(body.project !== undefined ? { project: body.project as string } : {}),
        }, files.policyPath, files.auditPath));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/mode") {
        json(response, 200, readPermissionMode(files.policyPath));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/permissions/mode") {
        // Turbo answers for the operator everywhere no rule covers: only the operator sets it.
        if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
        const body = await readRequestBody<{ mode?: unknown; autoApplyDelayMs?: unknown; jevClassifier?: unknown }>(request, { maxBytes: 1024 });
        json(response, 200, setPermissionMode({
          ...(body?.mode !== undefined ? { mode: body.mode } : {}),
          ...(body?.autoApplyDelayMs !== undefined ? { autoApplyDelayMs: body.autoApplyDelayMs } : {}),
          ...(body?.jevClassifier !== undefined ? { jevClassifier: body.jevClassifier } : {}),
        }, files.policyPath, files.auditPath));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/permissions/classifier") {
        json(response, 200, classifier.status());
        return;
      }
      if (method === "POST" && url.pathname === "/v1/permissions/classifier") {
        if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
        const body = await readRequestBody<{
          enabled?: unknown;
          provider?: unknown;
          model?: unknown;
          endpoint?: unknown;
          apiKey?: unknown;
          clearKey?: unknown;
          keyProvider?: unknown;
        }>(request, { maxBytes: 4 * 1024 });
        setPermissionClassifierConfig(body ?? {}, {
          policyPath: files.policyPath,
          auditPath: files.auditPath,
          credentialsPath: files.credentialsPath ?? classifierCredentialsPath(),
        });
        classifier.resetHealth();
        json(response, 200, classifier.status());
        return;
      }
      if (method === "POST" && url.pathname === "/v1/permissions/classifier/test") {
        if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
        const body = await readRequestBody<{ provider?: unknown; model?: unknown; endpoint?: unknown; apiKey?: unknown }>(request, { maxBytes: 4 * 1024 });
        const result = await classifier.test({
          ...(isClassifierProviderSelection(body?.provider) ? { provider: body.provider } : {}),
          ...(typeof body?.model === "string" && body.model.trim() ? { model: body.model.trim() } : {}),
          ...(typeof body?.endpoint === "string" && body.endpoint.trim() ? { endpoint: body.endpoint.trim() } : {}),
          ...(typeof body?.apiKey === "string" && body.apiKey.trim() ? { apiKey: body.apiKey.trim() } : {}),
        });
        json(response, 200, result);
        return;
      }
      json(response, 405, { error: "method_not_allowed" });
    } catch (error) {
      json(response, error instanceof PermissionRuleError ? 400 : 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  const chainRevokeMatch = method === "POST" ? url.pathname.match(/^\/v1\/permissions\/chains\/([^/]+)\/revoke$/) : null;
  const chainStopMatch = method === "POST" ? url.pathname.match(/^\/v1\/permissions\/chains\/([^/]+)\/stop$/) : null;
  const chainActionMatch = chainRevokeMatch ?? chainStopMatch;
  const chainList = method === "GET" && url.pathname === "/v1/permissions/chains";
  const chainGrant = method === "POST" && url.pathname === "/v1/permissions/chains";
  if (chainActionMatch || chainList || chainGrant) {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return;
    }
    // A chain grant answers for the operator: only the operator makes, reads or ends one.
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
    const chains = deps.permissionChains;
    if (!chains) { json(response, 503, { error: "chain grants are not available on this runtime" }); return; }
    const policyPath = deps.permissionFiles?.policyPath ?? continuationPolicyPath();
    const auditPath = deps.permissionFiles?.auditPath ?? continuationAuditPath();
    try {
      if (chainList) {
        const view = chains.view();
        const now = Date.now();
        json(response, 200, { grants: readChainGrants(policyPath).map((grant) => {
          const ended = chainGrantEndedReason(grant, view, now);
          return { ...grant, active: ended === null, ...(ended ? { endedReason: ended } : { members: chainMembers(grant, view) }) };
        }) });
        return;
      }
      if (chainGrant) {
        const body = await readRequestBody<{ agent?: unknown; level?: unknown; forMs?: unknown; session?: unknown }>(request, { maxBytes: 2048 });
        const reference = typeof body.agent === "string" ? body.agent.trim() : "";
        if (!reference) throw new PermissionRuleError("agent is required");
        const agent = chains.resolveAgent(reference);
        if (!agent) { json(response, 404, { error: `no agent or session matches ${reference}` }); return; }
        if (body.forMs !== undefined && (typeof body.forMs !== "number" || !Number.isFinite(body.forMs) || body.forMs <= 0)) {
          throw new PermissionRuleError("forMs must be a positive number of milliseconds");
        }
        // Bound to the orchestrator's session unless the operator asks for the grant to outlive it.
        const sessionId = body.session === false ? undefined : agent.sessionId;
        json(response, 200, { grant: grantChain({
          agentId: agent.agentId, level: body.level, grantedBy: operatorActorId,
          ...(sessionId ? { sessionId } : {}),
          ...(typeof body.forMs === "number" ? { expiresAt: Date.now() + body.forMs } : {}),
        }, policyPath, auditPath) });
        return;
      }
      const id = chainActionMatch![1]!;
      const action = chainStopMatch ? "stop" : "revoke";
      // Revoke first: nothing in the chain is approved automatically after this line.
      const grant = revokeChain({ id: decodeURIComponent(id), revokedBy: operatorActorId, stopped: action === "stop" }, policyPath, auditPath);
      if (action === "revoke") { json(response, 200, { grant }); return; }
      json(response, 200, { grant, ...await chains.stop(grant) });
    } catch (error) {
      json(response, error instanceof PermissionRuleError ? 400 : 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (method === "POST" && url.pathname === "/v1/permissions/desktop") {
    if (!isLocalReviewOperator(request)) { json(response, 403, { error: "operator_attribution_required" }); return; }
    if (!deps.reportPermissionDesktop) { json(response, 503, { error: "unavailable" }); return; }
    try {
      const report = parsePermissionDesktopReport(await readRequestBody(request, { maxBytes: 2048 }));
      if (!report) { json(response, 400, { error: "invalid_desktop_report" }); return; }
      deps.reportPermissionDesktop(report);
      json(response, 200, { ok: true });
    } catch (error) {
      if (senderUnverified(response, error)) return;
      json(response, 400, { error: "invalid_desktop_report" });
    }
    return;
  }
  if (method === "POST" && url.pathname === "/v1/permissions/hold") {
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return; }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
    try {
      const body = await readRequestBody<{ requestId?: unknown; version?: unknown }>(request, { maxBytes: 2048 });
      if (typeof body.requestId !== "string" || !body.requestId) throw new Error("requestId is required");
      if (!deps.permissionService) throw new Error("Permission decisions are unavailable");
      const held = await deps.permissionService.hold(body.requestId, typeof body.version === "string" ? body.version : undefined);
      json(response, 200, held);
    } catch (error) {
      if (senderUnverified(response, error)) return;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof PermissionRequestEndedError) json(response, 410, { error: message, outcome: "ended", sessionOpen: error.sessionOpen });
      else json(response, 409, { error: message, outcome: "refused" });
    }
    return;
  }
  if (method === "POST" && url.pathname === "/v1/permissions/decide") {
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return; }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
    try {
      const body = await readRequestBody<{ requestId?: unknown; version?: unknown; decision?: unknown; via?: unknown }>(request);
      if (typeof body.requestId !== "string" || typeof body.version !== "string"
        || !["once", "project", "user", "deny"].includes(String(body.decision))) throw new Error("requestId, version, and decision (once/project/user/deny) are required");
      if (!deps.permissionService) throw new Error("Permission decisions are unavailable");
      const attribution = brokerAttributionFor({ claimedActorId: "operator", context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
      await deps.permissionService.decide(body.requestId, body.version, body.decision as "once" | "project" | "user" | "deny", undefined, attribution,
        permissionAnswerVia(body.via));
      json(response, 200, { ok: true });
    } catch (error) {
      if (senderUnverified(response, error)) return;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof PermissionRequestEndedError) json(response, 410, { error: message, outcome: "ended", sessionOpen: error.sessionOpen });
      else json(response, error instanceof PermissionDeliveryUnconfirmedError ? 502 : 409, { error: message, outcome: error instanceof PermissionDeliveryUnconfirmedError ? "unconfirmed" : "refused" });
    }
    return;
  }
  if (method === "POST" && url.pathname === "/v1/permissions/native/output") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return;
    }
    if (!deps.toolOutput) { json(response, 404, { error: "tool_output_unsupported" }); return; }
    const body = await readRequestBody<{ harness?: unknown; sessionId?: unknown; cwd?: unknown; toolName?: unknown; output?: unknown }>(request, { maxBytes: 512 * 1024 });
    if (typeof body.harness !== "string" || typeof body.sessionId !== "string" || !body.sessionId || typeof body.cwd !== "string" || typeof body.output !== "string") {
      json(response, 400, { error: "harness, sessionId, cwd and output are required" }); return;
    }
    json(response, 200, deps.toolOutput({
      harness: body.harness, sessionId: body.sessionId, cwd: body.cwd, output: body.output.slice(0, 256 * 1024),
      ...(typeof body.toolName === "string" ? { toolName: body.toolName } : {}),
    }));
    return;
  }
  if (method === "POST" && (url.pathname === "/v1/permissions/native" || url.pathname === "/v1/permissions/native/wait")) {
    // Only a hook on this machine opens or waits on a native session's request.
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return;
    }
    const native = deps.nativePermissions;
    if (!native) { json(response, 404, { error: "native_permissions_unsupported" }); return; }
    try {
      if (url.pathname.endsWith("/wait")) {
        const body = await readRequestBody<{ requestId?: unknown; waitMs?: unknown }>(request, { maxBytes: 1024 });
        if (typeof body.requestId !== "string" || !body.requestId) throw new NativePermissionAskError("requestId is required");
        const waitMs = typeof body.waitMs === "number" && Number.isFinite(body.waitMs) ? body.waitMs : 0;
        json(response, 200, await native.wait(body.requestId, waitMs));
      } else {
        const body = await readRequestBody<NativePermissionAsk>(request, { maxBytes: 64 * 1024 });
        json(response, 200, await native.open(body));
      }
    } catch (error) {
      if (error instanceof NativePermissionAskError) badRequest(response, error);
      else json(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if ((method === "POST" && url.pathname === "/v1/lifecycle/raw") || (method === "GET" && url.pathname === "/v1/lifecycle/tail")) {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest || request.transportContext?.scoped
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return;
    }
    if (method === "GET") { json(response, 200, { events: lifecycleTail() }); return; }
    const resolved = resolveRawLifecycle(url.searchParams.get("harness"), url.searchParams.get("point"), nodeId);
    const meta = hookMetaFromHeaders(request.headers);
    // Read the whole body before answering: a response that ends first can discard it.
    // Whatever happens, the hook gets 204 and the dispatch runs after the reply.
    let input: unknown = null, inputError: unknown;
    try { input = await readRequestBody<unknown>(request, { maxBytes: 1024 * 1024 }); } catch (error) { inputError = error; }
    try { response.writeHead(204); response.end(); } catch { /* the hook already left */ }
    if (resolved) {
      void onLifecycle({ ...resolved, input, nodeId, ...(meta ? { meta } : {}), ...(inputError !== undefined ? { inputError } : {}) })
        .catch(error => { try { console.error("[lifecycle] ingress failure", error); } catch { /* ignore */ } });
    }
    return;
  }
  if ((method === "GET" && url.pathname === "/v1/hooks")
    || (method === "POST" && (url.pathname === "/v1/hooks/apply" || url.pathname === "/v1/hooks/remove"))) {
    // Harness settings belong to this machine's login: only a local CLI edits them.
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest || request.transportContext?.scoped
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return;
    }
    const hooks = deps.harnessHooks;
    if (!hooks) { json(response, 404, { error: "harness_hooks_unsupported" }); return; }
    try {
      const parseHarness = (raw: unknown): "claude" | "antigravity" | undefined => {
        if (raw === undefined || raw === null || raw === "") return undefined;
        if (raw === "claude" || raw === "antigravity") return raw;
        throw new HarnessHooksError(`Unknown hook harness: ${String(raw)}`, "settings-unreadable");
      };
      if (method === "GET") {
        const harness = parseHarness(url.searchParams.get("harness"));
        json(response, 200, {
          hooks: harness ? await hooks.status(harness) : await hooks.status(),
          lifecycle: await hooks.lifecycleStatus(harness),
          lifecycleErrors: lifecycleErrors().filter(error => !harness || error.harness === harness),
        });
      } else {
        const body = await readRequestBody<{ harness?: unknown; dryRun?: unknown }>(request, { maxBytes: 1024 });
        const harness = parseHarness(body?.harness);
        const options = { dryRun: body?.dryRun === true };
        json(response, 200, url.pathname.endsWith("/apply")
          ? await hooks.apply(harness, options)
          : await hooks.remove(harness, options));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      json(response, error instanceof HarnessHooksError ? 409 : 500, {
        error: message, ...(error instanceof HarnessHooksError ? { code: error.code } : {}),
      });
    }
    return;
  }
  if (method === "POST" && url.pathname === "/v1/tasks/notify") {
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return; }
    try {
      const body = await readRequestBody<{ ref?: unknown; notify?: unknown; actorId?: unknown }>(request);
      if (typeof body.ref !== "string" || !body.ref.trim() || typeof body.notify !== "boolean") throw new TaskReadyError(400, "ref and notify (boolean) are required");
      if (!deps.taskReady) throw new TaskReadyError(503, "Ready is unavailable");
      const actorId = attributedActorId(typeof body.actorId === "string" ? body.actorId : undefined);
      json(response, 200, await deps.taskReady.setNotify({ ref: body.ref.trim(), notify: body.notify, actorId }));
    } catch (error) {
      if (senderUnverified(response, error)) return;
      json(response, error instanceof TaskReadyError ? error.status : 404, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (method === "POST" && url.pathname === "/v1/tasks/ready/decide") {
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return; }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
    try {
      const body = await readRequestBody<{ ref?: unknown; decision?: unknown; requestId?: unknown }>(request);
      if (typeof body.ref !== "string" || !body.ref.trim() || !isTaskReadyDecision(body.decision)) throw new TaskReadyError(400, "ref and decision (done/continue/hold) are required");
      if (!deps.taskReady) throw new TaskReadyError(503, "Ready is unavailable");
      json(response, 200, await deps.taskReady.decide({ ref: body.ref.trim(), decision: body.decision, actorId: "operator",
        ...(typeof body.requestId === "string" && body.requestId.trim() ? { requestId: body.requestId.trim() } : {}) }));
    } catch (error) {
      if (error instanceof RunDoneRefused) return badRequest(response, error);
      json(response, error instanceof TaskReadyError ? error.status : 409, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (method === "POST" && url.pathname === "/v1/operator-requests/dismiss") {
    if (request.transportContext?.transport === "remote") { json(response, 403, { error: "forbidden", detail: "route is machine-local" }); return; }
    if (!brokerAttributionRequiresOperator(request.transportContext)) { json(response, 403, { error: "operator_attribution_required" }); return; }
    try {
      const body = await readRequestBody<{ requestId?: unknown }>(request);
      if (typeof body.requestId !== "string" || !body.requestId) throw new Error("requestId is required");
      if (!deps.permissionService) throw new Error("Dismissing requests is unavailable");
      await deps.permissionService.dismiss(body.requestId);
      json(response, 200, { ok: true });
    } catch (error) {
      if (senderUnverified(response, error)) return;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof PermissionRequestEndedError) json(response, 410, { error: message, outcome: "ended" });
      else json(response, 409, { error: message, outcome: "refused" });
    }
    return;
  }

  if (url.pathname.startsWith("/v1/mesh/approvals/") || url.pathname.startsWith("/v1/approvals/remote")) {
    if (await handleBrokerMeshApprovalsRoute(request, response, url, method, deps.meshApprovals ?? {})) return;
  }
  if (url.pathname === "/v1/mesh/changes/stream" || url.pathname.startsWith("/v1/mesh/peer-")) {
    if (await handleBrokerMeshPeerLinkRoute(request, response, url, method, deps.meshPeerLinks ?? {})) return;
  }
  if (method === "GET" && url.pathname === "/v1/mesh/diagnostics") {
    const context = request.transportContext;
    if (!context || context.transport === "remote" || context.guest || context.scoped) {
      json(response, 403, { error: "local_only" }); return;
    }
    if (!deps.readMeshDiagnostics) { json(response, 503, { error: "mesh_diagnostics_unavailable" }); return; }
    try { json(response, 200, deps.readMeshDiagnostics()); }
    catch { json(response, 503, { error: "mesh_diagnostics_unavailable" }); }
    return;
  }
  if (method === "POST" && url.pathname === "/v1/mesh/ping") {
    const context = request.transportContext;
    if (!context || context.transport === "remote" || context.guest || context.scoped) {
      json(response, 403, { error: "local_only" }); return;
    }
    if (!deps.meshPing) { json(response, 503, { error: "mesh_ping_unavailable" }); return; }
    const body = await readRequestBody<unknown>(request, { maxBytes: 1024 }).catch(() => null);
    const input = body as { target?: unknown } | null;
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 1
      || typeof input.target !== "string" || !input.target.trim() || input.target.length > 512) {
      json(response, 400, { error: "invalid_mesh_ping" }); return;
    }
    try { json(response, 200, await deps.meshPing(input.target.trim())); }
    catch (error) { json(response, error instanceof MeshPingError ? error.status : 502,
      { error: error instanceof MeshPingError ? error.code : "mesh_ping_failed",
        ...(error instanceof MeshPingError && error.detail ? { detail: error.detail } : {}) }); }
    return;
  }
  if ((method === "GET" && url.pathname === "/v1/mesh/bridge")
    || (method === "POST" && url.pathname === "/v1/mesh/bridge/config")
    || (method === "POST" && url.pathname === "/v1/mesh/bridge/control")) {
    const context = request.transportContext;
    if (!context || context.transport === "remote" || context.guest || context.scoped) {
      json(response, 403, { error: "local_only" }); return;
    }
    if (!deps.meshBridge) { json(response, 503, { error: "bridge_management_unavailable" }); return; }
    try {
      if (method === "GET") { json(response, 200, deps.meshBridge.read()); return; }
      const body = await readRequestBody<unknown>(request, { maxBytes: 64 * 1024 }).catch(() => null);
      if (url.pathname.endsWith("/config")) { json(response, 200, await deps.meshBridge.configure(body)); return; }
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !("action" in body)) {
        json(response, 400, { error: "invalid_bridge_action" }); return;
      }
      json(response, 200, await deps.meshBridge.control(body.action));
    } catch (error) {
      json(response, error instanceof MeshBridgeManagementError ? error.status : 503,
        { error: error instanceof MeshBridgeManagementError ? error.code : "bridge_management_unavailable" });
    }
    return;
  }
  if (method === "POST" && (url.pathname === "/v1/diagnostics/reports/collect"
    || url.pathname === "/v1/diagnostics/reports/upload"
    || url.pathname === "/v1/mesh/bridge/inventory"
    || url.pathname === "/v1/mesh/bridge/feedback/collect"
    || url.pathname === "/v1/mesh/bridge/feedback/upload")) {
    const context = request.transportContext;
    if (!context || context.transport === "remote" || context.guest || context.scoped
      || (url.pathname.endsWith("/inventory") && (!["loopback", "unix-socket"].includes(context.transport)
        || context.peer || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined))) {
      json(response, 403, { error: "local_bridge_required" }); return;
    }
    if (!deps.meshFeedback) { json(response, 503, { error: "feedback_unavailable" }); return; }
    try {
      const body = await readRequestBody<unknown>(request, { maxBytes: 16 * 1024 }).catch(() => null);
      if (url.pathname.endsWith("/inventory")) {
        json(response, 200, await deps.meshFeedback.inventory(body));
        return;
      }
      const bridge = url.pathname.startsWith("/v1/mesh/bridge/");
      const result = url.pathname.endsWith("/collect")
        ? await deps.meshFeedback.collect(body, bridge) : await deps.meshFeedback.upload(body, bridge);
      json(response, 200, result);
    } catch (error) {
      json(response, error instanceof MeshFeedbackError ? error.status : 503,
        { error: error instanceof MeshFeedbackError ? error.code : "feedback_unavailable" });
    }
    return;
  }
  if (guest && await handleBrokerGuestRoute(request, response, url, method, guest)) return;
  const denyRemoteMutation = (): boolean => {
    if (request.transportContext?.transport !== "remote") return false;
    json(response, 403, { error: "forbidden", detail: "route is machine-local" });
    return true;
  };
  const forwardedNodeHeader = request.headers["x-openscout-forwarded-node-id"];
  const forwardedNodeId = Array.isArray(forwardedNodeHeader) ? forwardedNodeHeader[0] : forwardedNodeHeader;
  if (forwardedNodeId) {
    const forwardedMeshHeader = request.headers["x-openscout-mesh-id"];
    const forwardedMeshId = Array.isArray(forwardedMeshHeader) ? forwardedMeshHeader[0] : forwardedMeshHeader;
    const origin = currentNodes()[forwardedNodeId];
    if (forwardedMeshId !== meshId || !origin || origin.meshId !== meshId) {
      json(response, 403, { error: "not_authorized", detail: "forwarded broker request failed owner-realm authentication" });
      return;
    }
  }
  const personActorIds = () => brokerPersonActorIds(currentAttributionSnapshot());
  if (await handleShowRoute(request, response, url, { snapshot: () => ({ agents: {}, endpoints: {} }), ...deps.shows, personActorIds })) return;
  if (await handlePostRoute(request, response, url, { snapshot: () => ({ agents: {}, endpoints: {} }), ...deps.posts, personActorIds })) return;
  if (await handleRoutineRoute(request, response, url, deps.routines ?? {})) return;
  if (await handleTrackerRoute(request, response, url, deps.trackers ?? {})) return;
  if (await handleDeskRoute(request, response, url, deps.desk ?? {})) return;
  if (await handleWorkspaceSuggestionRoute(request, response, url, deps.workspaceSuggestions ?? {})) return;
  if (await handleWorktreeRetirementRoute(request, response, url, deps.worktreeRetirement ?? {})) return;
  if (handleFeedWorkRoute(request, response, url, deps.feedWork ?? {})) return;
  if (await handleAttachmentRoute(request, response, url, deps.attachments ?? { nodeId, peerNode: () => undefined })) return;
  if (await handleOperatorNotificationRoute(request, response, url, deps.notifications ?? {})) return;
  if (await handleBrokerTelemetryHttp(request, response, url, deps.telemetry ?? {})) return;
  const aliasItemMatch = method === "PATCH" || method === "DELETE"
    ? url.pathname.match(/^\/v1\/aliases\/([^/]+)$/)
    : null;
  const aliasHistoryMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/aliases\/([^/]+)\/history$/)
    : null;

  const handleAliasError = (error: unknown): void => {
    if (error instanceof BrokerRouteAliasError) {
      json(response, error.code === "not_authorized" ? 403 : error.code === "unknown_alias" ? 404 : error.code === "revision_conflict" ? 409 : 400, {
        error: error.code,
        detail: error.message,
        ...(error.details ?? {}),
      });
      return;
    }
    badRequest(response, error);
  };

  const forwardAliasIfRemote = async (
    nodeSelector: string | undefined,
    path: string,
    aliasMethod: "GET" | "POST" | "PATCH" | "DELETE",
    body?: unknown,
  ): Promise<boolean> => {
    if (!nodeSelector?.trim() || !forwardRouteAliasRequest) return false;
    const forwarded = await forwardRouteAliasRequest({
      nodeSelector: nodeSelector.trim(),
      path,
      method: aliasMethod,
      body,
    });
    if (!forwarded) return false;
    json(response, forwarded.status, forwarded.body);
    return true;
  };

  if (method === "POST" && url.pathname === "/v1/surfaces/deck") {
    if (denyRemoteMutation()) return;
    try {
      const body = await readRequestBody(request) as { action?: string; agentId?: string; text?: string; connect?: boolean };
      if (!body || typeof body.agentId !== "string" || !body.agentId.trim()) return badRequest(response, "agentId is required");
      const id = body.agentId;
      if (body.action === "snapshot") return json(response, 200, await deckLanes.snapshot(id, body.connect === true));
      if (body.action === "interrupt") return json(response, 200, await deckLanes.interrupt(id));
      if ((body.action === "start" || body.action === "steer") && typeof body.text === "string" && body.text.trim() && body.text.length <= 65536) {
        return json(response, 200, await deckLanes[body.action](id, body.text));
      }
      return badRequest(response, "Invalid Deck action or text");
    } catch (error) { return badRequest(response, error instanceof Error ? error.message : String(error)); }
  }

  if (method === "POST" && url.pathname === "/v1/integrations/rex/start") {
    if (denyRemoteMutation()) return;
    try {
      const input = await readRequestBody<RexStartInput>(request);
      json(response, 200, await managedSessionHttpService.startRexSession(input));
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/integrations/rex/status") {
    if (denyRemoteMutation()) return;
    try {
      const input = await readRequestBody<RexStatusInput>(request);
      const observation = await readRexStatus(input);
      const endpoints = runtime.peek?.().endpoints;
      json(response, 200, { ...observation, agents: endpoints ? rexBindings(Object.values(endpoints), nodeId, input) : null });
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (await dispatchOperationHttp({
    method,
    url,
    request,
    response,
    operations: DEFINED_OPERATIONS,
    handlers: {
      // Room writes are attributed like every other write: an unproven person
      // claim or a missing sender is refused with 403 sender_unverified.
      "rooms.convene": deps.roomConveneService
        ? async (input) => {
          const attribution = brokerAttributionFor({ claimedActorId: input.createdByActorId, context: request.transportContext,
            personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
          return deps.roomConveneService!.convene({ ...input, createdByActorId: attribution.actorId }, { attribution });
        }
        : undefined,
      "rooms.convene.status": deps.roomConveneService
        ? (input) => deps.roomConveneService!.status(input)
        : undefined,
      "rooms.read": deps.roomConveneService
        ? (input) => deps.roomConveneService!.read(input)
        : undefined,
      "rooms.say": deps.roomConveneService
        ? async (input) => {
          const attribution = brokerAttributionFor({ claimedActorId: input.actorId, context: request.transportContext,
            personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
          return deps.roomConveneService!.say({ ...input, actorId: attribution.actorId }, { attribution });
        }
        : undefined,
    },
    forwardedNodeId,
    denyRemoteMutation,
    readBody: readRequestBody,
    sendJson: json,
  })) {
    return;
  }

  if (method === "GET" && url.pathname === "/v1/observers") {
    if (!deps.observerSupervisor) { json(response, 503, { error: "observers_unavailable" }); return; }
    json(response, 200, await deps.observerSupervisor.status());
    return;
  }
  if (method === "GET" && url.pathname === "/v1/mesh/observers") {
    if (request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return; }
    if (!deps.observerSupervisor) { json(response, 503, { error: "observers_unavailable" }); return; }
    json(response, 200, { nodeId, ...(await deps.observerSupervisor.status()) });
    return;
  }
  if (method === "POST" && url.pathname === "/v1/observers/reconcile") {
    if (!deps.observerSupervisor) { json(response, 503, { error: "observers_unavailable" }); return; }
    json(response, 200, await deps.observerSupervisor.reconcileNow());
    return;
  }

  if (url.pathname.startsWith("/v1/board/")) {
    if (!deps.boardStoreProvider) { json(response, 503, { error: "board_store_unavailable" }); return; }
    const store = deps.boardStoreProvider;
    const number = (name: string) => { const raw = url.searchParams.get(name); return raw === null || !/^\d+$/.test(raw) ? undefined : Number(raw); };
    try {
      if (method === "GET" && url.pathname === "/v1/board/provider") {
        json(response, 200, await store.status());
        return;
      }
      if (method === "GET" && url.pathname === "/v1/board/presence") {
        json(response, 200, await store.presence());
        return;
      }
      if (method === "GET" && url.pathname === "/v1/board/channels") {
        json(response, 200, await store.channels());
        return;
      }
      if (method === "GET" && url.pathname === "/v1/board/messages") {
        json(response, 200, await store.messages({
          channel: url.searchParams.get("channel") ?? undefined,
          after: url.searchParams.get("after") ?? undefined,
          limit: number("limit"),
        }));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/board/tasks") {
        json(response, 200, await store.tasks({
          channel: url.searchParams.get("channel") ?? undefined,
          state: url.searchParams.get("state") ?? undefined,
          after: url.searchParams.get("after") ?? undefined,
          limit: number("limit"),
        }));
        return;
      }
      if (method !== "POST") { notFound(response); return; }
      if (denyRemoteMutation()) return;
      if (forwardedNodeId) { json(response, 403, { error: "board_store_local_only" }); return; }
      const input = await readRequestBody<Record<string, any>>(request, { maxBytes: 256 * 1024 });
      if (method === "POST" && url.pathname === "/v1/board/provider") { json(response, 200, await store.setProvider(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/board/messages") { json(response, 200, await store.postMessage(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/board/tasks") { json(response, 200, await store.createTask(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/board/claim") { json(response, 200, await store.claimTask(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/board/settle") { json(response, 200, await store.settleTask(input as any)); return; }
      notFound(response);
    } catch (error) {
      if (error instanceof BoardStoreProviderError) {
        json(response, error.status, { error: error.code, message: error.message, ...(error.fix ? { fix: error.fix } : {}) });
        return;
      }
      json(response, 500, { error: "board_store_request_failed", message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/access/readiness") {
    if (!deps.shareCustodyService) { json(response, 503, { error: "share_custody_unavailable" }); return; }
    json(response, 200, deps.shareCustodyService.readiness());
    return;
  }

  if (url.pathname === "/v1/shares" || url.pathname === "/v1/shares/revoke" || url.pathname === "/v1/shares/evaluate") {
    if (!deps.shareCustodyService) { json(response, 503, { error: "share_custody_unavailable" }); return; }
    const shares = deps.shareCustodyService;
    try {
      if (method === "GET" && url.pathname === "/v1/shares") {
        json(response, 200, {
          authGeneration: shares.currentAuthGeneration(),
          shares: shares.listShares({
            networkId: url.searchParams.get("networkId") ?? undefined,
            subjectPrincipalId: url.searchParams.get("subjectPrincipalId") ?? undefined,
            includeRevoked: url.searchParams.get("includeRevoked") === "1",
          }),
        });
        return;
      }
      if (method !== "POST") { notFound(response); return; }
      if (denyRemoteMutation()) return;
      if (forwardedNodeId) { json(response, 403, { error: "shares_local_only" }); return; }
      const input = await readRequestBody<Record<string, any>>(request, { maxBytes: 128 * 1024 });
      if (method === "POST" && url.pathname === "/v1/shares") {
        json(response, 200, { share: shares.createShare(input as any) });
        return;
      }
      if (method === "POST" && url.pathname === "/v1/shares/revoke") {
        if (typeof input.shareId !== "string" || !input.shareId.trim()) {
          json(response, 400, { error: "share_id_required" });
          return;
        }
        const revoked = shares.revokeShare(input.shareId, { denyGrantLocally: Boolean(input.denyGrantLocally) });
        deps.followupQueueService?.cancelForShare(input.shareId, "share_revoked");
        deps.presenceBus?.revokeShare(input.shareId);
        json(response, 200, {
          share: revoked,
        });
        return;
      }
      if (method === "POST" && url.pathname === "/v1/shares/evaluate") {
        json(response, 200, shares.evaluate(input as any));
        return;
      }
      notFound(response);
    } catch (error) {
      if (error instanceof ShareCustodyError) {
        json(response, error.status, { error: error.code, message: error.message });
        return;
      }
      json(response, 500, { error: "share_custody_failed", message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/lineage") {
    if (!deps.lineageService) { json(response, 503, { error: "lineage_unavailable" }); return; }
    const kind = url.searchParams.get("kind");
    const targetId = url.searchParams.get("id")?.trim() ?? "";
    if (!targetId || (kind !== "flight" && kind !== "show" && kind !== "work")) {
      json(response, 400, { error: "invalid_lineage_target", message: "Provide ?kind=<flight|show|work>&id=<id>." });
      return;
    }
    json(response, 200, await deps.lineageService.resolve(kind, targetId));
    return;
  }

  if (method === "GET" && url.pathname === "/v1/fleet/provider-quotas") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden" }); return;
    }
    if (!deps.readFleetProviderQuotas) { json(response, 503, { error: "fleet_provider_quotas_unavailable" }); return; }
    try {
      json(response, 200, await deps.readFleetProviderQuotas(url));
    } catch (error) {
      json(response, error instanceof TypeError ? 400 : 503, {
        error: error instanceof TypeError ? "invalid_quota_query" : "fleet_provider_quotas_unavailable",
      });
    }
    return;
  }

  const sessionQueueGetMatch = method === "GET" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue-followup$/) : null;
  const sessionQueuePostMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue-followup$/) : null;
  const sessionQueueDrainMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue-followup\/drain$/) : null;
  const sessionQueueDeleteMatch = method === "DELETE" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue-followup\/([^/]+)$/) : null;
  if (sessionQueueGetMatch || sessionQueuePostMatch || sessionQueueDrainMatch || sessionQueueDeleteMatch) {
    const denyQueueMutation = (): boolean => {
      if (denyRemoteMutation()) return true;
      const ctx = request.transportContext;
      if (ctx?.guest || ctx?.scoped || ctx?.peer || access.restricted()) {
        json(response, 403, { error: "forbidden" });
        return true;
      }
      if (forwardedNodeId) {
        json(response, 403, { error: "followup_queue_local_only" });
        return true;
      }
      return false;
    };
    if (!sessionQueueGetMatch && denyQueueMutation()) return;
    if (!deps.followupQueueService) { json(response, 503, { error: "followup_queue_unavailable" }); return; }
    const sessionId = decodeURIComponent((sessionQueueGetMatch ?? sessionQueuePostMatch ?? sessionQueueDrainMatch ?? sessionQueueDeleteMatch)![1]!);
    try {
      if (sessionQueueGetMatch) {
        json(response, 200, {
          sessionId,
          items: deps.followupQueueService.list(sessionId, {
            includeSettled: url.searchParams.get("includeSettled") === "1",
          }),
        });
        return;
      }
      if (sessionQueueDeleteMatch) {
        const itemId = decodeURIComponent(sessionQueueDeleteMatch[2]!);
        const cancelled = deps.followupQueueService.cancel(sessionId, itemId, "operator_cancelled");
        if (!cancelled) {
          json(response, 404, { error: "followup_not_found", message: `No queued follow-up ${itemId} for session ${sessionId}.` });
          return;
        }
        json(response, 200, { cancelled: true, item: cancelled });
        return;
      }
      if (sessionQueueDrainMatch) {
        if (!deps.drainSessionFollowupQueue) {
          json(response, 503, { error: "followup_dispatch_unavailable", message: "Follow-up dispatcher is unavailable on this runtime." });
          return;
        }
        const outcome = await deps.drainSessionFollowupQueue(sessionId, { onlyIfIdle: false });
        json(response, outcome.reason === "delivery_failed" ? 502 : 200, outcome);
        return;
      }
      if (sessionQueuePostMatch) {
        const input = await readRequestBody<Record<string, any>>(request, { maxBytes: 128 * 1024 });
        const isOperator = brokerAttributionRequiresOperator(request.transportContext);
        const requestedActorId = typeof input.actorId === "string" ? input.actorId.trim() : "";
        const personActorIds = brokerPersonActorIds(currentAttributionSnapshot());
        const claimsPersonActor = requestedActorId === "operator"
          || requestedActorId === operatorActorId
          || personActorIds.has(requestedActorId);
        if (!isOperator && (claimsPersonActor || !requestedActorId)) {
          json(response, 403, { error: "forbidden", message: "Verified local operator credentials are required to queue follow-ups as the operator." });
          return;
        }
        const actorId = isOperator ? (requestedActorId || operatorActorId) : requestedActorId;
        const result = deps.followupQueueService.enqueue({
          sessionId,
          hostNodeId: typeof input.hostNodeId === "string" ? input.hostNodeId : nodeId,
          requestId: typeof input.requestId === "string" ? input.requestId : "",
          body: typeof input.body === "string" ? input.body : "",
          actorId,
          shareId: typeof input.shareId === "string" ? input.shareId : undefined,
        });
        let drainOutcome: import("./presence-fleet/followup-queue.js").DispatchFollowupResult | undefined;
        if (!result.replayed && deps.drainSessionFollowupQueue) {
          drainOutcome = await deps.drainSessionFollowupQueue(sessionId, { onlyIfIdle: true });
        }
        json(response, 200, {
          ...result,
          ...(drainOutcome?.dispatched ? { dispatched: true, item: drainOutcome.item ?? result.item, dispatchReceipt: drainOutcome.receipt } : { dispatched: false }),
        });
        return;
      }
      notFound(response);
    } catch (error) {
      if (error instanceof FollowupQueueError) {
        json(response, error.status, { error: error.code, message: error.message });
        return;
      }
      json(response, 500, { error: "followup_queue_failed", message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    }
    return;
  }

  if (url.pathname === "/v1/presence/state" || url.pathname === "/v1/presence/submit-together") {
    if (!deps.presenceBus) { json(response, 503, { error: "presence_bus_unavailable" }); return; }
    try {
      if (method === "GET" && url.pathname === "/v1/presence/state") {
        const resourceKind = url.searchParams.get("resourceKind");
        const resourceId = url.searchParams.get("resourceId")?.trim() ?? "";
        const viewerPrincipalId = url.searchParams.get("viewerPrincipalId")?.trim() || operatorActorId;
        if (!resourceId || (resourceKind !== "project" && resourceKind !== "session" && resourceKind !== "work" && resourceKind !== "show")) {
          json(response, 400, { error: "invalid_presence_query", message: "Provide ?resourceKind=<project|session|work|show>&resourceId=<id>." });
          return;
        }
        json(response, 200, deps.presenceBus.snapshot({ viewerPrincipalId, resourceKind, resourceId }));
        return;
      }
      if (method !== "POST") { notFound(response); return; }
      if (denyRemoteMutation()) return;
      if (forwardedNodeId) { json(response, 403, { error: "presence_local_only" }); return; }
      const input = await readRequestBody<Record<string, any>>(request, { maxBytes: 128 * 1024 });
      if (method === "POST" && url.pathname === "/v1/presence/state") {
        json(response, 200, deps.presenceBus.publish(input as any));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/presence/submit-together") {
        if (!deps.followupQueueService) { json(response, 503, { error: "followup_queue_unavailable" }); return; }
        const submitted = deps.presenceBus.submitTogether(input as any, deps.followupQueueService, operatorActorId);
        let dispatched = false;
        if (deps.drainSessionFollowupQueue && submitted.sessionId) {
          const drainOutcome = await deps.drainSessionFollowupQueue(submitted.sessionId, { onlyIfIdle: true });
          dispatched = drainOutcome.dispatched;
        }
        json(response, 200, { ...submitted, dispatched });
        return;
      }
      notFound(response);
    } catch (error) {
      if (error instanceof PresenceBusError) {
        json(response, error.status, { error: error.code, message: error.message, ...(error.extra ?? {}) });
        return;
      }
      if (error instanceof FollowupQueueError) {
        json(response, error.status, { error: error.code, message: error.message });
        return;
      }
      json(response, 500, { error: "presence_request_failed", message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    }
    return;
  }

  if (url.pathname.startsWith("/v1/integrations/vercel-board/")) {
    if (!deps.vercelBoardService) { json(response, 503, { error: "vercel_board_unavailable" }); return; }
    const board = deps.vercelBoardService;
    try {
      if (method === "GET" && url.pathname === "/v1/integrations/vercel-board/status") {
        json(response, 200, { connections: await board.status(url.searchParams.get("connection") ?? undefined) });
        return;
      }
      if (method === "GET" && url.pathname === "/v1/integrations/vercel-board/dispatcher") {
        const connectionId = url.searchParams.get("connection") ?? "";
        const explain = url.searchParams.get("explain");
        // Explaining reads one task from the board and decides it; it never claims.
        json(response, 200, explain !== null ? await board.runDispatcher({ connectionId, actorId: "", explain }) : await board.dispatcherStatus(connectionId));
        return;
      }
      const number = (name: string) => { const raw = url.searchParams.get(name); return raw === null || !/^\d+$/.test(raw) ? undefined : Number(raw); };
      const resolveBoardActors = async (connectionId: string, payload: { messages?: import("@openscout/protocol").VercelBoardMirroredMessage[]; handoffs?: import("@openscout/protocol").VercelBoardHandoff[] }) => {
        const snapshot = currentAttributionSnapshot();
        const peekEndpoints = runtime.peek?.()?.endpoints ?? snapshot.endpoints;
        const conn = (await board.status(connectionId).catch(() => []))[0];
        const catalog = buildActorIdentityCatalog({
          agents: snapshot.agents,
          endpoints: peekEndpoints,
          nodes: snapshot.nodes,
          rosterTags: agentRosterService?.tags(),
          localNodeId: nodeId,
          operatorId: "operator",
        });
        return resolveVercelBoardActors(
          payload,
          {
            operatorPrincipal: conn?.principal ?? "",
            custodianProfile: conn?.profile ?? "scout",
            operatorId: "operator",
          },
          catalog,
        );
      };
      if (method === "GET" && url.pathname === "/v1/integrations/vercel-board/messages") {
        const connectionId = url.searchParams.get("connection") ?? "";
        const result = await board.messages({ connectionId, channel: url.searchParams.get("channel") ?? "", limit: number("limit"), board: url.searchParams.get("board") ?? undefined });
        const resolvedActors = await resolveBoardActors(result.connectionId, { messages: result.messages });
        json(response, 200, { ...result, resolvedActors });
        return;
      }
      if (method === "GET" && url.pathname === "/v1/integrations/vercel-board/boards") {
        json(response, 200, await board.boards({ connectionId: url.searchParams.get("connection") ?? "", fresh: url.searchParams.get("fresh") === "1" }));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/integrations/vercel-board/handoffs") {
        const context = request.transportContext;
        const includeScoutResult = Boolean(context && context.transport !== "remote" && !context.peer && !context.guest && !forwardedNodeId);
        const connectionId = url.searchParams.get("connection") ?? "";
        const result = await board.handoffs({ connectionId, taskId: url.searchParams.get("task") ?? undefined, since: number("since"), limit: number("limit"), includeScoutResult });
        const resolvedActors = await resolveBoardActors(result.connectionId, { handoffs: result.handoffs });
        json(response, 200, { ...result, resolvedActors });
        return;
      }
      if (method !== "POST") { notFound(response); return; }
      // Board credentials and claim tokens stay on the host that holds them: no remote mutation, no forwarding.
      if (denyRemoteMutation()) return;
      if (forwardedNodeId) { json(response, 403, { error: "vercel_board_local_only" }); return; }
      const input = await readRequestBody<Record<string, any>>(request, { maxBytes: 256 * 1024 });
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/connect") { json(response, 200, await board.connect(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/follow") { json(response, 200, await board.followChannel(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/claim") { json(response, 200, await board.claim(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/dispatcher") { json(response, 200, await board.setDispatch(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/dispatcher/run") { json(response, 200, await board.runDispatcher(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/plan") { json(response, 200, await board.plan(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/lead") { json(response, 200, await board.setLead(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/promote") { json(response, 200, await board.promote(input as any)); return; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/roles") { json(response, 200, await board.declareRole(input as any)); return; }
      notFound(response);
    } catch (error) {
      // Only service error codes and messages cross this boundary; credentials and tokens never do.
      if (error instanceof VercelBoardServiceError) { json(response, error.status, { error: error.code, message: error.message, ...(error.fix ? { fix: error.fix } : {}) }); return; }
      if (error instanceof VercelBoardConnectionError) { json(response, 400, { error: error.code, message: error.message, ...(error.fix ? { fix: error.fix } : {}) }); return; }
      if (error instanceof VercelBoardReadOnlyError) { json(response, 403, { error: error.code, message: error.message, ...(error.hint ? { fix: error.hint } : {}) }); return; }
      json(response, 500, { error: "vercel_board_request_failed", message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    }
    return;
  }

  if (method === "POST" && (url.pathname === "/v1/external-sessions/ack" || url.pathname === "/v1/external-sessions/poll" || url.pathname === "/v1/external-sessions/attach" || url.pathname === "/v1/external-sessions/get" || url.pathname === "/v1/external-sessions/reply")) {
    if (!deps.externalSessionService) { json(response, 503, { error: "external_sessions_unavailable" }); return; }
    try {
      const input = await readRequestBody<Record<string, unknown>>(request);
      if (typeof input.ownerId !== "string" || !input.ownerId.trim()) throw new Error("external_session_owner_required");
      const string = (key: string) => {
        const value = input[key];
        if (typeof value !== "string" || !value.trim()) throw new Error(`external_session_${key}_required`);
        return value;
      };
      const service = deps.externalSessionService;
      const result = url.pathname.endsWith("/attach")
        ? await service.attach({ ownerId: input.ownerId, connectionId: typeof input.connectionId === "string" ? input.connectionId : undefined, nativeSessionId: string("nativeSessionId") })
        : url.pathname.endsWith("/reply")
        ? await service.reply({ ownerId: input.ownerId, sessionId: string("sessionId"), deliveryId: string("deliveryId"), replyToken: typeof input.replyToken === "string" ? input.replyToken : undefined, body: string("body"),
          ...(typeof input.ref === "string" ? { ref: input.ref, requestId: string("requestId"), progress: input.progress === true,
            failed: input.failed === true, image: input.image as import("@openscout/protocol").ScoutTaskReply["image"],
            ...(input.points !== undefined ? { points: input.points as import("@openscout/protocol").ScoutTaskReply["points"] } : {}),
            attachments: input.attachments as import("@openscout/protocol").ScoutTaskReply["attachments"] } : {}) })
        : url.pathname.endsWith("/poll")
        ? await service.poll({ ownerId: input.ownerId, sessionId: string("sessionId"), cursor: typeof input.cursor === "string" ? input.cursor : undefined, limit: typeof input.limit === "number" ? input.limit : undefined })
        : url.pathname.endsWith("/ack")
        ? await service.acknowledge({ ownerId: input.ownerId, sessionId: string("sessionId"), deliveryId: string("deliveryId") })
        : service.get({ ownerId: input.ownerId, sessionId: string("sessionId") });
      json(response, 200, result);
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (url.pathname === "/v1/integrations/setup" || url.pathname.startsWith("/v1/integrations/setup/")) {
    // Even reads are local: setup reveals project bindings and operator actions.
    if (denyRemoteMutation()) return;
    if (forwardedNodeId) {
      json(response, 403, { error: "forbidden", detail: "integration setup cannot be forwarded" });
      return;
    }
    if (!integrationSetupService) {
      json(response, 503, { error: "integrations_unavailable", detail: "integration setup requires broker SQLite persistence" });
      return;
    }
    try {
      const match = /^\/v1\/integrations\/setup\/([^/]+)(\/(?:resume|credentials|manifest|verify|rebind|lifecycle|worker|deliver|events))?$/.exec(url.pathname);
      if (method === "POST" && url.pathname === "/v1/integrations/setup") {
        json(response, 200, integrationSetupService.setup(await readRequestBody(request)));
      } else if (method === "GET" && url.pathname === "/v1/integrations/setup") {
        json(response, 200, { integrations: integrationSetupService.list() });
      } else if (method === "GET" && match?.[2] === "/manifest") {
        json(response, 200, integrationSetupService.manifest(decodeURIComponent(match[1]!)));
      } else if (method === "GET" && match && !match[2]) {
        json(response, 200, integrationSetupService.get(decodeURIComponent(match[1]!)));
      } else if (method === "POST" && match?.[2] === "/events") {
        if (!integrationSlackEvents) throw new IntegrationSetupError("events_unavailable", "Slack event persistence is unavailable.", 503);
        json(response, 200, integrationSlackEvents.request(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/deliver") {
        if (!integrationSlackDelivery) throw new IntegrationSetupError("delivery_unavailable", "Project Slack delivery is unavailable.", 503);
        const result = await integrationSlackDelivery.deliver(decodeURIComponent(match[1]!), await readRequestBody(request), payload =>
          brokerService.deliver ? brokerService.deliver(payload) : deliveryAcceptanceService.accept(payload));
        json(response, result.kind === "delivery" ? 202 : result.kind === "question" ? 409 : 422, result);
      } else if (method === "POST" && match?.[2] === "/rebind") {
        json(response, 200, integrationSetupService.rebind(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/verify") {
        json(response, 200, integrationSetupService.verify(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/lifecycle") {
        json(response, 200, integrationSetupService.setLifecycle(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/worker") {
        json(response, 200, integrationSetupService.workerRequest(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/credentials") {
        json(response, 200, await integrationSetupService.attachCredentials(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/resume") {
        json(response, 200, integrationSetupService.resume(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else {
        json(response, 404, { error: "not_found" });
      }
    } catch (error) {
      if (error instanceof IntegrationSetupError) json(response, error.status, { error: error.code, detail: error.message });
      else json(response, 500, { error: "integration_setup_failed", detail: "Integration setup could not be persisted. Read status before retrying." });
    }
    return;
  }

  if (url.pathname === "/v1/roster" || url.pathname.startsWith("/v1/roster/")) {
    // Local tier. Refused here too, so verify-warn ingress cannot let a peer
    // read or rename the roster (same rule as the other machine-local routes).
    const context = request.transportContext;
    if (context && (context.transport === "remote" || context.guest || context.scoped)) {
      json(response, 403, { error: "local_only", detail: "the agent roster is machine-local" });
      return;
    }
    if (!agentRosterService) {
      json(response, 503, { error: "roster_unavailable", detail: "the agent roster requires broker SQLite persistence" });
      return;
    }
    const handleRosterError = (error: unknown): void => {
      if (error instanceof AgentRosterError) {
        json(response, error.code === "project_code_held" ? 409 : error.code === "unknown_project" ? 404 : 400, {
          error: error.code,
          detail: error.message,
          ...(error.details ?? {}),
        });
        return;
      }
      badRequest(response, error);
    };
    if (method === "GET" && url.pathname === "/v1/roster") {
      json(response, 200, agentRosterService.list());
      return;
    }
    if (method === "POST" && url.pathname === "/v1/roster/projects/code") {
      try {
        const body = await readRequestBody<RosterProjectCodeSetRequest>(request);
        json(response, 200, { project: agentRosterService.setProjectCode(body) });
      } catch (error) {
        handleRosterError(error);
      }
      return;
    }
    if (method === "POST" && url.pathname === "/v1/roster/import") {
      try {
        const body = await readRequestBody<AgentRosterImportRequest>(request);
        if (!body || !Array.isArray(body.entries)) {
          json(response, 400, { error: "invalid_import", detail: "the body needs an entries array of { agentId, number, projectCode }" });
          return;
        }
        json(response, 200, agentRosterService.importEntries(body));
      } catch (error) {
        handleRosterError(error);
      }
      return;
    }
    if (method === "POST" && url.pathname === "/v1/roster/resolve") {
      try {
        const body = await readRequestBody<{ address?: string }>(request);
        json(response, 200, agentRosterService.resolve(String(body?.address ?? "")));
      } catch (error) {
        handleRosterError(error);
      }
      return;
    }
  }

  if ((url.pathname.startsWith("/v1/aliases") || url.pathname.startsWith("/v1/mesh/aliases")) && !routeAliasService) {
    json(response, 503, { error: "aliases_unavailable", detail: "route aliases require broker SQLite persistence" });
    return;
  }

  if (method === "POST" && url.pathname === "/v1/aliases") {
    try {
      const body = await readRequestBody<RouteAliasSetRequest>(request);
      if (await forwardAliasIfRemote(body.scope?.nodeId, url.pathname, "POST", body)) return;
      json(response, 201, { binding: routeAliasService!.set(body) });
    } catch (error) {
      handleAliasError(error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/aliases") {
    try {
      const query: RouteAliasListRequest = {
        scope: {
          projectKey: url.searchParams.get("projectKey") ?? undefined,
          projectRoot: url.searchParams.get("projectRoot") ?? undefined,
          nodeId: url.searchParams.get("nodeId") ?? undefined,
        },
        targetAgentId: url.searchParams.get("targetAgentId") ?? undefined,
        targetSessionId: url.searchParams.get("targetSessionId") ?? undefined,
        includeInactive: parseBooleanQueryParam(url.searchParams.get("includeInactive")) ?? false,
        limit: Math.max(1, Math.min(Number.parseInt(url.searchParams.get("limit") ?? "200", 10) || 200, 1_000)),
        caller: {
          actorId: url.searchParams.get("actorId") ?? operatorActorId,
          currentDirectory: url.searchParams.get("currentDirectory") ?? undefined,
          nodeId,
        },
      };
      if (await forwardAliasIfRemote(query.scope?.nodeId, `${url.pathname}${url.search}`, "GET")) return;
      json(response, 200, { bindings: routeAliasService!.list(query) });
    } catch (error) {
      handleAliasError(error);
    }
    return;
  }

  // /v1/mesh/aliases/resolve is the remote-tier twin (mesh trust cone §4):
  // signed peers resolve aliases here in enforce mode; the local-tier route
  // below stays loopback-only and is never widened.
  if (method === "POST" && (url.pathname === "/v1/aliases/resolve" || url.pathname === "/v1/mesh/aliases/resolve")) {
    try {
      const body = await readRequestBody<RouteAliasResolveRequest>(request);
      if (await forwardAliasIfRemote(body.scope?.nodeId, url.pathname, "POST", body)) return;
      json(response, 200, routeAliasService!.resolve(body));
    } catch (error) {
      handleAliasError(error);
    }
    return;
  }

  if (method === "GET" && aliasHistoryMatch) {
    try {
      if (await forwardAliasIfRemote(url.searchParams.get("nodeId") ?? undefined, `${url.pathname}${url.search}`, "GET")) return;
      json(response, 200, { history: routeAliasService!.history(decodeURIComponent(aliasHistoryMatch[1]!)) });
    } catch (error) {
      handleAliasError(error);
    }
    return;
  }

  if (method === "PATCH" && aliasItemMatch) {
    try {
      const body = await readRequestBody<RouteAliasMutationRequest>(request);
      if (await forwardAliasIfRemote(body.scope?.nodeId, url.pathname, "PATCH", body)) return;
      json(response, 200, { binding: routeAliasService!.repoint(decodeURIComponent(aliasItemMatch[1]!), body) });
    } catch (error) {
      handleAliasError(error);
    }
    return;
  }

  if (method === "DELETE" && aliasItemMatch) {
    try {
      const body: RouteAliasMutationRequest = await readRequestBody<RouteAliasMutationRequest>(request).catch(() => ({}));
      if (await forwardAliasIfRemote(body.scope?.nodeId, url.pathname, "DELETE", body)) return;
      json(response, 200, { binding: routeAliasService!.unset(decodeURIComponent(aliasItemMatch[1]!), body) });
    } catch (error) {
      handleAliasError(error);
    }
    return;
  }
  const collaborationInvokeMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/collaboration\/records\/([^/]+)\/invoke$/)
    : null;
  const durableActionHeartbeatMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/durable-actions\/([^/]+)\/heartbeat$/)
    : null;
  const a2aApprovalDecideMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/a2a\/approvals\/([^/]+)\/decide$/)
    : null;
  if (url.pathname === "/v1/a2a/approvals" || a2aApprovalDecideMatch) {
    if (
      request.transportContext?.transport === "remote"
      || request.transportContext?.guest
      || request.transportContext?.scoped
      || request.transportContext?.peer
      || request.headers.origin !== undefined
      || request.headers["x-openscout-forwarded-node-id"] !== undefined
    ) {
      json(response, 403, { error: "local_only", detail: "A2A approval controls are machine-local." });
      return;
    }
    if (!a2aApprovalStore) {
      json(response, 503, { error: "a2a_approvals_unavailable" });
      return;
    }
    if (method === "GET" && url.pathname === "/v1/a2a/approvals") {
      const rawStatus = url.searchParams.get("status")?.trim();
      const status: A2AApprovalStatus | "all" =
        rawStatus === "pending" || rawStatus === "approved" || rawStatus === "denied" || rawStatus === "expired"
          ? rawStatus
          : "all";
      const rawLimit = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
      const approvals = a2aApprovalStore.list({ status, limit });
      json(response, 200, { approvals });
      return;
    }
    if (a2aApprovalDecideMatch) {
      if (!brokerAttributionRequiresOperator(request.transportContext)) {
        json(response, 403, { error: "operator_attribution_required" });
        return;
      }
      try {
        const approvalId = decodeURIComponent(a2aApprovalDecideMatch[1] ?? "");
        const body = await readRequestBody<A2AApprovalDecideRequest>(request, { maxBytes: 16 * 1024, requireJsonContentType: true });
        if (!isValidA2AApprovalDecision(body.decision)) {
          json(response, 400, { error: "invalid_decision", detail: "Expected decision 'approve' or 'deny'." });
          return;
        }
        const existing = a2aApprovalStore.get(approvalId);
        if (!existing) {
          json(response, 404, { error: "not_found", detail: `A2A approval not found: ${approvalId}` });
          return;
        }
        if (existing.status !== "pending") {
          json(response, 409, { error: existing.status === "expired" ? "approval_expired" : "already_decided", approval: existing });
          return;
        }
        const updated = a2aApprovalStore.decide(approvalId, body.decision, {
          note: typeof body.note === "string" ? body.note : undefined,
          decidedBy: typeof body.decidedBy === "string" && body.decidedBy.trim() ? body.decidedBy.trim() : "operator",
        });
        if (!updated) {
          json(response, 404, { error: "not_found" });
          return;
        }
        if (updated.status === "expired") {
          json(response, 409, { error: "approval_expired", approval: updated });
          return;
        }
        json(response, 200, { ok: true, approval: updated });
      } catch (error) {
        json(response, 400, { error: "invalid_request", detail: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    json(response, 405, { error: "method_not_allowed" });
    return;
  }

  const a2aAgentCardMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/a2a\/agents\/([^/]+)\/agent-card\.json$/)
    : null;
  const a2aAgentRpcMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/a2a\/agents\/([^/]+)\/rpc$/)
    : null;
  const threadEventsMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/thread-events$/)
    : null;
  const threadSnapshotMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/thread-snapshot$/)
    : null;
  const readCursorsMatch = method === "GET" || method === "POST"
    ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/read-cursors$/)
    : null;
  const conversationQuestionMatch = method === "POST" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/questions\/([^/]+)\/respond$/) : null;
  const conversationCorrectionsMatch = method === "POST" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/corrections$/) : null;
  const conversationPinsMatch = method === "POST" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/pins$/) : null;
  const agentThreadingMatch = method === "GET" || method === "POST" ? url.pathname.match(/^\/v1\/agents\/([^/]+)\/threading$/) : null;
  const conversationThreadingMatch = method === "POST" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/threading$/) : null;
  const conversationArchiveMatch = method === "POST" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/archive$/) : null;
  const conversationTitleMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/title$/)
    : null;
  const threadWatchStreamMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/thread-watches\/([^/]+)\/stream$/)
    : null;
  if ((url.pathname === "/v1/web/status" || url.pathname === "/v1/web/start" || url.pathname === "/v1/web/restart") && method === "OPTIONS") {
    response.writeHead(204, webControl.corsHeaders(request));
    response.end();
    return;
  }

  if (method === "GET" && url.pathname === "/health") {
    json(response, 200, await brokerService.readHealth());
    return;
  }

  if (method === "GET" && url.pathname === "/.host-info") {
    json(response, 200, readHostInfo ? await readHostInfo() : {
      schemaVersion: 1,
      source: "openscout-broker",
      updatedAtMs: Date.now(),
      nodeId,
      meshId,
      brokerUrl: `http://${host}:${port}`,
      ports: { broker: port },
    });
    return;
  }

  if (method === "GET" && url.pathname === "/.well-known/jwks.json") {
    if (!workloadGrantDiscovery) {
      json(response, 503, { error: "workload_grant_unavailable", detail: "workload signing keys are not configured" });
      return;
    }
    try {
      json(response, 200, workloadGrantDiscovery.jwks());
    } catch {
      json(response, 503, { error: "workload_grant_unavailable", detail: "workload signing keys are unavailable or failed validation" });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
    if (!workloadGrantDiscovery) {
      json(response, 503, { error: "workload_grant_unavailable", detail: "workload signing keys are not configured" });
      return;
    }
    try {
      // Confirm current signing keys are still valid before advertising discovery metadata.
      workloadGrantDiscovery.jwks();
      json(response, 200, workloadIssuerMetadata(workloadGrantDiscovery.issuer, {
        allowLoopbackHttp: workloadGrantDiscovery.allowLoopbackHttp ?? true,
      }));
    } catch {
      json(response, 503, { error: "workload_grant_unavailable", detail: "workload signing keys are unavailable or failed validation" });
    }
    return;
  }

  const parseA2AHttpWireContext = (): { kind: "local"; wireFormat: "strict" | "legacy" | "compat"; protocolVersion?: string } | undefined => {
    const rawVersionHeader = request.headers["a2a-version"];
    const protocolVersion = (Array.isArray(rawVersionHeader) ? rawVersionHeader[0] : rawVersionHeader)?.trim() || undefined;
    const rawFormat = url.searchParams.get("format")?.trim() || undefined;
    if (!protocolVersion && !rawFormat) return undefined;
    if (rawFormat && rawFormat !== "strict" && rawFormat !== "legacy" && rawFormat !== "compat") {
      throw Object.assign(new Error(`Unsupported A2A format: ${rawFormat}`), { code: -32602 });
    }
    const wireFormat = rawFormat === "strict" || rawFormat === "legacy" || rawFormat === "compat"
      ? rawFormat
      : protocolVersion?.startsWith("1.")
        ? "strict"
        : protocolVersion?.startsWith("0.")
          ? "legacy"
          : undefined;
    if (!wireFormat) {
      throw Object.assign(new Error(`Unsupported A2A-Version header: ${protocolVersion}`), { code: -32602 });
    }
    if (wireFormat === "strict" && protocolVersion && !protocolVersion.startsWith("1.")) {
      throw Object.assign(new Error("Strict A2A requires protocol version 1.x."), { code: -32602 });
    }
    return { kind: "local", wireFormat, ...(protocolVersion ? { protocolVersion } : {}) };
  };

  if (
    method === "GET"
    && (url.pathname === "/.well-known/agent-card.json" || url.pathname === "/v1/a2a/agent-card.json" || a2aAgentCardMatch)
  ) {
    let wireContext: ReturnType<typeof parseA2AHttpWireContext>;
    try {
      wireContext = parseA2AHttpWireContext();
    } catch (error) {
      a2aJson(response, 400, {
        error: "invalid_request",
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const pathAgentId = a2aAgentCardMatch
      ? decodeURIComponent(a2aAgentCardMatch[1] ?? "")
      : url.searchParams.get("agentId")?.trim() || undefined;
    const card = await a2aService.agentCardForRequest(url.origin, pathAgentId, wireContext);
    if (!card) {
      a2aJson(response, 404, {
        error: "not_found",
        detail: `A2A agent card not found: ${pathAgentId ?? "openscout"}`,
      });
      return;
    }
    a2aJson(response, 200, card);
    return;
  }

  if (method === "POST" && (url.pathname === "/a2a" || url.pathname === "/v1/a2a/rpc" || a2aAgentRpcMatch)) {
    try {
      const wireContext = parseA2AHttpWireContext();
      let body = await readRequestBody<A2AJsonRpcRequest>(request);
      if (["message/send", "message/sendStreaming", "SendMessage"].includes(body.method)) {
        const params = body.params as any;
        if (params?.message) {
          const attribution = brokerAttributionFor({ claimedActorId: params.message.metadata?.scoutRequesterId ?? "a2a-client",
            context: request.transportContext, personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
          body = { ...body, params: { ...params,
            message: { ...params.message, metadata: { ...params.message.metadata, scoutRequesterId: attribution.actorId, attribution } },
            metadata: { ...params.metadata, attribution },
          } };
        }
      }
      const pathAgentId = a2aAgentRpcMatch ? decodeURIComponent(a2aAgentRpcMatch[1] ?? "") : undefined;
      const result = await a2aService.handleJsonRpc(body, url.origin, pathAgentId, wireContext);
      a2aJson(response, result.error ? 200 : 200, result);
    } catch (error) {
      if (senderUnverified(response, error)) return;
      const withCode = error as Error & { code?: number };
      a2aJson(response, 200, a2aJsonRpcError(
        null,
        typeof withCode.code === "number" ? withCode.code : -32700,
        typeof withCode.code === "number"
          ? (withCode.message || "Invalid A2A request.")
          : `A2A JSON-RPC parse error: ${error instanceof Error ? error.message : String(error)}`,
      ));
    }
    return;
  }

  if (method === "POST" && (url.pathname === "/v1/hosts/web-request" || url.pathname === "/v1/mesh/web-request")) {
    try {
      const input = await readRequestBody<HostWebRequest & { nodeId?: string }>(request, { maxBytes: 36 * 1024 * 1024, requireJsonContentType: true });
      if (input.path === ATTACHMENT_READ_PATH) {
        const result = await executeHostAttachmentRead(input, request, url.pathname, deps.attachments ?? { nodeId, peerNode: () => undefined });
        json(response, 200, result); return;
      }
      if (!isAllowedHostWebRequest(input)) {
        json(response, 400, { error: "unsupported_host_operation" });
        return;
      }
      const result = url.pathname === "/v1/mesh/web-request"
        ? await webControl.requestForHost(input)
        : input.nodeId && forwardHostWebRequest
          ? await forwardHostWebRequest({ ...input, nodeId: input.nodeId })
          : { status: 400, body: { error: "Exact destination node is required" } };
      json(response, 200, result);
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/announce") {
    try {
      const parsed = announcementInput.safeParse(await readRequestBody<unknown>(request, {
        maxBytes: 16 * 1024, requireJsonContentType: true,
      }));
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        json(response, 400, { error: "invalid_announcement", detail: `${issue.path.join(".") || "body"}: ${issue.message}` });
        return;
      }
      json(response, 200, await webControl.announce(parsed.data));
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/web/status") {
    jsonWithHeaders(response, 200, await webControl.status(), webControl.corsHeaders(request));
    return;
  }

  if (method === "POST" && url.pathname === "/v1/web/start") {
    try {
      jsonWithHeaders(
        response,
        200,
        await webControl.startIfNeeded(webControl.startContextFromRequest(request)),
        webControl.corsHeaders(request),
      );
    } catch (error) {
      jsonWithHeaders(
        response,
        500,
        webControl.failureStatus(error),
        webControl.corsHeaders(request),
      );
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/web/restart") {
    try {
      jsonWithHeaders(
        response,
        200,
        await webControl.restartIfManaged(webControl.startContextFromRequest(request)),
        webControl.corsHeaders(request),
      );
    } catch (error) {
      jsonWithHeaders(
        response,
        500,
        webControl.failureStatus(error),
        webControl.corsHeaders(request),
      );
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/node") {
    const node = await brokerService.readNode();
    // Mesh trust cone §1: the signed node card rides the public node route so
    // enrolling peers can fetch and verify this node's identity. The gate mode
    // is operator-facing rollout state for `scout mesh status`.
    json(response, 200, meshTrust
      ? { ...node, card: meshTrust.nodeCard(), gateMode: meshTrust.gateMode() }
      : node);
    return;
  }

  // ─── Mesh trust enrollment (docs/proposals/mesh-trust-cone.md §3) ─────────
  // begin/reveal are the public handshake (rate-limited per remote address);
  // status/approve/reject are loopback-only operator acts — remote reachability
  // is denied by the ingress gate's route matrix, not here.

  if (method === "POST" && url.pathname === "/v1/trust/enroll/begin") {
    if (!meshTrust) {
      notFound(response);
      return;
    }
    const remoteAddress = request.transportContext?.remoteAddress ?? "unknown";
    if (!meshTrust.rateLimiter.allow(remoteAddress)) {
      json(response, 429, { error: "rate_limited", detail: "too many enrollment attempts" });
      return;
    }
    try {
      const body = await readRequestBody<{ card: SignedNodeCard; commitment: string }>(request);
      const result = meshTrust.enrollment.begin({
        card: body.card,
        commitment: body.commitment,
        remoteAddress,
      });
      json(response, 200, { ...result, card: meshTrust.nodeCard() });
    } catch (error) {
      trustEnrollmentFailure(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/trust/enroll/reveal") {
    if (!meshTrust) {
      notFound(response);
      return;
    }
    const remoteAddress = request.transportContext?.remoteAddress ?? "unknown";
    if (!meshTrust.rateLimiter.allow(remoteAddress)) {
      json(response, 429, { error: "rate_limited", detail: "too many enrollment attempts" });
      return;
    }
    try {
      const body = await readRequestBody<{ enrollmentId: string; nonce: string }>(request);
      json(response, 200, meshTrust.enrollment.reveal({
        enrollmentId: body.enrollmentId,
        nonce: body.nonce,
      }));
    } catch (error) {
      trustEnrollmentFailure(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/trust/enroll/status") {
    if (!meshTrust) {
      notFound(response);
      return;
    }
    const enrollmentId = url.searchParams.get("enrollmentId")?.trim();
    if (!enrollmentId) {
      badRequest(response, "missing enrollmentId");
      return;
    }
    try {
      json(response, 200, { enrollmentId, state: meshTrust.enrollment.status(enrollmentId) });
    } catch (error) {
      trustEnrollmentFailure(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/trust/enroll/approve") {
    if (!meshTrust) {
      notFound(response);
      return;
    }
    if (denyRemoteMutation()) return;
    try {
      const body = await readRequestBody<{ enrollmentId: string; tier: string }>(request);
      if (body.tier !== "observe" && body.tier !== "control") {
        badRequest(response, "tier must be observe or control");
        return;
      }
      const grant = approvePeerEnrollment(body.enrollmentId, body.tier);
      if (!grant) {
        json(response, 503, {
          error: "trust_persistence_unavailable",
          detail: "broker SQLite persistence is disabled; the grant was not persisted",
        });
        return;
      }
      json(response, 200, { grant });
    } catch (error) {
      trustEnrollmentFailure(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/trust/enroll/reject") {
    if (!meshTrust) {
      notFound(response);
      return;
    }
    if (denyRemoteMutation()) return;
    try {
      const body = await readRequestBody<{ enrollmentId: string }>(request);
      meshTrust.enrollment.reject({ enrollmentId: body.enrollmentId });
      json(response, 200, { enrollmentId: body.enrollmentId, state: "rejected" });
    } catch (error) {
      trustEnrollmentFailure(response, error);
    }
    return;
  }

  // Responder-side operator listing: lets the local CLI show in-flight
  // enrollments (SAS words included) so the operator can approve one.
  if (method === "GET" && url.pathname === "/v1/trust/enroll/sessions") {
    if (!meshTrust) {
      notFound(response);
      return;
    }
    json(response, 200, { sessions: meshTrust.enrollment.list() });
    return;
  }

  // ─── Mesh trust operator surface (docs/proposals/mesh-trust-cone.md §7) ───
  // peers/revoke/grant manage this node's own trusted_peers rows. All are
  // loopback-only operator acts (route matrix tier: local); remote peers can
  // never reach them.

  if (method === "GET" && url.pathname === "/v1/trust/peers") {
    if (!meshTrust) {
      notFound(response);
      return;
    }
    if (!meshTrust.peers) {
      trustPersistenceUnavailable(response);
      return;
    }
    // Scout 0.7.2: say per peer whether its ML-DSA-65 key is on file, and
    // which peers were refused for being classical-only, with the upgrade.
    const postQuantum = postQuantumStatusWithPairing();
    const withPostQuantum = (peer: TrustedPeerRecord) => ({
      ...peer,
      postQuantum: Boolean(trustedPeerPqSigningKey(peer.metadata)),
    });
    json(response, 200, {
      peers: meshTrust.peers.listTrustedPeers().map(withPostQuantum),
      // Keys on hold are listed apart, so older clients reading `peers` never
      // take one for a key in use.
      held: (meshTrust.peers.listHeldTrustedPeers?.() ?? []).map(withPostQuantum),
      postQuantum,
    });
    return;
  }

  if (method === "POST" && url.pathname === "/v1/trust/restore") {
    if (!meshTrust) {
      notFound(response);
      return;
    }
    if (denyRemoteMutation()) return;
    if (!meshTrust.peers?.restoreTrustedPeer) {
      trustPersistenceUnavailable(response);
      return;
    }
    try {
      const body = await readRequestBody<{ keyId: string }>(request);
      const keyId = normalizeTrustKeyId(body.keyId);
      if (!keyId) {
        badRequest(response, "keyId must be the full 64-char lowercase SHA-256 hex key ID");
        return;
      }
      if (!meshTrust.peers.restoreTrustedPeer(keyId)) {
        json(response, 404, {
          error: "not_on_hold",
          detail: "no trusted peer key on hold with that key ID",
        });
        return;
      }
      json(response, 200, { keyId, state: "restored" });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/trust/revoke") {
    if (!meshTrust) {
      notFound(response);
      return;
    }
    if (denyRemoteMutation()) return;
    if (!meshTrust.peers) {
      trustPersistenceUnavailable(response);
      return;
    }
    try {
      const body = await readRequestBody<{ keyId: string }>(request);
      const keyId = normalizeTrustKeyId(body.keyId);
      if (!keyId) {
        badRequest(response, "keyId must be the full 64-char lowercase SHA-256 hex key ID");
        return;
      }
      // Withdraw approval consent before revoking trust, including on Hub approvals.
      let revoked: boolean;
      try {
        revoked = revokeHubPeer(keyId);
      } catch {
        json(response, 503, { error: "approvals_config_unavailable" });
        return;
      }
      if (!revoked) {
        json(response, 404, {
          error: "unknown_peer",
          detail: "no active or held trusted peer with that key ID",
        });
        return;
      }
      json(response, 200, { keyId, state: "revoked" });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  // Two shapes (docs/proposals/mesh-trust-cone.md §7 "adjust tier"):
  // - {keyId, tier, label?} adjusts an existing peer's tier/label.
  // - {keyId, publicKey, fingerprint, label, tier, nodeId?, grantedVia?,
  //   tlsSpkiFingerprint?} installs a grant directly — SAS initiator confirm
  //   and SSH install-grant (§3c). Key ID and fingerprint are re-derived from
  //   the public key so a mismatched card cannot be stored. TLS pin is only
  //   stored when well-formed (never-clear on absent).
  if (method === "POST" && url.pathname === "/v1/trust/grant") {
    if (!meshTrust) {
      notFound(response);
      return;
    }
    if (denyRemoteMutation()) return;
    if (!meshTrust.peers) {
      trustPersistenceUnavailable(response);
      return;
    }
    try {
      const body = await readRequestBody<{
        keyId: string;
        tier: string;
        label?: string;
        publicKey?: string;
        fingerprint?: string;
        nodeId?: string;
        grantedVia?: string;
        tlsSpkiFingerprint?: string;
        pqSigningPublicKey?: string;
      }>(request);
      if (body.tier !== "observe" && body.tier !== "control") {
        badRequest(response, "tier must be observe or control");
        return;
      }
      const keyId = normalizeTrustKeyId(body.keyId);
      if (!keyId) {
        badRequest(response, "keyId must be the full 64-char lowercase SHA-256 hex key ID");
        return;
      }
      if (body.publicKey) {
        const label = body.label?.trim();
        const fingerprint = body.fingerprint?.trim();
        if (!label || !fingerprint) {
          badRequest(response, "a direct grant requires label and fingerprint alongside publicKey");
          return;
        }
        if (nodeKeyId(body.publicKey) !== keyId) {
          badRequest(response, "keyId does not match the supplied public key");
          return;
        }
        if (nodeFingerprint(body.publicKey) !== fingerprint) {
          badRequest(response, "fingerprint does not match the supplied public key");
          return;
        }
        const grantedVia =
          body.grantedVia === "ssh" || body.grantedVia === "github" || body.grantedVia === "sas"
            ? body.grantedVia
            : "sas";
        const tlsPin = body.tlsSpkiFingerprint?.trim();
        if (tlsPin !== undefined && tlsPin !== "" && !/^[0-9a-f]{64}$/.test(tlsPin)) {
          badRequest(response, "tlsSpkiFingerprint must be 64 lowercase hex chars when provided");
          return;
        }
        const pqKey = body.pqSigningPublicKey?.trim();
        if (pqKey && Buffer.from(pqKey, "base64").length !== 1952 /* ML-DSA-65 public key */) {
          badRequest(response, "pqSigningPublicKey must be a base64 ML-DSA-65 public key");
          return;
        }
        const peer: TrustedPeerRecord = {
          keyId,
          publicKey: body.publicKey,
          fingerprint,
          ...(body.nodeId?.trim() ? { nodeId: body.nodeId.trim() } : {}),
          label,
          tier: body.tier,
          grantedVia,
          grantedAt: Date.now(),
          ...(tlsPin ? { tlsSpkiFingerprint: tlsPin } : {}),
          ...(pqKey ? { metadata: { [TRUSTED_PEER_PQ_KEY_METADATA]: pqKey } } : {}),
        };
        // An enrollment: a node trusted again under a new key puts its old one on hold.
        const superseded = meshTrust.peers.upsertTrustedPeer(peer, { supersede: true }) ?? [];
        json(response, 200, { peer, ...(superseded.length > 0 ? { superseded } : {}) });
        return;
      }
      const existing = meshTrust.peers.trustedPeer(keyId);
      if (!existing) {
        json(response, 404, {
          error: "unknown_peer",
          detail: "no active trusted peer with that key ID; enroll first (scout mesh enroll)",
        });
        return;
      }
      const peer: TrustedPeerRecord = {
        ...existing,
        tier: body.tier,
        label: body.label?.trim() || existing.label,
      };
      meshTrust.peers.upsertTrustedPeer(peer);
      json(response, 200, { peer });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/home") {
    json(response, 200, await brokerService.readHome?.());
    return;
  }

  if (method === "GET" && url.pathname === "/v1/notification-routing") {
    if (denyRemoteMutation()) return;
    if (!brokerService.readNotificationRouting) { notFound(response); return; }
    json(response, 200, await brokerService.readNotificationRouting());
    return;
  }

  if (method === "GET" && url.pathname === "/v1/agent-directory") {
    if (denyRemoteMutation()) return;
    if (!brokerService.readAgentDirectory) { notFound(response); return; }
    json(response, 200, await brokerService.readAgentDirectory());
    return;
  }

  // /v1/mesh/snapshot is the narrow remote-tier discovery endpoint (mesh trust
  // cone §4): peer discovery (fetchPeerAgents) reads agents & endpoints only.
  // Unbounded local /v1/snapshot is retired; local callers read Spine collections.
  if (method === "GET" && url.pathname === "/v1/mesh/snapshot") {
    if (brokerService.readMeshSnapshotBody) {
      // Encoded once per registry version; `since` does not narrow this scope.
      const body = brokerService.readMeshSnapshotBody();
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": body.byteLength });
      response.end(body);
      return;
    }
    const since = parseSince(url);
    const snapshot = await brokerService.readSnapshot({ since, scope: "agents" });
    json(response, 200, withRosterTags(snapshot, new Map()));
    return;
  }

  if (method === "GET" && url.pathname === "/v1/conversations") {
    if (denyRemoteMutation()) return;
    if (brokerService.readConversations) {
      json(response, 200, await brokerService.readConversations({
        kind: url.searchParams.get("kind")?.trim() || undefined,
        includeReadCursors: parseBooleanQueryParam(url.searchParams.get("includeReadCursors")),
      }));
      return;
    }
    const peek = runtime.peek?.();
    const allConversations = peek?.conversations ?? runtime.snapshot().conversations;
    const kind = url.searchParams.get("kind")?.trim() || undefined;
    const conversations = kind
      ? Object.fromEntries(Object.entries(allConversations).filter(([, c]) => c.kind === kind))
      : { ...allConversations };
    const includeReadCursors = parseBooleanQueryParam(url.searchParams.get("includeReadCursors"));
    json(response, 200, {
      conversations,
      ...(includeReadCursors ? { readCursors: { ...(peek?.readCursors ?? {}) } } : {}),
    });
    return;
  }

  if (method === "GET" && url.pathname === "/v1/bindings") {
    if (denyRemoteMutation()) return;
    try {
      const param = (name: string) => url.searchParams.get(name)?.trim() || undefined;
      const bindings = runtime.peek?.()?.bindings
        ?? (runtime.snapshot() as { bindings?: Record<string, ConversationBinding> }).bindings ?? {};
      json(response, 200, {
        bindings: findConversationBindings(bindings, {
          conversationId: param("conversationId"),
          platform: param("platform"),
          externalChannelId: param("externalChannelId"),
          externalThreadId: url.searchParams.has("externalThreadId") ? url.searchParams.get("externalThreadId")!.trim() : undefined,
          installationId: param("installationId"),
        }),
      });
    } catch (error) {
      json(response, error instanceof TypeError ? 400 : 503,
        { error: "bindings_unavailable", detail: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  const conversationThreadsMatch = method === "GET" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/threads$/) : null;
  if (conversationThreadsMatch) {
    if (denyRemoteMutation()) return;
    try {
      const id = decodeURIComponent(conversationThreadsMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid conversation id");
      const peek = runtime.peek?.();
      // listConversationThreads only reads; copy the registry only without a live view.
      const full = peek?.conversations && peek.invocations && peek.flights ? undefined : runtime.snapshot();
      const snapshot = {
        conversations: peek?.conversations ?? full!.conversations,
        invocations: peek?.invocations ?? full?.invocations,
        flights: peek?.flights ?? (full as { flights?: Record<string, FlightRecord> } | undefined)?.flights,
      };
      if (!Object.hasOwn(snapshot.conversations, id)) {
        json(response, 404, { error: "conversation_not_found" });
        return;
      }
      const limitParam = url.searchParams.get("limit")?.trim();
      const limit = limitParam ? Number(limitParam) : undefined;
      if (limit !== undefined && !Number.isFinite(limit)) throw new TypeError("invalid limit");
      json(response, 200, listConversationThreads(snapshot, id, {
        cursor: url.searchParams.get("cursor")?.trim() || undefined,
        limit,
        includeArchived: parseBooleanQueryParam(url.searchParams.get("includeArchived")),
      }));
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 503,
        { error: "conversation_threads_unavailable", detail: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  const conversationReadMatch = method === "GET" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)$/) : null;
  if (conversationReadMatch) {
    if (denyRemoteMutation()) return;
    try {
      const id = decodeURIComponent(conversationReadMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid conversation id");
      const conversation = brokerService.readConversationById
        ? await brokerService.readConversationById(id)
        : (() => {
            const allConversations = runtime.peek?.()?.conversations ?? runtime.snapshot().conversations;
            return Object.hasOwn(allConversations, id) ? allConversations[id]! : null;
          })();
      json(response, conversation ? 200 : 404, conversation ? { conversation } : { error: "conversation_not_found" });
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 503,
        { error: "conversation_read_unavailable", detail: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/capabilities/availability") {
    if (!brokerService.readCapabilityAvailability) {
      notFound(response);
      return;
    }
    const capabilityId = url.searchParams.get("capabilityId")?.trim();
    if (!capabilityId) {
      badRequest(response, "missing capabilityId");
      return;
    }
    json(response, 200, await brokerService.readCapabilityAvailability({
      capabilityId,
      methodName: url.searchParams.get("methodName")?.trim() || undefined,
      requireReady: parseBooleanQueryParam(url.searchParams.get("requireReady")),
      force: parseBooleanQueryParam(url.searchParams.get("force")),
    }));
    return;
  }

  if (method === "GET" && url.pathname === "/v1/capabilities") {
    if (!brokerService.readCapabilities) {
      notFound(response);
      return;
    }
    json(response, 200, await brokerService.readCapabilities({
      force: parseBooleanQueryParam(url.searchParams.get("force")),
    }));
    return;
  }

  if (method === "GET" && url.pathname === "/v1/runtime-catalog") {
    if (!brokerService.readRuntimeCatalog) {
      notFound(response);
      return;
    }
    json(response, 200, await brokerService.readRuntimeCatalog({
      force: parseBooleanQueryParam(url.searchParams.get("force")),
    }));
    return;
  }

  if (url.pathname === "/v1/session-names") {
    // Session names are machine-local metadata, like the roster.
    const context = request.transportContext;
    if (context && (context.transport === "remote" || context.guest || context.scoped)) {
      json(response, 403, { error: "local_only", detail: "session names are machine-local" });
      return;
    }
    if (!sessionNameService) {
      json(response, 503, { error: "session_names_unavailable", detail: "session names require broker SQLite persistence" });
      return;
    }
    if (method === "GET" && url.pathname === "/v1/session-names") {
      json(response, 200, { names: sessionNameService.list() } satisfies SessionNameListResult);
      return;
    }
    if (method === "POST" && url.pathname === "/v1/session-names") {
      try {
        const body = await readRequestBody<SessionNameSetRequest>(request);
        if (!body || typeof body !== "object" || !("name" in body)) {
          json(response, 400, { error: "invalid_session_name", detail: "the body needs a name (null or empty clears it)" });
          return;
        }
        json(response, 200, sessionNameService.set(body));
      } catch (error) {
        if (error instanceof SessionNameTargetError) {
          json(response, error.code === "session_not_found" ? 404 : error.code === "ambiguous_session" ? 409 : 400, {
            error: error.code,
            detail: error.message,
            ...(error.candidates.length ? { candidates: error.candidates } : {}),
          });
          return;
        }
        badRequest(response, error);
      }
      return;
    }
    json(response, 405, { error: "method_not_allowed" });
    return;
  }

  if (method === "GET" && url.pathname === "/v1/topology/snapshot") {
    json(response, 200, await getHarnessTopologySnapshot(url.searchParams.get("force") === "1"));
    return;
  }

  if (method === "GET" && url.pathname === "/v1/tail/discover") {
    const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
    const scope = parseTailDiscoveryScope(url.searchParams.get("scope"));
    const limit = parseTailDiscoveryLimit(url.searchParams.get("limit"));
    const start = performance.now();
    const discoveryOptions: TailDiscoveryOptions = {
      force,
      ...(scope ? { scope } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
    const timingDesc = [scope, limit ? `limit-${limit}` : null].filter(Boolean).join("-");
    const parentChainParam = url.searchParams.get("parentChain")?.trim().toLowerCase();
    const shaped = trimTailDiscoverySnapshot(
      shapeTailDiscoverySnapshot(await getTailDiscovery(discoveryOptions), {
        includeParentChain: !(parentChainParam === "0" || parentChainParam === "false"),
        pid: parseTailDiscoveryPid(url.searchParams.get("pid")),
      }),
      limit,
    );
    const payload = sessionNameService
      ? { ...shaped, transcripts: sessionNameService.applyToTranscripts(shaped.transcripts) }
      : shaped;
    jsonWithHeaders(response, 200, payload, {
      "Server-Timing": serverTimingHeader([{
        name: force ? "tail-discover-force" : "tail-discover",
        dur: performance.now() - start,
        ...(timingDesc ? { desc: timingDesc } : {}),
      }]),
    });
    return;
  }

  const budgetSession = method === "GET" ? url.pathname.match(/^\/v1\/budget\/sessions\/([^/]+)$/) : null;
  if (budgetSession || (method === "GET" && (url.pathname === "/v1/budget/usage" || url.pathname === "/v1/budget/summary"))
    || (method === "POST" && url.pathname === "/v1/budget/usage")) {
    let query: BudgetQuery;
    try {
      query = method === "GET" ? budgetRead(url, budgetSession?.[1])
        : budgetWrite(await readRequestBody(request, { maxBytes: 1024 * 1024 }));
    } catch (error) {
      badRequest(response, error);
      return;
    }
    if (!brokerService.budget) {
      json(response, 503, { error: "budget_storage_unavailable" });
      return;
    }
    try {
      json(response, 200, await brokerService.budget(query));
    } catch {
      json(response, 503, { error: "budget_storage_unavailable" });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/tail/usage") {
    if (!readTailSessionUsage) {
      notFound(response);
      return;
    }
    const refs = url.searchParams.getAll("sessionId")
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean);
    if (refs.length === 0) {
      badRequest(response, new Error("sessionId is required"));
      return;
    }
    if (refs.length > TAIL_SESSION_USAGE_MAX_REFS) {
      badRequest(response, new Error(`at most ${TAIL_SESSION_USAGE_MAX_REFS} sessionId values`));
      return;
    }
    json(response, 200, await readTailSessionUsage(refs));
    return;
  }

  if ((method === "GET" || method === "POST") && url.pathname === "/v1/repo-watch/warm") {
    void brokerRepoTailService.warmRepoWatchSnapshot("http-nudge");
    json(response, 202, { ok: true, status: "queued" });
    return;
  }

  if (method === "GET" && url.pathname === "/v1/repo-watch/snapshot") {
    json(response, 200, await brokerRepoTailService.readRepoWatchSnapshotForUrl(url));
    return;
  }

  if (method === "GET" && url.pathname === "/v1/tail/recent") {
    try { parseTailRecentFilters(url); } catch { json(response, 400, { error: "invalid_tail_filters" }); return; }
    const requestedNodeId = url.searchParams.get("nodeId")?.trim();
    if (requestedNodeId && requestedNodeId !== nodeId) {
      if (!proxyRemoteTailRecent) {
        json(response, 503, { error: "remote_tail_unavailable" });
        return;
      }
      const proxied = await proxyRemoteTailRecent(requestedNodeId, url);
      json(response, proxied.status, proxied.body);
      return;
    }
    const result = await brokerRepoTailService.readTailRecentPayloadWithTiming(url);
    jsonWithHeaders(response, 200, result.payload, {
      "Server-Timing": serverTimingHeader(result.timings),
    });
    return;
  }

  if (method === "GET" && url.pathname === "/v1/mesh/tail/recent") {
    let filters: ReturnType<typeof parseTailRecentFilters>;
    try { filters = parseTailRecentFilters(url); } catch { json(response, 400, { error: "invalid_tail_filters" }); return; }
    if (!filters.sessionId?.trim() && !filters.query?.trim()) {
      json(response, 400, { error: "session_or_query_required", detail: "GET /v1/mesh/tail/recent requires sessionId or query" });
      return;
    }
    const sanitized = new URL(url.toString());
    const parsedLimit = Number.parseInt(sanitized.searchParams.get("limit") ?? "40", 10);
    const boundedLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 100) : 40;
    sanitized.searchParams.set("limit", String(boundedLimit));
    const result = await brokerRepoTailService.readTailRecentPayloadWithTiming(sanitized);
    jsonWithHeaders(response, 200, redactSecretsDeep(result.payload), {
      "Server-Timing": serverTimingHeader(result.timings),
    });
    return;
  }

  if (method === "GET" && url.pathname === "/v1/tail/stream") {
    serveTailSseStream({ request, response, url });
    return;
  }

  if (method === "POST" && url.pathname === "/v1/topology/nudge") {
    json(response, 200, await nudgeHarnessTopologyScan());
    return;
  }

  if (method === "GET" && url.pathname === "/v1/message-reactions") {
    const channelId = url.searchParams.get("conversationId")?.trim()
      || url.searchParams.get("channelId")?.trim();
    if (!channelId) {
      badRequest(response, new Error("conversationId is required"));
      return;
    }
    try {
      json(response, 200, await brokerService.listMessageReactions?.(channelId) ?? []);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  const messageReadMatch = method === "GET" ? url.pathname.match(/^\/v1\/messages\/([^/]+)$/) : null;
  if (messageReadMatch) {
    try {
      const id = decodeURIComponent(messageReadMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid message id");
      if (!deps.readMessage) throw new Error("Message storage is unavailable.");
      const message = await deps.readMessage(id);
      json(response, message ? 200 : 404, message ? { message } : { error: "message_not_found" });
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 503,
        { error: "message_read_unavailable", detail: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/messages") {
    json(response, 200, await brokerService.readMessages?.({
      conversationId: url.searchParams.get("conversationId")?.trim() || undefined,
      participantId: url.searchParams.get("participantId")?.trim() || undefined,
      inboxOnly: url.searchParams.get("inboxOnly") === "1",
      since: parseSince(url),
      limit: parseLimit(url),
    }));
    return;
  }

  if (method === "GET" && url.pathname === "/v1/broker/messages") {
    const agentId = url.searchParams.get("agentId")?.trim();
    if (!agentId) {
      badRequest(response, new Error("agentId is required"));
      return;
    }
    json(response, 200, await brokerService.readAgentBrokerFeed?.({
      agentId,
      since: parseSince(url),
      limit: parseLimit(url),
      includeAcknowledged: url.searchParams.get("includeAcknowledged") === "1"
        || url.searchParams.get("includeAcknowledged") === "true",
    }));
    return;
  }

  if (threadEventsMatch) {
    try {
      const conversationId = decodeURIComponent(threadEventsMatch[1] ?? "");
      const afterSeq = Number.parseInt(url.searchParams.get("afterSeq") ?? "0", 10);
      json(response, 200, await brokerService.readThreadEvents?.({
        conversationId,
        afterSeq: Number.isFinite(afterSeq) && afterSeq > 0 ? afterSeq : 0,
        limit: parseLimit(url),
      }));
    } catch (error) {
      threadWatchError(response, error);
    }
    return;
  }

  if (threadSnapshotMatch) {
    try {
      const conversationId = decodeURIComponent(threadSnapshotMatch[1] ?? "");
      json(response, 200, await brokerService.readThreadSnapshot?.(conversationId));
    } catch (error) {
      threadWatchError(response, error);
    }
    return;
  }

  if (readCursorsMatch && method === "GET") {
    const conversationId = decodeURIComponent(readCursorsMatch[1] ?? "");
    json(response, 200, listReadCursorsForConversation(conversationId));
    return;
  }

  if (readCursorsMatch && method === "POST") {
    try {
      const conversationId = decodeURIComponent(readCursorsMatch[1] ?? "");
      const body = await readRequestBody<{
        actorId?: string;
        operation?: "preferences";
        change?: unknown;
        readerNodeId?: string;
        lastReadMessageId?: string;
        lastReadSeq?: number;
        lastReadAt?: number;
        metadata?: Record<string, unknown>;
      }>(request);
      if (body.operation === "preferences") {
        if (!updateChatPreferences || typeof body.actorId !== "string" || !body.actorId.trim()) throw new Error("Preference writer and actor are required.");
        const preferences = await updateChatPreferences(conversationId, attributedActorId(body.actorId), body.change);
        json(response, 200, { ok: true, preferences });
        return;
      }
      const cursor = await resolveReadCursor(conversationId, body);
      await recordReadCursor(cursor);
      const acknowledgedDeliveries = await acknowledgeDeliveriesForReadCursor(cursor);
      json(response, 200, { ok: true, cursor, acknowledgedDeliveries });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  /**
   * Name a conversation. An empty title hands it back to automatic naming.
   *
   * Goes out as an ordinary `conversation.upsert` so it journals, replicates
   * and reaches every surface the same way any other conversation change does.
   * The operator mark rides on metadata, and the derivation side reads it back
   * (see conversation-title.ts) so nothing automatic renames it again.
   */
  if (conversationQuestionMatch) {
    try {
      if (!respondToChatQuestion) throw new Error("Question responses are unavailable.");
      const body = await readRequestBody<{ actorId?: unknown; isOperator?: unknown; change?: unknown }>(request);
      if (typeof body.actorId !== "string" || !body.actorId.trim() || typeof body.isOperator !== "boolean") throw new ChatQuestionError(400, "Invalid question response identity.");
      const actorId = attributedActorId(body.actorId);
      const isOperator = body.isOperator && brokerAttributionRequiresOperator(request.transportContext);
      const record = await respondToChatQuestion(decodeURIComponent(conversationQuestionMatch[1]!), decodeURIComponent(conversationQuestionMatch[2]!), actorId, isOperator, body.change);
      json(response, 200, { ok: true, record });
    } catch (error) {
      if (error instanceof ChatQuestionError) json(response, error.status, { error: error.message, status: error.status });
      else badRequest(response, error);
    }
    return;
  }

  if (conversationCorrectionsMatch) {
    try {
      if (!correctChatMessage) throw new Error("Message corrections are unavailable.");
      const body = await readRequestBody<{ messageId?: unknown; actorId?: unknown; canModerate?: unknown; change?: unknown }>(request);
      if (typeof body.actorId !== "string" || !body.actorId.trim() || typeof body.messageId !== "string" || typeof body.canModerate !== "boolean") throw new Error("Invalid message correction request.");
      const actorId = attributedActorId(body.actorId);
      const canModerate = body.canModerate && brokerAttributionRequiresOperator(request.transportContext);
      const message = await correctChatMessage(decodeURIComponent(conversationCorrectionsMatch[1]!), body.messageId, actorId, canModerate, body.change);
      json(response, 200, { ok: true, message });
    } catch (error) {
      if (error instanceof ChatMessageCorrectionError) json(response, error.status, { error: error.message, status: error.status });
      else badRequest(response, error);
    }
    return;
  }

  if (conversationPinsMatch) {
    try {
      if (!updateConversationPins) throw new Error("Channel pins are unavailable.");
      const body = await readRequestBody<{ actorId?: unknown; change?: unknown }>(request);
      if (typeof body.actorId !== "string" || !body.actorId.trim()) throw new Error("actorId is required");
      const conversation = await updateConversationPins(decodeURIComponent(conversationPinsMatch[1]!), attributedActorId(body.actorId), body.change);
      json(response, conversation ? 200 : 404, conversation ? { ok: true, conversation } : { error: "unknown conversation" });
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (agentThreadingMatch) {
    try {
      if (!agentThreadingSettings) throw new Error("Agent threading is unavailable; update the runtime.");
      const agentId = decodeURIComponent(agentThreadingMatch[1]!);
      if (method === "GET") {
        json(response, 200, await readAgentThreadingSettings(agentId, agentThreadingSettings));
      } else {
        const body = await readRequestBody<{ threading?: unknown; scope?: unknown; dryRun?: unknown }>(request);
        if (!("threading" in body)) throw new Error("threading is required: \"fork\", \"off\" or null");
        json(response, 200, { ok: true, ...await setAgentThreadingSettings(agentId, { threading: body.threading, scope: body.scope, dryRun: body.dryRun === true }, agentThreadingSettings) });
      }
    } catch (error) {
      if (error instanceof UnknownAgentThreadingTargetError) json(response, 404, { error: error.message });
      else badRequest(response, error);
    }
    return;
  }

  if (conversationArchiveMatch) {
    try {
      if (!setThreadArchived) throw new Error("Thread archiving is unavailable; update the runtime.");
      const body = await readRequestBody<{ archived?: unknown; dryRun?: unknown }>(request);
      if (body.archived !== undefined && typeof body.archived !== "boolean") throw new Error("archived must be true or false");
      const result = await setThreadArchived(decodeURIComponent(conversationArchiveMatch[1]!), body.archived !== false, { dryRun: body.dryRun === true, localNodeId: nodeId });
      json(response, result ? 200 : 404, result ? { ok: true, dryRun: body.dryRun === true, ...result } : { error: "unknown conversation" });
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (conversationThreadingMatch) {
    try {
      if (!setConversationThreading) throw new Error("Conversation threading is unavailable; update the runtime.");
      const body = await readRequestBody<{ threading?: unknown; dryRun?: unknown }>(request);
      if (!("threading" in body)) throw new Error("threading is required: \"fork\", \"off\" or null");
      const result = await setConversationThreading(decodeURIComponent(conversationThreadingMatch[1]!), body.threading, { dryRun: body.dryRun === true, localNodeId: nodeId });
      json(response, result ? 200 : 404, result ? { ok: true, dryRun: body.dryRun === true, ...result } : { error: "unknown conversation" });
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (conversationTitleMatch) {
    try {
      const conversationId = decodeURIComponent(conversationTitleMatch[1] ?? "");
      const body = await readRequestBody<{ title?: unknown }>(request);
      const named = normalizeConversationTitle(body.title);
      const next = await setConversationTitle(conversationId, named);
      if (!next) {
        json(response, 404, { error: "unknown conversation", conversationId });
        return;
      }
      json(response, 200, { ok: true, conversation: next, titled: Boolean(named) });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/events") {
    json(response, 200, runtime.recentEvents(parseLimit(url)));
    return;
  }

  if (method === "GET" && url.pathname === "/v1/activity") {
    json(response, 200, await brokerService.readActivity?.({
      limit: parseLimit(url),
      agentId: url.searchParams.get("agentId") ?? undefined,
      actorId: url.searchParams.get("actorId") ?? undefined,
      conversationId: url.searchParams.get("conversationId") ?? undefined,
    }));
    return;
  }

  if (method === "POST" && url.pathname === "/v1/work/retry" && deps.workRetry) {
    try { json(response, 200, await deps.workRetry.retry(await readRequestBody<import("@openscout/protocol").WorkRetryRequest>(request, { maxBytes: 16 * 1024 }))); }
    catch (error) {
      if (error instanceof WorkLifecycleError) json(response, error.status, { error: error.message });
      else badRequest(response, error);
    }
    return;
    }

  if (deps.derivedRecords && (url.pathname === "/v1/derived" || url.pathname === "/v1/derived/pending")) {
    const derived = deps.derivedRecords;
    try {
      if (method === "GET" && url.pathname === "/v1/derived/pending") {
        json(response, 200, { pending: derived.pending({ limit: parseLimit(url) }) });
        return;
      }
      if (method === "GET" && url.pathname === "/v1/derived") {
        json(response, 200, derived.read({
          workId: url.searchParams.get("workId") ?? "",
          kind: url.searchParams.get("kind") ?? "",
          producerVersion: url.searchParams.get("producerVersion") ?? undefined,
        }));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/derived") {
        json(response, 200, await derived.write(await readRequestBody<DerivedWriteRequest>(request, { maxBytes: 64 * 1024 })));
        return;
      }
    } catch (error) {
      if (error instanceof DerivedRecordError) json(response, error.status, { error: error.message });
      else badRequest(response, error);
      return;
    }
  }

  const boardMatch = method === "GET" ? url.pathname.match(/^\/v1\/boards\/([^/]+)$/) : null;
  if (deps.boards && (boardMatch || (method === "GET" && url.pathname === "/v1/boards"))) {
    try {
      if (!boardMatch) {
        json(response, 200, deps.boards.list());
        return;
      }
      const closedSince = Number(url.searchParams.get("closedSince"));
      const filter = BOARD_FILTERS.find(value => value === url.searchParams.get("filter"));
      if (url.searchParams.has("filter") && !filter) throw new WorkLifecycleError(400, "Unknown board filter.");
      json(response, 200, deps.boards.read(decodeURIComponent(boardMatch[1]!), {
        filter,
        closedSince: Number.isFinite(closedSince) && closedSince > 0 ? closedSince : undefined,
        ...(url.searchParams.has("perColumn") && { perColumn: Number(url.searchParams.get("perColumn")) }),
        ...(url.searchParams.has("column") && { column: url.searchParams.get("column")! }),
        ...(url.searchParams.has("cursor") && { cursor: url.searchParams.get("cursor")! }),
        limit: parseLimit(url),
      }));
    } catch (error) {
      if (error instanceof WorkLifecycleError) json(response, error.status, { error: error.message });
      else badRequest(response, error);
    }
    return;
  }

  if (deps.workOrchestrator) {
    const orchestrator = deps.workOrchestrator;
    if (method === "POST" && url.pathname === "/v1/work/start") {
      try {
        const body = await readRequestBody<WorkPlanSpec>(request, { maxBytes: 256 * 1024 });
        const attribution = brokerAttributionFor({ claimedActorId: body.requesterId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
        const result = await orchestrator.start({ ...body, requesterId: attribution.actorId });
        json(response, 200, result);
      } catch (error) {
        if (senderUnverified(response, error)) return;
        const status = (error as { status?: number } | null)?.status;
        if (typeof status === "number" && status >= 400 && status < 600) {
          const code = (error as { code?: string } | null)?.code;
          json(response, status, {
            error: error instanceof Error ? error.message : String(error),
            ...(code ? { code } : {}),
          });
        } else {
          badRequest(response, error);
        }
      }
      return;
    }

    if (method === "GET" && url.pathname === "/v1/work/runs") {
      try {
        const state = url.searchParams.get("state")?.trim() as "active" | "paused" | "completed" | "cancelled" | undefined;
        const mode = url.searchParams.get("mode")?.trim() as WorkPlanMode | undefined;
        json(response, 200, { runs: orchestrator.list({ state, mode }) });
      } catch (error) {
        badRequest(response, error);
      }
      return;
    }

    const runDetailMatch = /^\/v1\/work\/runs\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && runDetailMatch) {
      try {
        const runId = decodeURIComponent(runDetailMatch[1]!);
        const detail = await orchestrator.reconcileRun(runId);
        if (!detail) {
          json(response, 404, { error: `No work run found for "${runId}".` });
          return;
        }
        json(response, 200, detail);
      } catch (error) {
        badRequest(response, error);
      }
      return;
    }

    const cancelMatch = /^\/v1\/work\/([^/]+)\/cancel$/.exec(url.pathname);
    if (method === "POST" && cancelMatch) {
      try {
        const id = decodeURIComponent(cancelMatch[1]!);
        const body = await readRequestBody<{ reason?: unknown }>(request, {
          maxBytes: 16 * 1024,
        });
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          json(response, 400, { error: "Cancel body must be a JSON object." });
          return;
        }
        if (body.reason !== undefined && typeof body.reason !== "string") {
          json(response, 400, { error: "Cancel reason must be a string." });
          return;
        }
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        const result = await orchestrator.cancel(id, reason);
        json(response, 200, result);
      } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        if (typeof status === "number" && status >= 400 && status < 600) {
          const code = (error as { code?: string } | null)?.code;
          json(response, status, {
            error: error instanceof Error ? error.message : String(error),
            ...(code ? { code } : {}),
          });
        } else {
          badRequest(response, error);
        }
      }
      return;
    }

    // Operator commands on a running swarm: pause, resume, and member changes.
    const runCommandMatch = /^\/v1\/work\/([^/]+)\/(pause|resume|workers)$/.exec(url.pathname)
      ?? /^\/v1\/work\/([^/]+)\/workers\/(\d+)\/(cancel|reassign)$/.exec(url.pathname);
    if (method === "POST" && runCommandMatch) {
      const sendCommandError = (error: unknown) => {
        if (senderUnverified(response, error)) return;
        const status = (error as { status?: number } | null)?.status;
        if (typeof status === "number" && status >= 400 && status < 600) {
          const code = (error as { code?: string } | null)?.code;
          json(response, status, {
            error: error instanceof Error ? error.message : String(error),
            ...(code ? { code } : {}),
          });
        } else {
          badRequest(response, error);
        }
      };
      try {
        const id = decodeURIComponent(runCommandMatch[1]!);
        const body = await readRequestBody<Record<string, unknown>>(request, { maxBytes: 64 * 1024 });
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          json(response, 400, { error: "Command body must be a JSON object." });
          return;
        }
        for (const key of ["reason", "worker", "item", "note", "requestId", "requesterId"] as const) {
          if (body[key] !== undefined && typeof body[key] !== "string") {
            json(response, 400, { error: `${key} must be a string.` });
            return;
          }
        }
        const text = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : undefined);
        const attribution = brokerAttributionFor({ claimedActorId: text("requesterId"), context: request.transportContext,
          personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
        const actorId = attribution.actorId;
        const verb = runCommandMatch.length === 4 ? runCommandMatch[3]! : runCommandMatch[2]!;
        const index = runCommandMatch.length === 4 ? Number(runCommandMatch[2]) : -1;
        let result: unknown;
        if (verb === "pause") {
          result = await orchestrator.pause(id, { reason: text("reason"), actorId });
        } else if (verb === "resume") {
          result = await orchestrator.resume(id, { actorId });
        } else if (verb === "workers") {
          result = await orchestrator.addWorker(id, {
            worker: text("worker"), item: text("item"), requestId: text("requestId"), actorId,
          });
        } else if (verb === "cancel") {
          result = await orchestrator.removeWorker(id, index, {
            reason: text("reason"), requestId: text("requestId"), actorId,
          });
        } else {
          const worker = text("worker");
          if (!worker?.trim()) {
            json(response, 400, { error: "worker is required.", code: "missing_worker" });
            return;
          }
          result = await orchestrator.reassignWorker(id, index, {
            worker, note: text("note"), requestId: text("requestId"), actorId,
          });
        }
        json(response, 200, result);
      } catch (error) {
        sendCommandError(error);
      }
      return;
    }
  }

  if (deps.workSweeps && (url.pathname === "/v1/work/sweeps" || url.pathname.startsWith("/v1/work/sweeps/"))) {
    const sweeps = deps.workSweeps;
    try {
      if (method === "GET" && url.pathname === "/v1/work/sweeps") {
        const connectionId = url.searchParams.get("connectionId")?.trim() || undefined;
        const state = url.searchParams.get("state")?.trim() as "active" | "paused" | "completed" | "cancelled" | undefined;
        json(response, 200, { sweeps: sweeps.list({ connectionId, state }) });
        return;
      }
      if (method === "POST" && url.pathname === "/v1/work/sweeps") {
        const body = await readRequestBody<StartBrokerSweepRequest>(request, { maxBytes: 128 * 1024 });
        json(response, 200, sweeps.start(body));
        return;
      }
      const match = /^\/v1\/work\/sweeps\/([^/]+?)(?:\/(approve|revision|evidence))?$/.exec(url.pathname);
      if (match) {
        const runId = decodeURIComponent(match[1]!);
        const action = match[2];
        if (method === "GET" && !action) {
          const detail = sweeps.detail(runId);
          if (!detail) {
            json(response, 404, { error: `No sweep run ${runId}.` });
            return;
          }
          json(response, 200, detail);
          return;
        }
        if (method === "POST" && action === "evidence") {
          const body = await readRequestBody<RecordBrokerSweepEvidenceRequest>(request, { maxBytes: 64 * 1024 });
          json(response, 200, { evidence: sweeps.recordEvidence(runId, body) });
          return;
        }
        if (method === "POST" && action === "approve") {
          const body = await readRequestBody<{
            pageKey: string;
            round: number;
            proofKind?: string;
            expectedProofSha256: string;
            decidedBy?: string;
            note?: string;
            directionSummary?: string;
            direction?: { ref: string; sha256: string; summary?: string; metadata?: Record<string, unknown> };
          }>(request, { maxBytes: 64 * 1024 });
          const result = sweeps.approve(runId, {
            ...body,
            decidedBy: body.decidedBy?.trim() || "operator",
          });
          json(response, result.status === "stale" ? 409 : 200, result);
          return;
        }
        if (method === "POST" && action === "revision") {
          const body = await readRequestBody<{
            pageKey: string;
            round: number;
            proofKind?: string;
            expectedProofSha256: string;
            decidedBy?: string;
            note: string;
          }>(request, { maxBytes: 64 * 1024 });
          const result = sweeps.requestRevision(runId, {
            ...body,
            decidedBy: body.decidedBy?.trim() || "operator",
          });
          json(response, result.status === "revision_requested" ? 200 : 409, result);
          return;
        }
      }
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (typeof status === "number" && status >= 400 && status < 600) {
        json(response, status, { error: error instanceof Error ? error.message : String(error) });
      } else {
        badRequest(response, error);
      }
      return;
    }
  }

  if (deps.workLifecycles && url.pathname.startsWith("/v1/work/")) {
    const work = deps.workLifecycles;
    try {
      if (method === "GET" && url.pathname === "/v1/work/lifecycles") {
        const workId = url.searchParams.get("workId")?.trim();
        json(response, 200, { lifecycles: work.lifecycles(), ...(workId ? { position: work.position(workId) } : {}) });
        return;
      }
      if (method === "POST" && url.pathname === "/v1/work/lifecycles") {
        json(response, 200, work.saveLifecycle(await readRequestBody<WorkLifecycle>(request, { maxBytes: 256 * 1024 })));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/work/board") {
        const closedSince = Number(url.searchParams.get("closedSince"));
        json(response, 200, work.board({
          lifecycleId: url.searchParams.get("lifecycleId") ?? undefined,
          closedSince: Number.isFinite(closedSince) && closedSince > 0 ? closedSince : undefined,
          limit: parseLimit(url),
        }));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/work/moves") {
        json(response, 200, { moves: work.moves({ workId: url.searchParams.get("workId") ?? undefined, limit: parseLimit(url) }) });
        return;
      }
      if (method === "POST" && url.pathname === "/v1/work/move") {
        const body = await readRequestBody<WorkMoveRequest>(request, { maxBytes: 64 * 1024 });
        const snapshot = currentAttributionSnapshot();
        const parent = brokerAttributionFromMetadata(snapshot.collaborationRecords?.[body.workId]?.metadata);
        const attribution = brokerAttributionFor({ claimedActorId: body.actorId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(snapshot), parent });
        json(response, 200, await work.move({ ...body, actorId: attribution.actorId, attribution }));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/work/review") {
        const body = await readRequestBody<WorkReviewRequest>(request, { maxBytes: 64 * 1024 });
        const snapshot = currentAttributionSnapshot();
        const parent = brokerAttributionFromMetadata(snapshot.collaborationRecords?.[body.workId]?.metadata);
        const attribution = brokerAttributionFor({ claimedActorId: body.actorId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(snapshot), parent });
        json(response, 200, await work.review({ ...body, actorId: attribution.actorId, attribution }));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/work/claim") {
        const body = await readRequestBody<WorkClaimRequest>(request, { maxBytes: 16 * 1024 });
        const attribution = brokerAttributionFor({ claimedActorId: body.actorId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
        json(response, 200, await work.claim({ ...body, actorId: attribution.actorId }));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/work/plan") {
        const body = await readRequestBody<WorkSwarmPlanRequest>(request, { maxBytes: 256 * 1024 });
        json(response, 200, await work.planSwarm({ ...body, actorId: attributedActorId(body.actorId) }));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/work/checkpoint") {
        const body = await readRequestBody<WorkTaskCheckpointRequest>(request, { maxBytes: 256 * 1024 });
        json(response, 200, await work.checkpoint({ ...body, actorId: attributedActorId(body.actorId) }));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/work/update") {
        const body = await readRequestBody<WorkUpdateRequest>(request, { maxBytes: 64 * 1024 });
        const snapshot = currentAttributionSnapshot();
        const parent = brokerAttributionFromMetadata(snapshot.collaborationRecords?.[body.workId]?.metadata);
        const attribution = brokerAttributionFor({ claimedActorId: body.actorId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(snapshot), parent });
        json(response, 200, await work.update({ ...body, actorId: attribution.actorId, attribution }, { requestReceipts }));
        return;
      }
    } catch (error) {
      if (error instanceof WorkClaimConflictError) json(response, error.status, error.conflict);
      else if (error instanceof WorkUpdateConflictError) json(response, error.status, error.conflict);
      else if (error instanceof WorkSwarmError) {
        json(response, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
      }
      else if (error instanceof WorkLifecycleError) json(response, error.status, { error: error.message });
      else if (error instanceof Error && error.message === "request id already assigned to different content") {
        json(response, 409, { error: error.message, code: "request_id_conflict" });
      }
      else badRequest(response, error);
      return;
    }
  }

  if (method === "GET" && url.pathname === "/v1/collaboration/records") {
    try {
      const cursor = parseCollaborationRecordCursorParams(url.searchParams);
      assertValidCollaborationRecordCursor(cursor);
      json(response, 200, await brokerService.readCollaborationRecords?.({
        conversationId: url.searchParams.get("conversationId") ?? undefined,
        includeThreads: url.searchParams.get("includeThreads") === "true",
        ...cursor,
        limit: parseLimit(url),
        kind: url.searchParams.get("kind") ?? undefined,
        state: url.searchParams.get("state") ?? undefined,
        ownerId: url.searchParams.get("ownerId") ?? undefined,
        nextMoveOwnerId: url.searchParams.get("nextMoveOwnerId") ?? undefined,
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  // Asks with no invocation (unknown, ambiguous or unavailable targets) exist only here.
  if (method === "GET" && url.pathname === "/v1/dispatches") {
    try {
      json(response, 200, { dispatches: journal.listScoutDispatches(parseScoutDispatchListParams(url.searchParams)) });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/collaboration/events") {
    try {
      json(response, 200, await brokerService.readCollaborationEvents?.({
        limit: parseLimit(url),
        recordId: url.searchParams.get("recordId") ?? undefined,
        ...parseCollaborationEventCursorParams(url.searchParams),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  // ── Scoped Eve roles & materialized views (local-only in v1) ──
  const isStrictLocalRoleRequest =
    request.transportContext?.transport !== "remote" &&
    !request.transportContext?.guest &&
    !request.transportContext?.peer &&
    !request.transportContext?.scoped &&
    !request.headers?.["x-openscout-forwarded-node-id"];

  if (method === "GET" && url.pathname === "/v1/scopes/match") {
    if (!isStrictLocalRoleRequest) {
      json(response, 403, { error: "forbidden" });
      return;
    }
    const result = await roleStageRoutes.matchScopeQuery(url);
    json(response, result.status, result.body);
    return;
  }

  const roleStageMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/stage$/)
    : null;
  if (roleStageMatch) {
    if (!isStrictLocalRoleRequest) {
      json(response, 403, { error: "forbidden" });
      return;
    }
    const slug = decodeURIComponent(roleStageMatch[1]!);
    const result = await roleStageRoutes.getRoleStage(slug, url);
    json(response, result.status, result.body);
    return;
  }

  const roleMaterializeMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/materialize$/)
    : null;
  if (roleMaterializeMatch) {
    if (!isStrictLocalRoleRequest || request.headers?.origin) {
      json(response, 403, { error: "forbidden" });
      return;
    }
    const slug = decodeURIComponent(roleMaterializeMatch[1]!);
    const body = await readRequestBody<{ force?: boolean; workspaceId?: string; viewerId?: string; cwd?: string }>(request).catch(() => ({}));
    const result = await roleStageRoutes.materializeRole(slug, body);
    json(response, result.status, result.body);
    return;
  }

  const roleSeenMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/seen$/)
    : null;
  if (roleSeenMatch) {
    if (!isStrictLocalRoleRequest || request.headers?.origin) {
      json(response, 403, { error: "forbidden" });
      return;
    }
    const slug = decodeURIComponent(roleSeenMatch[1]!);
    const body = await readRequestBody<{
      workspaceId?: string;
      viewerId?: string;
      generation?: number;
      seenItems?: Record<string, { kind: string; fingerprint: string }>;
    }>(request).catch(() => ({}));
    const result = await roleStageRoutes.markRoleSeen(slug, body);
    json(response, result.status, result.body);
    return;
  }

  if (method === "GET" && url.pathname === "/v1/roles/definitions") {
    if (!isStrictLocalRoleRequest) {
      json(response, 403, { error: "forbidden" });
      return;
    }
    const result = await roleStageRoutes.listRoleDefinitions(url);
    json(response, result.status, result.body);
    return;
  }

  const roleMemoryMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/memory$/)
    : null;
  if (roleMemoryMatch) {
    if (!isStrictLocalRoleRequest || request.headers?.origin) {
      json(response, 403, { error: "forbidden" });
      return;
    }
    const slug = decodeURIComponent(roleMemoryMatch[1]!);
    const body = await readRequestBody<{
      action?: "put" | "pin" | "unpin" | "supersede" | "forget";
      workspaceId?: string;
      id?: string;
      title?: string;
      body?: string;
      scope?: string;
      facets?: string[];
      tags?: string[];
      pinned?: boolean;
      trust?: "explicit" | "receipt" | "inferred";
    }>(request).catch(() => ({}));
    const result = await roleStageRoutes.mutateRoleMemory(slug, body);
    json(response, result.status, result.body);
    return;
  }

  const roleWakeMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/wake$/)
    : null;
  if (roleWakeMatch) {
    if (!isStrictLocalRoleRequest) {
      json(response, 403, { error: "forbidden" });
      return;
    }
    const slug = decodeURIComponent(roleWakeMatch[1]!);
    const result = await roleStageRoutes.wakeRole(slug, url);
    json(response, result.status, result.body);
    return;
  }

  const rolePublishMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/publish$/)
    : null;
  if (rolePublishMatch) {
    if (!isStrictLocalRoleRequest || request.headers?.origin) {
      json(response, 403, { error: "forbidden" });
      return;
    }
    const slug = decodeURIComponent(rolePublishMatch[1]!);
    const body = await readRequestBody<{
      workspaceId?: string;
      cwd?: string;
      payload?: Record<string, unknown>;
      workingState?: Record<string, unknown>;
      cluesForNextWake?: string[];
      citedRefs?: Array<{ kind: string; id: string; fingerprint: string }>;
      mode?: "agent" | "hybrid" | "script";
    }>(request).catch(() => ({}));
    const result = await roleStageRoutes.publishRole(slug, body);
    json(response, result.status, result.body);
    return;
  }

  // ── Assigned roles + mission log (broker-canonical writer) ──
  if (method === "GET" && url.pathname === "/v1/roles/catalog") {
    json(response, 200, brokerRolesCatalog());
    return;
  }

  if (method === "GET" && url.pathname === "/v1/roles/assignments") {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return;
      }
      json(response, 200, brokerListRoleAssignments(db, {
        agentId: url.searchParams.get("agentId") ?? undefined,
        missionId: url.searchParams.get("missionId") ?? undefined,
        roleId: url.searchParams.get("roleId") ?? undefined,
        activeOnly: url.searchParams.get("activeOnly") !== "0"
          && url.searchParams.get("activeOnly") !== "false",
        includeStanding: url.searchParams.get("includeStanding") !== "0",
        limit: parseLimit(url),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/roles/assignments") {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return;
      }
      const body = await readRequestBody<{
        roleId?: string;
        agentId?: string;
        scope?: { kind?: string; missionId?: string; projectRoot?: string };
        assignedById?: string;
        enforceSingleHolder?: boolean;
        enforceSingleOrchestrator?: boolean;
        metadata?: Record<string, unknown>;
      }>(request);
      if (!body.roleId?.trim() || !body.agentId?.trim()) {
        throw new Error("roleId and agentId are required");
      }
      const scope = parseRoleScope(body.scope ?? { kind: "agent" });
      json(response, 201, brokerAssignRole(db, {
        roleId: body.roleId.trim(),
        agentId: body.agentId.trim(),
        scope,
        assignedById: attributedActorId(body.assignedById),
        enforceSingleHolder: body.enforceSingleHolder,
        enforceSingleOrchestrator: body.enforceSingleOrchestrator,
        metadata: body.metadata,
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  const roleRevokeMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/assignments\/([^/]+)\/revoke$/)
    : null;
  if (roleRevokeMatch) {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return;
      }
      const assignmentId = decodeURIComponent(roleRevokeMatch[1] ?? "");
      const body = await readRequestBody<{ revokedById?: string }>(request).catch(() => ({} as { revokedById?: string }));
      json(response, 200, brokerRevokeRole(db, {
        assignmentId,
        revokedById: attributedActorId(body.revokedById),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/terminal-sessions") {
    if (terminalSessionRouteRefused(request)) {
      json(response, 403, { error: "local_only" });
      return;
    }
    try {
      const store = deps.terminalSessions?.() ?? null;
      if (!store) {
        json(response, 503, { error: "terminal_sessions_unavailable", detail: "control-plane store not open" });
        return;
      }
      const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
      const harness = url.searchParams.get("harness")?.trim();
      const sourceSessionId = url.searchParams.get("sourceSessionId")?.trim();
      const backend = url.searchParams.get("backend")?.trim();
      const sessions = store.listTerminalSessions({
        ...(harness ? { harness } : {}),
        ...(sourceSessionId ? { sourceSessionId } : {}),
        ...(backend ? { backend } : {}),
        limit: Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 500) : 100,
      });
      json(response, 200, { ok: true, count: sessions.length, sessions });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/terminal-sessions/intake") {
    if (terminalSessionRouteRefused(request)) {
      json(response, 403, { error: "local_only" });
      return;
    }
    try {
      const store = deps.terminalSessions?.() ?? null;
      if (!store) {
        json(response, 503, { error: "terminal_sessions_unavailable", detail: "control-plane store not open" });
        return;
      }
      const body = await readRequestBody<Record<string, unknown>>(request, { maxBytes: 64 * 1024 });
      const input = parseTerminalSessionIntakeInput(body);
      const source = typeof body.source === "string" && body.source.trim() ? body.source.trim() : "scout-runtime";
      const record = intakeTerminalSession(store, input, { source });
      // The runtime wrote the row, so the change is the node's. Session hooks
      // call this unsigned; the event names a row, not a speaker.
      deps.publishEphemeralEvent?.(terminalSessionUpsertedEvent(record, deps.nodeId));
      json(response, 200, { ok: true, session: record });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/roles/slots") {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return;
      }
      const roleId = url.searchParams.get("roleId")?.trim();
      if (!roleId) throw new Error("roleId is required");
      json(response, 200, brokerReadRoleSlots(db, roleId, roleSlotBoardCards(deps.workLifecycles), deps.runningRolePass));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  const rolePassMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/slots\/([^/]+)\/pass$/)
    : null;
  if (rolePassMatch) {
    try {
      if (!deps.ensureRolePass) {
        json(response, 503, { error: "role_pass_unavailable", detail: "role passes are not running" });
        return;
      }
      const result = await deps.ensureRolePass(decodeURIComponent(rolePassMatch[1] ?? ""));
      json(response, 200, result);
    } catch (error) {
      if (error instanceof RolePassError) json(response, error.status, { error: error.message });
      else badRequest(response, error);
    }
    return;
  }

  const roleSlotWriteMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/slots\/([^/]+)$/)
    : null;
  if (roleSlotWriteMatch) {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return;
      }
      const assignmentId = decodeURIComponent(roleSlotWriteMatch[1] ?? "");
      const body = await readRequestBody<{
        actorId?: string;
        expectedVersion?: number;
        stamp?: Record<string, number>;
        sentences?: Array<{ text: string; cites: string[] }>;
      }>(request, { maxBytes: 256 * 1024 });
      if (!body.actorId?.trim()) throw new Error("actorId is required");
      const { slot } = brokerWriteRoleSlot(db, {
        assignmentId,
        actorId: attributedActorId(body.actorId),
        expectedVersion: body.expectedVersion ?? -1,
        stamp: body.stamp ?? {},
        sentences: body.sentences ?? [],
      });
      deps.publishEphemeralEvent?.({
        id: `role-slot-${slot.assignmentId}-${slot.version}`,
        kind: "role.slot.written",
        ts: slot.writtenAt,
        actorId: slot.writtenById,
        payload: { assignmentId: slot.assignmentId, roleId: slot.roleId, version: slot.version },
      });
      json(response, 200, { slot });
    } catch (error) {
      if (error instanceof RoleSlotError) {
        json(response, error.status, { error: error.message, ...(error.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}) });
      } else {
        badRequest(response, error);
      }
    }
    return;
  }

  const missionLogGetMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/missions\/([^/]+)\/log$/)
    : null;
  if (missionLogGetMatch) {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return;
      }
      const missionId = decodeURIComponent(missionLogGetMatch[1] ?? "");
      const afterSeqRaw = url.searchParams.get("afterSeq");
      const afterSeq = afterSeqRaw ? Number.parseInt(afterSeqRaw, 10) : undefined;
      json(response, 200, brokerListMissionLog(db, {
        missionId,
        limit: parseLimit(url),
        afterSeq: Number.isFinite(afterSeq) ? afterSeq : undefined,
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  const missionLogPostMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/missions\/([^/]+)\/log$/)
    : null;
  if (missionLogPostMatch) {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return;
      }
      const missionId = decodeURIComponent(missionLogPostMatch[1] ?? "");
      const body = await readRequestBody<{
        actorId?: string;
        kind?: string;
        intent?: string;
        status?: string;
        checkpoint?: string;
        nodeId?: string;
        note?: string;
        blockers?: Array<{ label: string; ownerId?: string }>;
        refs?: Record<string, string>;
        projectRoot?: string;
      }>(request);
      // Intentionally ignore any client bypassPermission field.
      if (!body.actorId?.trim() || !body.kind || !body.intent?.trim() || !body.status?.trim()) {
        throw new Error("actorId, kind, intent, and status are required");
      }
      json(response, 201, brokerAppendMissionLog(db, {
        missionId,
        actorId: attributedActorId(body.actorId),
        kind: body.kind as import("@openscout/protocol").ScoutMissionLogKind,
        intent: body.intent,
        status: body.status,
        checkpoint: body.checkpoint,
        nodeId: body.nodeId,
        note: body.note,
        blockers: body.blockers,
        refs: body.refs,
      }, { projectRoot: body.projectRoot }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/inbox") {
    try {
      json(response, 200, await deliveryHttpService.readInboxItems({
        targetId: url.searchParams.get("targetId"),
        statuses: parseInboxStatuses(url),
        reasons: parseInboxReasons(url),
        limit: parseLimit(url),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/inbox/stream") {
    try {
      const snapshot = await deliveryHttpService.readInboxSnapshot({
        targetId: url.searchParams.get("targetId"),
        statuses: parseInboxStatuses(url),
        reasons: parseInboxReasons(url),
        limit: parseLimit(url),
      });
      controlStreams.addInboxStream({
        request,
        response,
        targetId: snapshot.targetId,
        snapshot,
      });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/inbox/claim") {
    try {
      const body = await readRequestBody<InboxClaimRequest>(request);
      json(response, 200, await deliveryHttpService.claimInboxItem(body));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/inbox/ack") {
    try {
      const body = await readRequestBody<InboxAckRequest>(request);
      const result = await deliveryHttpService.acknowledgeInboxItem(body);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/inbox/nack") {
    try {
      const body = await readRequestBody<InboxNackRequest>(request);
      const result = await deliveryHttpService.nackInboxItem(body);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/deliveries") {
    json(response, 200, deliveryHttpService.listDeliveries({
      limit: parseLimit(url),
      transport: (url.searchParams.get("transport") as DeliveryIntent["transport"] | null) ?? undefined,
      status: (url.searchParams.get("status") as DeliveryIntent["status"] | null) ?? undefined,
      targetId: url.searchParams.get("targetId"),
      messageId: url.searchParams.get("messageId"),
      reason: url.searchParams.get("reason"),
    }));
    return;
  }

  if (method === "POST" && url.pathname === "/v1/deliveries/claim") {
    try {
      const body = await readRequestBody<DeliveryClaimBody>(request);
      json(response, 200, await deliveryHttpService.claimDelivery(body));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/delivery-attempts") {
    try {
      json(response, 200, deliveryHttpService.listDeliveryAttempts(url.searchParams.get("deliveryId")));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  const invocationLifecycleMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/invocations\/([^/]+)\/lifecycle$/)
    : null;
  if (invocationLifecycleMatch) {
    const invocationId = decodeURIComponent(invocationLifecycleMatch[1] ?? "");
    const lifecycle = await brokerService.readInvocationLifecycle?.({ invocationId });
    if (!lifecycle) {
      notFound(response);
      return;
    }
    json(response, 200, lifecycle);
    return;
  }

  // ── Machines (docs/eng/sco-104-machines.md) ────────────────────────────
  // The roster is durable, so every route here needs the store; without it the
  // honest answer is 503, not an empty list that reads like "no machines".
  if (url.pathname === "/v1/machines" || url.pathname.startsWith("/v1/machines/")) {
    if (!machines?.available) {
      json(response, 503, {
        error: "machines_unavailable",
        detail: "machine inventory requires broker SQLite persistence",
      });
      return;
    }

    try {
      if (method === "GET" && url.pathname === "/v1/machines") {
        // `?refresh=1` is the scan; the bare GET serves the cached roster so a
        // polling page never drives the probes.
        const refresh = parseBooleanQueryParam(url.searchParams.get("refresh")) === true;
        json(response, 200, await machines.list({ refresh }));
        return;
      }

      if (method === "POST" && url.pathname === "/v1/machines/scan") {
        json(response, 200, await machines.scan({ refresh: true }));
        return;
      }

      const machineMatch = method === "GET" || method === "PATCH" || method === "DELETE"
        ? url.pathname.match(/^\/v1\/machines\/([^/]+)$/)
        : null;
      if (machineMatch) {
        const reference = decodeURIComponent(machineMatch[1] ?? "");
        const resolved = machines.resolve(reference);
        if (!resolved) {
          notFound(response);
          return;
        }
        if ("ambiguous" in resolved) {
          json(response, 400, {
            error: "ambiguous_machine",
            detail: `"${reference}" matches ${resolved.ambiguous.length} machines; use an exact id`,
            candidates: resolved.ambiguous,
          });
          return;
        }

        if (method === "GET") {
          json(response, 200, resolved.machine);
          return;
        }

        if (method === "PATCH") {
          const body = await readRequestBody<{
            displayName?: string | null;
            notes?: string | null;
            pinned?: boolean;
          }>(request);
          const updated = machines.annotate(resolved.machine.id, {
            ...(body?.displayName !== undefined ? { displayName: body.displayName } : {}),
            ...(body?.notes !== undefined ? { notes: body.notes } : {}),
            ...(typeof body?.pinned === "boolean" ? { pinned: body.pinned } : {}),
          });
          if (!updated) {
            notFound(response);
            return;
          }
          json(response, 200, updated);
          return;
        }

        if (method === "DELETE") {
          json(response, 200, { forgotten: machines.forget(resolved.machine.id) });
          return;
        }
      }
    } catch (error) {
      if (error instanceof MachineInventoryUnavailableError) {
        json(response, 503, { error: "machines_unavailable", detail: error.message });
        return;
      }
      badRequest(response, error);
      return;
    }
  }

  if (method === "GET" && url.pathname === "/v1/mesh/nodes") {
    json(response, 200, currentNodes());
    return;
  }

  // Observe-tier compact node state (mesh trust cone §4). The remote-tier twin
  // of the local-only home feed: identity plus bounded workload state for the
  // agents homed HERE, so a peer's Network view can distinguish "broker
  // answered" from "workload unknown" without any local route being widened.
  if (method === "GET" && url.pathname === "/v1/mesh/node-state") {
    if (!brokerService.readMeshNodeState) {
      notFound(response);
      return;
    }
    const report = await brokerService.readMeshNodeState({
      ...(url.searchParams.get("projectRoot") ? { projectRoot: url.searchParams.get("projectRoot")! } : {}),
      ...(url.searchParams.get("agentId") ? { agentId: url.searchParams.get("agentId")! } : {}),
    });
    const callerTier = request.transportContext?.peer?.tier;
    json(response, 200, callerTier ? { ...report as MeshNodeStateReport, callerTier } : report);
    return;
  }

  // Cross-host session search (control tier): a peer in this operator's mesh
  // asks this host to run one query over its own index. Only bounded hits
  // leave the host, never a transcript. Same trust as starting a session
  // here, which could read the transcripts directly; guests never reach it.
  if (method === "GET" && url.pathname === "/v1/mesh/knowledge/search") {
    if (request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return; }
    if (!deps.searchSessionKnowledge) { notFound(response); return; }
    let input: SessionKnowledgeSearchInput;
    try { input = parseSessionKnowledgeSearchParams(url.searchParams); }
    catch (error) { json(response, 400, { error: "invalid_search_query", detail: error instanceof Error ? error.message : String(error) }); return; }
    try { json(response, 200, { nodeId, ...deps.searchSessionKnowledge(input) }); }
    catch (error) { json(response, 503, { error: "session_search_unavailable", detail: error instanceof Error ? error.message : String(error) }); }
    return;
  }

  // Same local tier as repo-watch/tail reads; never starts the private web app.
  if (method === "GET" && url.pathname === "/v1/repo-diff/worktree") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden" }); return;
    }
    const result = await readRepoDiff(
      url,
      repo => access.permits({ action: "read", host: nodeId, repo, resourceId: repo }),
      { restricted: access.restricted() },
    );
    json(response, result.status, result.body); return;
  }

  const mayUseControlRoute = (peer: boolean) => {
    const ctx = request.transportContext;
    if (!ctx || ctx.guest || ctx.scoped || request.headers.origin !== undefined) return false;
    return peer ? ctx.peer?.tier === "control"
      : ["unix-socket", "loopback"].includes(ctx.transport) && !ctx.peer && !forwardedNodeId;
  };
  if (method === "GET" && url.pathname === "/v1/mesh/peer-read") {
    if (!mayUseControlRoute(false) || access.restricted()) { json(response, 403, { error: "local_only" }); return; }
    if (!deps.meshPeerRead) { notFound(response); return; }
    try {
      json(response, 200, await deps.meshPeerRead({ url: url.searchParams.get("url"), path: url.searchParams.get("path") }));
    } catch (error) {
      if (!(error instanceof MeshPeerReadError)) throw error;
      json(response, error.status, { error: error.code });
    }
    return;
  }
  async function handleLogin(action: "start" | "status" | "callback" | "cancel", id = "") {
    const mesh = url.pathname.startsWith("/v1/mesh/");
    if (!mayUseControlRoute(mesh) || access.restricted()) {
      json(response, 403, { error: "forbidden" }); return;
    }
    response.setHeader?.("Cache-Control", "no-store");
    try {
      if (action !== "start" && !/^[a-f0-9-]{36}$/.test(id)) throw new TypeError();
      const body = method === "POST" ? await readRequestBody<Record<string, unknown>>(request, { maxBytes: 8192 }) : {};
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new TypeError();
      // Do not proxy arbitrary fields or credential payloads across the mesh.
      const allowed = action === "start" ? ["host", "harness", "console", "claudeai", "sso", "email", "force"]
        : action === "callback" ? ["host", "code", "state"] : ["host"];
      if (Object.keys(body).some(key => !allowed.includes(key))) throw new TypeError();
      if (body.force !== undefined && typeof body.force !== "boolean") throw new TypeError();
      if (action === "start" && body.harness !== "claude" && body.harness !== "codex") throw new TypeError();
      if (action === "callback" && (typeof body.code !== "string" || typeof body.state !== "string")) throw new TypeError();
      const host = method === "GET" ? url.searchParams.get("host") ?? undefined : body.host;
      if (host !== undefined) {
        if (mesh || typeof host !== "string" || !host.trim()) throw new TypeError();
        const target = deps.hostComputerProxy?.resolveHost?.(host);
        if (target?.kind !== "local") {
          if (target?.kind !== "peer" || !deps.proxyHarnessLogin) {
            json(response, 403, { error: target?.kind ?? "unknown_host" }); return;
          }
          delete body.host;
          const result = await deps.proxyHarnessLogin(target.node.id, "/v1/mesh" + url.pathname.slice(3), method === "POST" ? body : undefined);
          json(response, result.status, result.body); return;
        }
      }
      const login = deps.harnessLogin;
      if (!login) { json(response, 503, { error: "login_unavailable" }); return; }
      const result = action === "start" ? await login.start(body)
        : action === "status" ? login.status(id)
        : action === "cancel" ? login.cancel(id) : await login.deliverCallback(id, body);
      json(response, 200, result);
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError) json(response, 400, { error: "invalid_login_request" });
      else if (error instanceof Error && "code" in error && error.code === "already_signed_in") json(response, 409, { error: "already_signed_in" });
      else json(response, 409, { error: "login_conflict" });
    }
  }
  if (method === "POST" && url.pathname === "/v1/harnesses/login/start") return handleLogin("start");
  const localStatusLogin = method === "GET" ? url.pathname.match(/^\/v1\/harnesses\/login\/([^/]+)$/) : null;
  if (localStatusLogin) return handleLogin("status", localStatusLogin[1]);
  const localCallbackLogin = method === "POST" ? url.pathname.match(/^\/v1\/harnesses\/login\/([^/]+)\/callback$/) : null;
  if (localCallbackLogin) return handleLogin("callback", localCallbackLogin[1]);
  const localCancelLogin = method === "POST" ? url.pathname.match(/^\/v1\/harnesses\/login\/([^/]+)\/cancel$/) : null;
  if (localCancelLogin) return handleLogin("cancel", localCancelLogin[1]);
  if (method === "POST" && url.pathname === "/v1/mesh/harnesses/login/start") return handleLogin("start");
  const controlStatusLogin = method === "GET" ? url.pathname.match(/^\/v1\/mesh\/harnesses\/login\/([^/]+)$/) : null;
  if (controlStatusLogin) return handleLogin("status", controlStatusLogin[1]);
  const controlCallbackLogin = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/harnesses\/login\/([^/]+)\/callback$/) : null;
  if (controlCallbackLogin) return handleLogin("callback", controlCallbackLogin[1]);
  const controlCancelLogin = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/harnesses\/login\/([^/]+)\/cancel$/) : null;
  if (controlCancelLogin) return handleLogin("cancel", controlCancelLogin[1]);

  // Pure public adapter observation; never refreshes private provider dashboards.
  if (method === "GET" && url.pathname === "/v1/provider-quotas") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden" }); return;
    }
    if (!runtime.peek) { json(response, 503, { error: "provider_quotas_unavailable" }); return; }
    try { json(response, 200, readProviderQuotas(runtime.peek!().endpoints, nodeId, url)); }
    catch (error) { json(response, error instanceof TypeError ? 400 : 503, { error: error instanceof TypeError ? "invalid_quota_query" : "provider_quotas_unavailable" }); }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/mesh/provider-quotas") {
    if (!runtime.peek) { json(response, 503, { error: "provider_quotas_unavailable" }); return; }
    try {
      const endpoints = runtime.peek().endpoints;
      const quotas = readProviderQuotas(endpoints, nodeId, url);
      json(response, 200, {
        ...quotas,
        nodeId,
        harnesses: summarizeLocalHarnessReadiness(endpoints, nodeId),
      });
    } catch (error) {
      json(response, error instanceof TypeError ? 400 : 503, { error: error instanceof TypeError ? "invalid_quota_query" : "provider_quotas_unavailable" });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/observed-sessions/materials") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return; }
    const result = await readSessionMaterials(url); json(response, result.status, result.body); return;
  }

  if (method === "GET" && url.pathname === "/v1/observed-sessions/brief") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return; }
    const result = await readSessionBrief(url); json(response, result.status, result.body); return;
  }

  const localCallerRefused = (): boolean => {
    const tc = request.transportContext;
    return !tc
      || tc.transport === "remote"
      || Boolean(tc.guest)
      || Boolean(tc.scoped)
      || Boolean(tc.peer)
      || request.headers["x-openscout-forwarded-node-id"] !== undefined
      || request.headers["forwarded"] !== undefined
      || request.headers["x-forwarded-for"] !== undefined
      || request.headers["origin"] !== undefined;
  };
  // Normalized sessions and their raw slices stay on this machine: no mesh variant.
  if (method === "GET" && url.pathname === "/v1/observed-sessions/normalized") {
    if (localCallerRefused()) { json(response, 403, { error: "forbidden" }); return; }
    const result = await readNormalizedSession(url); json(response, result.status, result.body); return;
  }

  if (method === "GET" && url.pathname === "/v1/observed-sessions/raw") {
    if (localCallerRefused()) { json(response, 403, { error: "forbidden" }); return; }
    const result = await readSessionRawSlice(url); json(response, result.status, result.body); return;
  }

  // `execute`: Scout's one generic action verb. `GET` lists the operations;
  // `POST { op, args?, dryRun?, requestId?, requesterId? }` runs one. Local
  // callers only, like the brief: no remote, guest, scoped, peer or browser.
  if (method === "GET" && url.pathname === "/v1/execute") {
    if (localCallerRefused()) { json(response, 403, { error: "forbidden" }); return; }
    json(response, 200, executeRegistry.catalog());
    return;
  }
  if (method === "POST" && url.pathname === "/v1/execute") {
    if (localCallerRefused()) { json(response, 403, { error: "forbidden" }); return; }
    try {
      const body = await readRequestBody<Record<string, unknown>>(request, { maxBytes: 64 * 1024 });
      const { requesterId, ...rest } = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
      if (requesterId !== undefined && typeof requesterId !== "string") {
        throw new ExecuteOperationError("invalid_request", "requesterId must be a string", { field: "requesterId" });
      }
      const executeRequest = parseExecuteRequest(rest);
      const actorId = attributedActorId(requesterId as string | undefined);
      const context = { actorId, operator: brokerAttributionRequiresOperator(request.transportContext) };
      const run = () => executeRegistry.run(executeRequest, context);
      // A requestId makes a write safe to retry: the same key and content return
      // the first outcome instead of running again. Dry runs never reserve a key.
      const result = executeRequest.requestId && !executeRequest.dryRun
        ? await requestReceipts.run(actorId, executeRequest.requestId, `execute:${executeRequest.op.trim()}`, { op: executeRequest.op.trim(), args: executeRequest.args ?? {} }, run)
        : await run();
      json(response, 200, result);
    } catch (error) {
      if (error instanceof ExecuteOperationError) { json(response, error.status, error.toJSON()); return; }
      if (error instanceof SenderUnverifiedError) { json(response, 403, { ok: false, error: "sender_unverified", message: error.message }); return; }
      badRequest(response, error);
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/agents/search") {
    const tc = request.transportContext;
    if (
      !tc
      || tc.transport === "remote"
      || tc.guest
      || tc.scoped
      || tc.peer
      || request.headers["x-openscout-forwarded-node-id"] !== undefined
      || request.headers["forwarded"] !== undefined
      || request.headers["x-forwarded-for"] !== undefined
      || request.headers["origin"] !== undefined
    ) {
      json(response, 403, { error: "forbidden" });
      return;
    }
    const rawLimit = url.searchParams.get("limit");
    const parsedLimit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : undefined;
    const peek = runtime.peek?.();
    const agents = peek?.agents ?? (await brokerService.readSnapshot({ scope: "agents" })).agents;
    const endpoints = peek?.endpoints ?? (await brokerService.readSnapshot({ scope: "agents" })).endpoints;
    const result = searchBrokerAgents({
      agents,
      endpoints,
      rosterTags: agentRosterService?.tags(),
      query: url.searchParams.get("q") ?? undefined,
      currentDirectory: url.searchParams.get("currentDirectory") ?? undefined,
      limit: parsedLimit,
    });
    json(response, 200, result);
    return;
  }

  if (method === "GET" && url.pathname === "/v1/brief") {
    const tc = request.transportContext;
    if (
      !tc
      || tc.transport === "remote"
      || tc.guest
      || tc.scoped
      || tc.peer
      || request.headers["x-openscout-forwarded-node-id"] !== undefined
      || request.headers["forwarded"] !== undefined
      || request.headers["x-forwarded-for"] !== undefined
      || request.headers["origin"] !== undefined
    ) {
      json(response, 403, { error: "forbidden" });
      return;
    }
    const result = await readBrokerBrief(url);
    json(response, result.status, result.body);
    return;
  }

  if (method === "GET" && url.pathname === "/v1/observed-sessions/radar") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return; }
    const result = await readSessionRadar(url); json(response, result.status, result.body); return;
  }

  // Cross-host live session radar and brief (control tier): bounded, redacted
  // summaries over this host's observed sessions. Guests never reach them.
  if (method === "GET" && url.pathname === "/v1/mesh/observed-sessions/brief") {
    if (request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return; }
    const result = await readSessionBrief(url); json(response, result.status, result.body); return;
  }

  if (method === "GET" && url.pathname === "/v1/mesh/observed-sessions/radar") {
    if (request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return; }
    const result = await readSessionRadar(url); json(response, result.status, result.body); return;
  }

  if (method === "GET" && (url.pathname === "/v1/observed-sessions" || url.pathname === "/v1/observed-sessions/resolve")) {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return; }
    const result = readObservedSessions({ nodeId, readCache: deps.readObservedSessionCache,
      readEndpoints: runtime.peek ? () => runtime.peek!().endpoints : undefined,
      nameSessions: sessionNameService ? (inventory) => sessionNameService.applyToObservedInventory(inventory) : undefined },
      url, url.pathname.endsWith("/resolve"));
    json(response, result.status, result.body); return;
  }

  if (method === "GET" && url.pathname === "/v1/pairing/sessions") {
    try {
      json(response, 200, await managedSessionHttpService.listPairingSessionCandidates());
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  async function readInvocationSnapshot(invocationId: string) {
    const invocation = knownInvocations.get(invocationId);
    const flight = runtime.flightForInvocation(invocationId);
    const deliveries = journal.listDeliveries({ invocationId, limit: 500 });
    const dispatches = journal.listScoutDispatches({ invocationId, limit: 50 });
    if ((invocation && flight) || !deps.readHistoricalInvocationSnapshot) {
      return { invocationId, invocation: invocation ?? null, flight: flight ?? null, deliveries, dispatches };
    }
    const stored = await deps.readHistoricalInvocationSnapshot(invocationId);
    // A live transition may occur during the worker read. Refresh synchronously
    // before seeding SSE so its terminal state cannot fall into the read/subscribe gap.
    const currentInvocation = knownInvocations.get(invocationId) ?? invocation;
    const currentFlight = runtime.flightForInvocation(invocationId) ?? flight;
    const currentDeliveries = journal.listDeliveries({ invocationId, limit: 500 });
    const mergedDeliveries = new Map(stored.deliveries.map(delivery => [delivery.id, delivery]));
    for (const delivery of currentDeliveries) mergedDeliveries.set(delivery.id, delivery);
    return { invocationId, invocation: currentInvocation ?? stored.invocation, flight: currentFlight ?? stored.flight,
      deliveries: [...mergedDeliveries.values()], dispatches };
  }

  const flightReadMatch = method === "GET" ? url.pathname.match(/^\/v1\/flights\/([^/]+)$/) : null;
  if (flightReadMatch) {
    try {
      const id = decodeURIComponent(flightReadMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid flight id");
      if (!deps.readFlight) throw new Error("Flight storage is unavailable.");
      const flight = await deps.readFlight(id);
      json(response, flight ? 200 : 404, flight ? { flight } : { error: "flight_not_found" });
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 503,
        { error: "flight_read_unavailable", detail: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  const steerAttribution = (mesh: boolean): SteerOptions["attribution"] | undefined => {
    if (!mayUseControlRoute(mesh) || access.restricted()) return;
    const context = request.transportContext;
    if (mesh) {
      if (!context?.peer?.keyId) return;
      return brokerAttributionFor({ context, unverifiedPeer: true });
    }
    if (!brokerAttributionRequiresOperator(context)) return;
    return { actorId: operatorActorId, rootActorId: operatorActorId, source: "local-admin" };
  };

  const flightCancelMatch = method === "POST" ? url.pathname.match(/^\/v1\/flights\/([^/]+)\/cancel$/) : null;
  const meshFlightCancelMatch = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/flights\/([^/]+)\/cancel$/) : null;
  const activeFlightCancelMatch = flightCancelMatch ?? meshFlightCancelMatch;
  if (activeFlightCancelMatch) {
    try {
      const attribution = steerAttribution(Boolean(meshFlightCancelMatch));
      if (!attribution) {
        json(response, 403, { ok: false, flightId: activeFlightCancelMatch[1] ?? "", code: "forbidden" });
        return;
      }
      const id = decodeURIComponent(activeFlightCancelMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid flight id");
      if (!deps.cancelFlight) {
        json(response, 503, { ok: false, flightId: id, code: "unconfirmed", detail: "Flight cancellation is unavailable on this runtime." });
        return;
      }
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 16 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const reason = typeof body.reason === "string" && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
      const force = body.force === true ? true : undefined;
      const invocationId = typeof body.invocationId === "string" && body.invocationId.trim().length > 0
        ? body.invocationId.trim()
        : undefined;
      const result = await deps.cancelFlight(id, {
        ...(reason ? { reason } : {}),
        ...(force ? { force } : {}),
        ...(invocationId ? { invocationId } : {}),
        attribution,
        allowRemoteForward: Boolean(flightCancelMatch),
      });
      const status = result.ok ? 200 : result.code === "not_found" ? 404 : result.code === "remote_unreachable" ? 502 : 409;
      json(response, status, result);
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 500, {
        ok: false,
        flightId: activeFlightCancelMatch[1] ?? "",
        code: "unconfirmed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  const flightSteerMatch = method === "POST" ? url.pathname.match(/^\/v1\/flights\/([^/]+)\/steer$/) : null;
  const meshFlightSteerMatch = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/flights\/([^/]+)\/steer$/) : null;
  const activeFlightSteerMatch = flightSteerMatch ?? meshFlightSteerMatch;
  if (activeFlightSteerMatch) {
    try {
      const attribution = steerAttribution(Boolean(meshFlightSteerMatch));
      if (!attribution) {
        json(response, 403, { ok: false, steered: false, code: "forbidden" });
        return;
      }
      const id = decodeURIComponent(activeFlightSteerMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid flight id");
      if (!deps.steerFlight) {
        json(response, 503, {
          ok: false,
          steered: false,
          flightId: id,
          code: "steer_unsupported",
          method: null,
          transport: null,
          detail: "Flight steering is unavailable on this runtime.",
        });
        return;
      }
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 64 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt) {
        json(response, 400, {
          ok: false,
          steered: false,
          flightId: id,
          code: "invalid_prompt",
          method: null,
          transport: null,
          reason: "invalid_prompt",
          detail: "A non-empty prompt is required to steer a flight.",
        });
        return;
      }
      const result = await deps.steerFlight(id, {
        prompt, attribution,
        ...(typeof body.requestId === "string" && body.requestId.trim() ? { requestId: body.requestId.trim() } : {}),
        allowRemoteForward: Boolean(flightSteerMatch),
      });
      const status = result.ok
        ? 200
        : result.code === "not_found"
          ? 404
          : result.code === "remote_unreachable"
            ? 502
            : result.code === "invalid_prompt"
              ? 400
              : result.code === "ui_policy_denied"
                ? 403
                : 409;
      json(response, status, result);
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 500, {
        ok: false,
        steered: false,
        flightId: activeFlightSteerMatch[1] ?? "",
        code: "steer_failed",
        method: null,
        transport: null,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  const sessionInterruptMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/interrupt$/) : null;
  const meshSessionInterruptMatch = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/sessions\/([^/]+)\/interrupt$/) : null;
  const activeSessionInterruptMatch = sessionInterruptMatch ?? meshSessionInterruptMatch;
  if (activeSessionInterruptMatch) {
    try {
      const attribution = steerAttribution(Boolean(meshSessionInterruptMatch));
      if (!attribution) {
        json(response, 403, { ok: false, interrupted: false, sessionId: activeSessionInterruptMatch[1] ?? "", code: "forbidden" });
        return;
      }
      const id = decodeURIComponent(activeSessionInterruptMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid session id");
      if (!deps.interruptSession) {
        json(response, 503, {
          ok: false,
          interrupted: false,
          sessionId: id,
          code: "unconfirmed",
          method: null,
          transport: null,
          detail: "Session interruption is unavailable on this runtime.",
        });
        return;
      }
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 16 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const reason = typeof body.reason === "string" && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
      const force = body.force === true ? true : undefined;
      const host = typeof body.host === "string" && body.host.trim().length > 0 ? body.host.trim() : undefined;
      const result = await deps.interruptSession(id, {
        ...(force ? { force } : {}),
        ...(reason ? { reason } : {}),
        ...(host ? { host } : {}),
        attribution,
        allowRemoteForward: Boolean(sessionInterruptMatch),
      });
      const status = result.ok
        ? 200
        : result.code === "not_found"
          ? 404
          : result.code === "remote_unreachable"
            ? 502
            : result.code === "ui_policy_denied"
              ? 403
              : 409;
      json(response, status, result);
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 500, {
        ok: false,
        interrupted: false,
        sessionId: activeSessionInterruptMatch[1] ?? "",
        code: "unconfirmed",
        method: null,
        transport: null,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  const sessionSteerMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/steer$/) : null;
  const meshSessionSteerMatch = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/sessions\/([^/]+)\/steer$/) : null;
  const activeSessionSteerMatch = sessionSteerMatch ?? meshSessionSteerMatch;
  if (activeSessionSteerMatch) {
    try {
      const attribution = steerAttribution(Boolean(meshSessionSteerMatch));
      if (!attribution) {
        json(response, 403, { ok: false, steered: false, code: "forbidden" });
        return;
      }
      const id = decodeURIComponent(activeSessionSteerMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid session id");
      if (!deps.steerSession) {
        json(response, 503, {
          ok: false,
          steered: false,
          sessionId: id,
          code: "steer_unsupported",
          method: null,
          transport: null,
          detail: "Session steering is unavailable on this runtime.",
        });
        return;
      }
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 64 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt) {
        json(response, 400, {
          ok: false,
          steered: false,
          sessionId: id,
          code: "invalid_prompt",
          method: null,
          transport: null,
          reason: "invalid_prompt",
          detail: "A non-empty prompt is required to steer a session.",
        });
        return;
      }
      const host = typeof body.host === "string" && body.host.trim().length > 0 ? body.host.trim() : undefined;
      const result = await deps.steerSession(id, {
        prompt, attribution,
        ...(typeof body.requestId === "string" && body.requestId.trim() ? { requestId: body.requestId.trim() } : {}),
        ...(host ? { host } : {}),
        allowRemoteForward: Boolean(sessionSteerMatch),
      });
      const status = result.ok
        ? 200
        : result.code === "not_found"
          ? 404
          : result.code === "remote_unreachable"
            ? 502
            : result.code === "invalid_prompt"
              ? 400
              : result.code === "ui_policy_denied"
                ? 403
                : 409;
      json(response, status, result);
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 500, {
        ok: false,
        steered: false,
        sessionId: activeSessionSteerMatch[1] ?? "",
        code: "steer_failed",
        method: null,
        transport: null,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  const sessionControlGetMatch = method === "GET" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/control$/) : null;
  if (sessionControlGetMatch) {
    if (!mayUseControlRoute(false) || access.restricted()) {
      json(response, 403, { ok: false, code: "forbidden" });
      return;
    }
    const id = decodeURIComponent(sessionControlGetMatch[1]!);
    if (!deps.listSessionControl) {
      json(response, 503, { ok: false, code: "session_control_unavailable" });
      return;
    }
    const includeSettled = url.searchParams.get("includeSettled") === "1";
    const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
    const items = deps.listSessionControl(id, {
      includeSettled,
      ...(Number.isFinite(rawLimit) && rawLimit > 0 ? { limit: rawLimit } : {}),
    });
    json(response, 200, { ok: true, sessionId: id, items });
    return;
  }

  const sessionHookClaimMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/control\/hook-claim$/) : null;
  if (sessionHookClaimMatch) {
    if (!mayUseControlRoute(false) || access.restricted()) {
      json(response, 403, { action: "none", code: "forbidden" });
      return;
    }
    const id = decodeURIComponent(sessionHookClaimMatch[1]!);
    if (!deps.claimSessionHookControl) {
      json(response, 200, { action: "none" });
      return;
    }
    try {
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 16 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const rawEvent = body.event;
      const event = rawEvent === "post_tool_use" || rawEvent === "stop" || rawEvent === "interrupt"
        ? rawEvent
        : "post_tool_use";
      const isSubagent = body.isSubagent === true || isSubagentHookPayload(body);
      const result = await deps.claimSessionHookControl(id, {
        event,
        ...(typeof body.harness === "string" ? { harness: body.harness } : {}),
        ...(typeof body.toolName === "string" ? { toolName: body.toolName } : {}),
        isSubagent,
      });
      if (url.searchParams.get("format") === "hook") {
        const formatted = formatHookControlResponse(result);
        if (!formatted) {
          response.writeHead(204);
          response.end();
        } else {
          json(response, 200, formatted);
        }
        return;
      }
      json(response, 200, result);
    } catch (error) {
      json(response, 500, { action: "none", detail: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  const sessionControlMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/control$/) : null;
  const meshSessionControlMatch = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/sessions\/([^/]+)\/control$/) : null;
  const activeSessionControlMatch = sessionControlMatch ?? meshSessionControlMatch;
  if (activeSessionControlMatch) {
    try {
      const id = decodeURIComponent(activeSessionControlMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid session id");
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 64 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const callerSessionId = typeof body.callerSessionId === "string" && body.callerSessionId.trim()
        ? body.callerSessionId.trim()
        : undefined;
      const claimedActorId = typeof body.actorId === "string" && body.actorId.trim()
        ? body.actorId.trim()
        : undefined;
      const authority = await resolveSessionControlAuthority({
        request,
        operatorActorId,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()),
        restricted: access.restricted(),
        mesh: Boolean(meshSessionControlMatch),
        forwardedNodeId,
        callerSessionId,
        claimedActorId,
        isVerifiedLocalSession: deps.isVerifiedLocalSession,
        verifySuperuserProof: deps.verifySuperuserProof,
      });
      if (!authority.allowed || !authority.attribution) {
        json(response, 403, {
          ok: false,
          sessionId: id,
          code: authority.denialCode ?? "forbidden",
          authorityTier: authority.tier,
          detail: authority.denialDetail ?? "Forbidden.",
        });
        return;
      }
      if (isSelfTargetedControl({
        targetSessionId: id,
        requesterSessionId: authority.requesterSessionId,
        actorId: authority.attribution.actorId,
        rootActorId: authority.attribution.rootActorId,
      })) {
        json(response, 409, {
          ok: false,
          sessionId: id,
          code: "self_target_forbidden",
          authorityTier: authority.tier,
          detail: "A session cannot issue control commands to itself.",
        });
        return;
      }
      const rawIntent = body.intent;
      if (rawIntent !== "queue" && rawIntent !== "steer" && rawIntent !== "interrupt" && rawIntent !== "cancel") {
        json(response, 400, {
          ok: false,
          sessionId: id,
          code: "invalid_intent",
          detail: "intent must be one of queue, steer, interrupt, or cancel.",
        });
        return;
      }
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : undefined;
      if ((rawIntent === "queue" || rawIntent === "steer") && !prompt) {
        json(response, 400, {
          ok: false,
          sessionId: id,
          code: "invalid_prompt",
          detail: `A non-empty prompt is required for intent "${rawIntent}".`,
        });
        return;
      }
      if (!deps.controlSession) {
        json(response, 503, {
          ok: false,
          sessionId: id,
          intent: rawIntent,
          code: "session_control_unavailable",
          detail: "Universal session control is unavailable on this runtime.",
        });
        return;
      }
      const result = await deps.controlSession(id, {
        intent: rawIntent,
        ...(prompt ? { prompt } : {}),
        ...(body.urgent === true ? { urgent: true } : {}),
        ...(body.force === true ? { force: true } : {}),
        ...(typeof body.reason === "string" && body.reason.trim() ? { reason: body.reason.trim() } : {}),
        ...(typeof body.requestId === "string" && body.requestId.trim() ? { requestId: body.requestId.trim() } : {}),
        ...(typeof body.expectedTurnId === "string" && body.expectedTurnId.trim() ? { expectedTurnId: body.expectedTurnId.trim() } : {}),
        ...(typeof body.host === "string" && body.host.trim() ? { host: body.host.trim() } : {}),
        authorityTier: authority.tier,
        attribution: authority.attribution,
        ...(authority.requesterSessionId ? { requesterSessionId: authority.requesterSessionId } : {}),
        allowUiFallback: authority.allowUiFallback,
        allowRemoteForward: Boolean(sessionControlMatch),
      });
      const status = result.ok
        ? (result.status === "queued" ? 202 : 200)
        : result.code === "not_found"
          ? 404
          : result.code === "remote_unreachable"
            ? 502
            : result.code === "invalid_prompt" || result.code === "invalid_intent"
              ? 400
              : result.code === "ui_policy_denied" || result.code === "forbidden"
                ? 403
                : 409;
      json(response, status, result);
    } catch (error) {
      if (error instanceof SessionControlConflictError) {
        json(response, 409, { ok: false, code: error.code, detail: error.message });
        return;
      }
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 500, {
        ok: false,
        sessionId: activeSessionControlMatch[1] ?? "",
        code: "control_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  // Per-invocation snapshot — current state of the invocation, its flight,
  // its deliveries, and any scout dispatch that fired for it. Callers use
  // this to seed UI state before subscribing to the stream.
  const invocationSnapshotMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/invocations\/([^/]+)$/)
    : null;
  if (invocationSnapshotMatch) {
    const invocationId = decodeURIComponent(invocationSnapshotMatch[1] ?? "");
    try {
      json(response, 200, await readInvocationSnapshot(invocationId));
    } catch (error) {
      json(response, 503, { error: "invocation_storage_unavailable", retryable: true, detail: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  // Per-invocation SSE — initial snapshot frame, then every event whose
  // payload references this invocation. Caller closes the stream when done.
  // The /v1/mesh twin is the remote-tier mount (mesh trust cone §4): the
  // originator's delivery status mirror subscribes to it across the mesh in
  // enforce mode; the local-tier route stays loopback-only.
  const invocationStreamMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/invocations\/([^/]+)\/stream$/)
    : null;
  const meshInvocationStreamMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/mesh\/invocations\/([^/]+)\/stream$/)
    : null;
  const anyInvocationStreamMatch = invocationStreamMatch ?? meshInvocationStreamMatch;
  if (anyInvocationStreamMatch) {
    const invocationId = decodeURIComponent(anyInvocationStreamMatch[1] ?? "");
    try {
      const snapshot = await readInvocationSnapshot(invocationId);
      snapshot.invocation = knownInvocations.get(invocationId) ?? snapshot.invocation;
      snapshot.flight = runtime.flightForInvocation(invocationId) ?? snapshot.flight;
      const currentDeliveries = new Map(snapshot.deliveries.map(delivery => [delivery.id, delivery]));
      for (const delivery of journal.listDeliveries({ invocationId, limit: 500 })) currentDeliveries.set(delivery.id, delivery);
      snapshot.deliveries = [...currentDeliveries.values()];
      controlStreams.addInvocationStream({ request, response, invocationId, snapshot });
    } catch (error) {
      json(response, 503, { error: "invocation_storage_unavailable", retryable: true, detail: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/v1/events/stream") {
    controlStreams.addEventStream({
      request,
      response,
      hello: { nodeId, meshId },
    });
    return;
  }

  if (threadWatchStreamMatch) {
    try {
      const watchId = decodeURIComponent(threadWatchStreamMatch[1] ?? "");
      await threadEvents.streamWatch(watchId, request, response);
    } catch (error) {
      threadWatchError(response, error);
    }
    return;
  }

  if (await handleBrokerHttpEntityWriteRoute({
    method,
    url,
    request,
    response,
    deps: {
      brokerService,
      recordFlight,
      snapshot: currentAttributionSnapshot,
    },
  })) {
    return;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/discover") {
    try {
      const body = await readRequestBody<{ seeds?: string[] }>(request);
      const result = await meshDiscoveryService.discoverPeers(body.seeds ?? []);
      json(response, 200, {
        ok: true,
        discovered: result.discovered,
        probes: result.probes,
      });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  // P1.5 restart-free bind flip (§11.5): machine-local only — re-check
  // transport regardless of gate mode so verify-warn never elevates this.
  if (method === "POST" && url.pathname === "/v1/mesh/bind") {
    if (!meshBind) {
      notFound(response);
      return;
    }
    if (denyRemoteMutation()) return;
    try {
      const body = await readRequestBody<{ scope?: string }>(request);
      const scope = body.scope?.trim().toLowerCase();
      if (scope !== "mesh" && scope !== "local") {
        badRequest(response, "scope must be \"mesh\" or \"local\"");
        return;
      }
      const state = await meshBind.applyScope(scope);
      json(response, 200, { bind: state });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/messages") {
    try {
      const bundle = await readRequestBody<MeshMessageBundle>(request);
      const attribution = brokerAttributionFor({ claimedActorId: bundle.message.actorId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
      bundle.message = { ...bundle.message, actorId: attribution.actorId, metadata: { ...bundle.message.metadata, attribution } };
      for (const actor of [...bundle.actors ?? [], ...bundle.agents ?? []]) assertActorMutation(actor);
      const result = await meshHttpService.receiveMessageBundle(bundle);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && (url.pathname === "/v1/mesh/tasks/ask" || url.pathname === "/v1/mesh/tasks/reply")) {
    try {
      if (!deps.tasks) throw new Error("ask-reply/1 is unavailable on this runtime");
      if (url.pathname.endsWith("/reply")) {
        const input = await readRequestBody<import("@openscout/protocol").ScoutTaskReply>(request);
        if (!input.ref) throw new Error("mesh task replies require --ref");
        json(response, 200, await deps.tasks.reply(attributedTaskReply(input)));
      } else {
        const input = await readValidatedRequestBody(request, brokerDeliverRequestSchema);
        if (!input.task?.ref && !input.task?.continue) throw new Error("mesh task asks require --ref or --continue");
        const attribution = brokerAttributionFor({ claimedActorId: input.caller?.actorId ?? input.requesterId,
          context: request.transportContext, personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
        const includeRequesterId = input.requesterId !== undefined || input.caller?.actorId === undefined;
        const applyAttribution = () => ({
          ...input,
          caller: { ...input.caller, actorId: attribution.actorId },
          ...(includeRequesterId ? { requesterId: attribution.actorId } : {}),
          messageMetadata: { ...input.messageMetadata, attribution },
          invocationMetadata: { ...input.invocationMetadata, attribution },
          ...(input.workItem ? { workItem: { ...input.workItem, metadata: { ...input.workItem.metadata, attribution } } } : {}),
        });
        json(response, 202, await deliveryAcceptanceService.accept(input, { executionPayload: applyAttribution() }));
      }
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/invocations") {
    try {
      const bundle = await readRequestBody<MeshInvocationBundle>(request);
      const attribution = brokerAttributionFor({ claimedActorId: bundle.invocation.requesterId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
      bundle.invocation = { ...bundle.invocation, requesterId: attribution.actorId, metadata: { ...bundle.invocation.metadata, attribution } };
      if (bundle.message) bundle.message = { ...bundle.message, actorId: attribution.actorId, metadata: { ...bundle.message.metadata, attribution } };
      for (const actor of [...bundle.actors ?? [], ...bundle.agents ?? []]) assertActorMutation(actor);
      const result = await meshHttpService.receiveInvocationBundle(bundle);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/sessions/resolve") {
    try {
      const input = await readRequestBody<Partial<MeshSessionResolveRequest>>(request);
      const handle = typeof input?.handle === "string" ? input.handle.trim() : "";
      const host = typeof input?.host === "string" ? input.host.trim() : "";
      if (!handle || !host) {
        json(response, 400, { error: "handle and host are required" });
        return;
      }
      if (!resolveMeshSessionAddress) {
        json(response, 404, { error: "not_found", detail: "this broker does not support session-address lookup" });
        return;
      }
      // A miss rides a 200 {ok:false} body so the caller can tell "the owner
      // has no such session" from a transport failure.
      json(response, 200, resolveMeshSessionAddress({
        handle,
        host,
        ...(typeof input?.harness === "string" && input.harness.trim() ? { harness: input.harness.trim() } : {}),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/sessions/wake") {
    try {
      const input = await readRequestBody<{
        nativeSessionId?: string;
        harness?: string;
        projectPath?: string;
      }>(request);
      const nativeSessionId = input?.nativeSessionId?.trim();
      if (!nativeSessionId) {
        json(response, 400, { error: "nativeSessionId is required" });
        return;
      }
      if (!wakeMeshHarnessSession) {
        json(response, 200, {
          ok: false,
          reason: "session_unknown",
          detail: "this broker does not support mesh session wake",
        });
        return;
      }
      // Domain misses ride a 200 {ok:false} body so callers can tell them
      // apart from transport failures (which surface as non-2xx).
      json(response, 200, await wakeMeshHarnessSession({
        nativeSessionId,
        ...(input?.harness?.trim() ? { harness: input.harness.trim() } : {}),
        ...(input?.projectPath?.trim() ? { projectPath: input.projectPath.trim() } : {}),
        ...(request.transportContext?.peer ? { peerKeyId: request.transportContext.peer.keyId } : {}),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/sessions/start") {
    try {
      const input = await readRequestBody<Partial<MeshProjectSessionStartInput>>(request);
      const projectPath = typeof input?.projectPath === "string" ? input.projectPath.trim() : "";
      if (!projectPath) {
        json(response, 400, { error: "projectPath is required" });
        return;
      }
      if (!startMeshProjectSession) {
        json(response, 200, {
          ok: false,
          reason: "unsupported",
          detail: "this broker does not support mesh session start",
        });
        return;
      }
      const optional = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
      const rawHint = input?.projectHint && typeof input.projectHint === "object" && !Array.isArray(input.projectHint)
        ? input.projectHint
        : undefined;
      const projectHint = rawHint
        ? {
            ...(optional(rawHint.gitRemote) ? { gitRemote: optional(rawHint.gitRemote) } : {}),
            ...(optional(rawHint.name) ? { name: optional(rawHint.name) } : {}),
            ...(optional(rawHint.relativePath) ? { relativePath: optional(rawHint.relativePath) } : {}),
          }
        : undefined;
      const hasProjectHint = Boolean(projectHint && Object.keys(projectHint).length > 0);
      const workspace = input?.workspace === "new_worktree" || input?.workspace === "same"
        ? input.workspace
        : undefined;
      const executionMode = input?.executionMode === "work" || input?.executionMode === "workload"
        ? input.executionMode
        : undefined;
      const sandbox = input?.sandbox && typeof input.sandbox === "object" && !Array.isArray(input.sandbox)
        ? input.sandbox
        : undefined;
      // Domain misses ride a 200 {ok:false} body, as with mesh session wake.
      json(response, 200, await startMeshProjectSession({
        projectPath,
        ...(hasProjectHint ? { projectHint } : {}),
        ...(optional(input?.harness) ? { harness: optional(input?.harness) } : {}),
        ...(optional(input?.profile) ? { profile: optional(input?.profile) } : {}),
        ...(optional(input?.model) ? { model: optional(input?.model) } : {}),
        ...(optional(input?.reasoningEffort) ? { reasoningEffort: optional(input?.reasoningEffort) } : {}),
        ...(optional(input?.placement) ? { placement: optional(input?.placement) } : {}),
        ...(workspace ? { workspace } : {}),
        ...(sandbox ? { sandbox } : {}),
        ...(executionMode ? { executionMode } : {}),
        ...(optional(input?.workload) ? { workload: optional(input?.workload) } : {}),
        ...(optional(input?.requesterId) ? { requesterId: optional(input?.requesterId) } : {}),
        ...(request.transportContext?.peer ? { peerKeyId: request.transportContext.peer.keyId } : {}),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/collaboration/records") {
    try {
      const bundle = await readRequestBody<MeshCollaborationRecordBundle>(request);
      const attribution = brokerAttributionFor({ claimedActorId: bundle.record.createdById, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
      bundle.record = {
        ...bundle.record,
        createdById: attribution.actorId,
        ...(bundle.record.kind === "question" ? {
          ...(bundle.record.askedById !== undefined ? { askedById: attribution.actorId } : {}),
          ...(bundle.record.answeredById !== undefined ? { answeredById: attribution.actorId } : {}),
        } : {}),
        metadata: { ...bundle.record.metadata, attribution },
      } as typeof bundle.record;
      for (const actor of [...bundle.actors ?? [], ...bundle.agents ?? []]) assertActorMutation(actor);
      const result = await meshHttpService.receiveCollaborationRecordBundle(bundle);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/mesh/collaboration/events") {
    try {
      const bundle = await readRequestBody<MeshCollaborationEventBundle>(request);
      const attribution = brokerAttributionFor({ claimedActorId: bundle.event.actorId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
      bundle.event = { ...bundle.event, actorId: attribution.actorId, metadata: { ...bundle.event.metadata, attribution } };
      for (const actor of [...bundle.actors ?? [], ...bundle.agents ?? []]) assertActorMutation(actor);
      const result = await meshHttpService.receiveCollaborationEventBundle(bundle);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/pairing/attach") {
    try {
      const input = await readRequestBody<ManagedPairingAttachBody>(request);
      json(response, 200, await managedSessionHttpService.attachPairingSession(input));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/pairing/detach") {
    try {
      const input = await readRequestBody<ManagedPairingDetachBody>(request);
      json(response, 200, await managedSessionHttpService.detachPairingSession(input));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/local-sessions/attach") {
    try {
      const input = await readRequestBody<ManagedLocalSessionAttachBody>(request);
      json(response, 200, await managedSessionHttpService.attachLocalSession(input));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/local-sessions/ensure") {
    try {
      const input = await readRequestBody<ManagedLocalSessionEnsureBody>(request);
      json(response, 200, await managedSessionHttpService.ensureLocalSession(input));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/local-sessions/detach") {
    try {
      const input = await readRequestBody<ManagedLocalSessionDetachBody>(request);
      json(response, 200, await managedSessionHttpService.detachLocalSession(input));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (collaborationInvokeMatch) {
    try {
      const recordId = decodeURIComponent(collaborationInvokeMatch[1] ?? "");
      const record = runtime.collaborationRecord(recordId);
      if (!record) {
        throw new Error(`unknown collaboration record: ${recordId}`);
      }

      const body = await readRequestBody<{
        requesterId?: string;
        requesterNodeId?: string;
        targetAgentId?: string;
        action?: InvocationRequest["action"];
        task?: string;
        messageId?: string;
        ensureAwake?: boolean;
        stream?: boolean;
        timeoutMs?: number;
        metadata?: Record<string, unknown>;
      }>(request);

      const attribution = brokerAttributionFor({ claimedActorId: body.requesterId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), parent: brokerAttributionFromMetadata(record.metadata) });
      const invocation = buildCollaborationInvocation(record, {
        requesterId: attribution.actorId,
        requesterNodeId: body.requesterNodeId?.trim() || nodeId,
        targetAgentId: body.targetAgentId?.trim() || undefined,
        action: body.action,
        task: body.task,
        messageId: body.messageId,
        ensureAwake: body.ensureAwake,
        stream: body.stream,
        timeoutMs: body.timeoutMs,
        metadata: { ...body.metadata, attribution },
      });

      const result = await handleCommand({
        kind: "agent.invoke",
        invocation,
      });
      json(response, 200, {
        ...(result as Record<string, unknown>),
        recordId,
        targetAgentId: invocation.targetAgentId,
        wakeReason: invocation.wakeReason,
        invocation,
      });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/commands") {
    try {
      const command = await readRequestBody<ControlCommand>(request);
      // Deliberately not a general command executor. The broker accepts only
      // the command kinds that have to cross the process boundary from the web
      // server, because every other kind already has a purpose-built route
      // with its own validation. Widening this list is a security decision,
      // not a convenience one.
      if (!CHANNEL_INVITE_COMMAND_KINDS.has(command?.kind as string)) {
        json(response, 400, {
          error: `${command?.kind ?? "command"} is not accepted on /v1/commands.`,
        });
        return;
      }
      json(response, 200, await handleCommand(command));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/delivery-attempts") {
    try {
      const attempt = await readRequestBody<DeliveryAttemptBody>(request);
      json(response, 200, await deliveryHttpService.recordDeliveryAttempt(attempt));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/durable-actions") {
    try {
      const action = await readRequestBody<DurableAction>(request);
      json(response, 200, await durableActionHttpService.recordAction(action));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  // Recording, lookup and dispatch share one boundary: a verified caller on this machine.
  if (url.pathname === "/v1/manual-review/occurrences" || url.pathname === "/v1/manual-review/dispatches") {
    const context = request.transportContext;
    if (!context || !["loopback", "unix-socket"].includes(context.transport) || context.guest
      || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) {
      json(response, 403, { error: "local_only" });
      return;
    }
  }

  if (method === "GET" && url.pathname === "/v1/manual-review/occurrences") {
    if (isManualReviewBoardScope(url.searchParams.get("scope")) && !isLocalReviewOperator(request)) {
      json(response, 403, { error: "operator_only", detail: "Open Board review runs as the local operator." });
      return;
    }
    try {
      const occurrence = manualReviewOccurrences.lookup({
        scope: url.searchParams.get("scope") ?? "",
        requestId: url.searchParams.get("requestId") ?? "",
      });
      if (occurrence) json(response, 200, { occurrence });
      else json(response, 404, { error: "not_found", detail: "no manual review occurrence is recorded for this scope and request ID" });
    } catch (error) {
      if (error instanceof ManualReviewOccurrenceError) json(response, error.status, error.body);
      else badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/manual-review/occurrences") {
    try {
      const body = await readRequestBody<ManualReviewOccurrenceRequest>(request, { maxBytes: 16 * 1024 });
      // A Board review run is recorded by its own entry point, which reads the
      // pins itself. This one takes them from the caller, so it may not write
      // that scope or state a routine pin.
      if (isManualReviewBoardScope(body?.scope) || body?.routine !== undefined) {
        json(response, 403, manualReviewBoardScopeReserved);
        return;
      }
      json(response, 200, await manualReviewOccurrences.record({
        ...body,
        requestedById: attributedActorId(body?.requestedById ?? "operator"),
      }));
    } catch (error) {
      if (error instanceof ManualReviewOccurrenceError) json(response, error.status, error.body);
      else badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/manual-review/dispatches") {
    try {
      const body = await readRequestBody<ManualReviewDispatchRequest>(request, { maxBytes: 16 * 1024 });
      // The reviewer of a Board review run is its routine's. A caller does not choose it here.
      if (isManualReviewBoardScope(body?.scope)) {
        json(response, 403, manualReviewBoardScopeReserved);
        return;
      }
      // The same attribution as an ask sent through /v1/deliver. The first
      // admitted caller's is pinned, and the ask is sent as that principal.
      const attribution = brokerAttributionFor({ claimedActorId: body?.requestedById ?? "operator",
        context: request.transportContext, personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
      // A protected identity is written as only by its claim holder. That holds
      // for the caller before a target is pinned, and for the pinned principal
      // when a later caller's retry delivers the ask.
      const claims = brokerService.assistantClaims;
      const dispatch = () => manualReviewDispatch.dispatch(
        { scope: body?.scope, requestId: body?.requestId, target: body?.target, attribution },
        claims ? { admitAsk: (actorId, deliver) => claims.admit(actorId, deliver) } : {},
      );
      json(response, 200, await (claims ? claims.admit(attribution.actorId, dispatch) : dispatch()));
    } catch (error) {
      if (error instanceof ManualReviewDispatchError) json(response, error.status, error.body);
      else badRequest(response, error);
    }
    return;
  }

  if (url.pathname === "/v1/manual-review/board-routines" || url.pathname === "/v1/manual-review/board-preview"
    || url.pathname === "/v1/manual-review/board-runs" || url.pathname === "/v1/manual-review/board-ticket"
    || url.pathname === "/v1/manual-review/board-accept") {
    // A routine grants a read of the board and a reviewer to start, so every
    // one of these routes is the operator's: a caller on this machine whose
    // request carried the local operator proof. This is decided before the
    // body is read and before anything reaches the board.
    const context = request.transportContext;
    if (!isLocalReviewOperator(request)) {
      json(response, 403, { error: "operator_only", detail: "Board review routines are read, saved and run by the verified operator on this machine." });
      return;
    }
    if (!manualReviewBoard) {
      json(response, 503, { error: "manual_review_board_unavailable", detail: "This runtime does not serve Board review routines." });
      return;
    }
    try {
      if (method === "GET" && url.pathname === "/v1/manual-review/board-ticket") {
        if (!manualReviewBoardTickets) { notFound(response); return; }
        json(response, 200, manualReviewBoardTickets.read(url.searchParams.get("workId") ?? ""));
        return;
      }
      if (method === "GET" && url.pathname === "/v1/manual-review/board-routines") {
        json(response, 200, { routines: manualReviewBoard.list({
          connectionId: url.searchParams.get("connectionId") || undefined,
          channel: url.searchParams.get("channel") || undefined,
        }) });
        return;
      }
      if (method !== "POST") { notFound(response); return; }
      const body = await readRequestBody<Record<string, unknown>>(request, { maxBytes: 16 * 1024 });
      const attribution = brokerAttributionFor({ claimedActorId: "operator",
        context, personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
      if (method === "POST" && url.pathname === "/v1/manual-review/board-accept") {
        if (!manualReviewBoardTickets) { notFound(response); return; }
        json(response, 200, await manualReviewBoardTickets.accept(typeof body?.workId === "string" ? body.workId : "", attribution));
        return;
      }
      if (url.pathname === "/v1/manual-review/board-ticket") { notFound(response); return; }
      if (method === "POST" && url.pathname === "/v1/manual-review/board-routines") {
        json(response, 200, await manualReviewBoard.save(body as unknown as ManualReviewBoardRoutineSaveRequest, attribution));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/manual-review/board-preview") {
        json(response, 200, await manualReviewBoard.preview(body as unknown as ManualReviewBoardPreviewRequest));
        return;
      }
      if (method === "POST" && url.pathname === "/v1/manual-review/board-runs") {
        const claims = brokerService.assistantClaims;
        const run = () => manualReviewBoard.run(
          body as unknown as ManualReviewBoardRunRequest,
          attribution,
          claims ? { admitAsk: (actorId, deliver) => claims.admit(actorId, deliver) } : {},
        );
        json(response, 200, await (claims ? claims.admit(attribution.actorId, run) : run()));
        return;
      }
      notFound(response);
    } catch (error) {
      if (error instanceof ManualReviewBoardError || error instanceof ManualReviewOccurrenceError || error instanceof ManualReviewDispatchError) {
        json(response, error.status, error.body);
      } else badRequest(response, error);
    }
    return;
  }

  if (durableActionHeartbeatMatch) {
    try {
      const actionId = decodeURIComponent(durableActionHeartbeatMatch[1] ?? "");
      const body = await readRequestBody<DurableActionHeartbeatBody>(request);
      const result = await durableActionHttpService.heartbeat(actionId, body);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/deliveries/status") {
    try {
      const body = await readRequestBody<DeliveryStatusBody>(request);
      json(response, 200, await deliveryHttpService.updateDeliveryStatus(body));
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  const closeReceiptMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/request-receipts\/([^/]+)\/close-unaccepted$/)
    : null;
  if (closeReceiptMatch) {
    if (request.transportContext?.guest) { json(response, 403, { error: "access_denied" }); return; }
    if (access.restricted()) { json(response, 403, { error: "forbidden" }); return; }
    try {
      const key = decodeURIComponent(closeReceiptMatch[1]!);
      const body = await readRequestBody<{
        requesterId?: string;
        operation?: string;
        code?: string;
        message?: string;
        evidence?: string;
      }>(request);
      const operation = typeof body?.operation === "string" && body.operation.trim() ? body.operation.trim() : "deliver";
      const code = typeof body?.code === "string" && body.code.trim() ? body.code.trim() : "attachment_unavailable";
      const message = typeof body?.message === "string" && body.message.trim() ? body.message.trim() : code;
      const evidence = typeof body?.evidence === "string" && body.evidence.trim() ? body.evidence.trim() : "closed_unaccepted";
      const snapshot = currentAttributionSnapshot();
      const attribution = brokerAttributionFor({
        claimedActorId: typeof body?.requesterId === "string" ? body.requesterId : undefined,
        context: request.transportContext,
        personActorIds: brokerPersonActorIds(snapshot),
      });
      const requesterId = attribution.actorId;
      const reconcile = async (): Promise<unknown | null> => {
        const snap = currentAttributionSnapshot();
        if (operation === "deliver") {
          const recovered = await deliveryAcceptanceService.recoverReceipt?.(requesterId, key);
          if (recovered) return recovered;
          const messageRec = Object.values(snap.messages ?? {}).find(m => m.actorId === requesterId && m.metadata?.requestId === key);
          const invocation = messageRec && Object.values(snap.invocations ?? {}).find(i => i.messageId === messageRec.id);
          const flight = invocation && runtime.flightForInvocation(invocation.id);
          const conversation = messageRec && snap.conversations[messageRec.conversationId];
          if (messageRec && conversation && (flight || messageRec.metadata?.requestIntent === "tell")) {
            return {
              kind: "delivery", accepted: true, conversation, message: messageRec,
              ...(flight ? { flight, targetAgentId: flight.targetAgentId } : {}),
            };
          }
        } else if (operation === "invoke") {
          const invocation = Object.values(snap.invocations ?? {}).find(i => i.requesterId === requesterId && i.requestId === key);
          const flight = invocation && runtime.flightForInvocation(invocation.id);
          if (invocation && flight) {
            return { accepted: true, invocationId: invocation.id, flightId: flight.id, targetAgentId: flight.targetAgentId, state: flight.state, flight };
          }
        }
        return null;
      };
      const receipt = await requestReceipts.closeIfAbsent(requesterId, key, operation, { message, code, evidence }, reconcile);
      json(response, 200, { receipt });
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (method === "GET" && url.pathname.startsWith("/v1/request-receipts/")) {
    try {
      const key = decodeURIComponent(url.pathname.slice("/v1/request-receipts/".length));
      const requesterId = url.searchParams.get("requesterId") || "";
      const operation = url.searchParams.get("operation") || "deliver";
      let receipt = await requestReceipts.get(requesterId, key, operation);
      // The broker can die after committing canonical work but before saving its
      // receipt. Recover only from positive evidence; absence never authorizes replacement.
      if (receipt?.state === "unknown") {
        const snapshot = currentAttributionSnapshot();
        if (operation === "deliver") {
          const recovered = await deliveryAcceptanceService.recoverReceipt?.(requesterId, key);
          if (recovered) receipt = await requestReceipts.recover(requesterId, key, operation, recovered);
          const message = Object.values(snapshot.messages ?? {}).find(m => m.actorId === requesterId && m.metadata?.requestId === key);
          const invocation = message && Object.values(snapshot.invocations ?? {}).find(i => i.messageId === message.id);
          const flight = invocation && runtime.flightForInvocation(invocation.id);
          const conversation = message && snapshot.conversations[message.conversationId];
          if (!recovered && message && conversation && (flight || message.metadata?.requestIntent === "tell")) {
            receipt = await requestReceipts.recover(requesterId, key, operation, {
              kind: "delivery", accepted: true, conversation, message,
              ...(flight ? { flight, targetAgentId: flight.targetAgentId } : {}),
            });
          }
        } else if (operation === "invoke") {
          const invocation = Object.values(snapshot.invocations ?? {}).find(i => i.requesterId === requesterId && i.requestId === key);
          const flight = invocation && runtime.flightForInvocation(invocation.id);
          if (invocation && flight) receipt = await requestReceipts.recover(requesterId, key, operation,
            { accepted: true, invocationId: invocation.id, flightId: flight.id, targetAgentId: flight.targetAgentId, state: flight.state, flight });
        }
      }
      json(response, 200, { receipt });
    } catch (error) { badRequest(response, error); }
    return;
  }

  if (method === "POST" && (url.pathname === "/v1/messages" || url.pathname === "/v1/messages/reply")) {
    if (request.transportContext?.guest) { json(response, 403, { error: "access_denied" }); return; }
    try {
      const input = await readRequestBody<MessageRecord | import("@openscout/protocol").ScoutTaskReply>(request);
      if (access.restricted()) {
        const claims = access.claims;
        if (!claims || !("ref" in input) || (input.ref !== claims.flightId && input.ref !== claims.invocationId) || input.to !== undefined || input.attachments || input.image
          || !access.permits({ action: "message", host: nodeId, resourceId: claims.flightId })) {
          json(response, 403, { error: "task_reply_not_allowed" }); return;
        }
        if (!deps.tasks) throw new Error("ask-reply/1 is unavailable on this runtime");
        json(response, 200, await deps.tasks.reply(attributedTaskReply({ ...input, metadata: undefined, senderId: claims.agentId }),
          { boundTurn: { flightId: claims.flightId, invocationId: claims.invocationId, agentId: claims.agentId, nodeId,
            permits: () => access.permits({ action: "message", host: nodeId, resourceId: claims.flightId }) } }));
        return;
      }
      if (url.pathname === "/v1/messages/reply" && ("ref" in input || "to" in input)) {
        if (!deps.tasks) throw new Error("ask-reply/1 is unavailable on this runtime");
        json(response, 200, await deps.tasks.reply(attributedTaskReply(input as import("@openscout/protocol").ScoutTaskReply)));
        return;
      }
      let message = input as MessageRecord;
      const snapshot = currentAttributionSnapshot();
      const parent = brokerAttributionFromMetadata(message.replyToMessageId ? snapshot.messages?.[message.replyToMessageId]?.metadata : undefined);
      const attribution = brokerAttributionFor({ claimedActorId: message.actorId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(snapshot), parent });
      message = { ...message, actorId: attribution.actorId, metadata: { ...message.metadata, attribution } };
      if (message.attachments?.some(a => a.blob !== undefined)) throw new Error("attachment_inline_write_required");
      if (url.pathname === "/v1/messages/reply" && (!message.requestId || !completionReply(message))) {
        throw new Error("explicit reply requires requestId and completionReply identity");
      }
      if (message.requestId) {
        if (!message.requestId.trim() || message.requestId.length > 256) throw new Error("invalid message requestId");
        const id = `msg.request.${createHash("sha256").update(JSON.stringify([message.actorId, message.requestId])).digest("hex")}`;
        message = { ...message, id, metadata: { ...message.metadata, clientMessageId: id } };
      }
      const result = await brokerService.postConversationMessage?.(message);
      json(response, 200, result);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (
    method === "POST"
    && (url.pathname === "/v1/message-reactions"
      || url.pathname === "/v1/message-reactions/remove")
  ) {
    try {
      const body = await readRequestBody<{
        channelId?: string;
        messageId?: string;
        actorId?: string;
        emoji?: string;
        createdAt?: number;
      }>(request);
      const channelId = body.channelId?.trim();
      const messageId = body.messageId?.trim();
      const actorId = body.actorId?.trim();
      const emoji = body.emoji?.trim();
      if (!channelId || !messageId || !actorId || !emoji) {
        throw new Error("channelId, messageId, actorId, and emoji are required");
      }
      if (access.restricted()) {
        const snapshot = currentAttributionSnapshot();
        const invocation = access.claims && snapshot.invocations?.[access.claims.invocationId];
        if (snapshot.messages?.[messageId]?.conversationId !== channelId
          || (access.claims && (invocation?.messageId !== messageId || invocation.conversationId !== channelId))
          || !access.permits({ action: "message", host: nodeId, resourceId: messageId })) {
          json(response, 403, { error: "reaction_not_allowed" }); return;
        }
      }
      const removing = url.pathname === "/v1/message-reactions/remove";
      const actor = attributedActorId(actorId);
      const result = removing
        ? await brokerService.removeMessageReaction?.({ channelId, messageId, actorId: actor, emoji })
        : await brokerService.upsertMessageReaction?.({
          channelId,
          messageId,
          actorId: actor,
          emoji,
          createdAt: typeof body.createdAt === "number" ? body.createdAt : Date.now(),
        });
      json(response, 200, result ?? { replayed: false });
    } catch (error) {
      const status = (error as { status?: number }).status;
      const reason = (error as { reason?: string }).reason;
      if (typeof status === "number" && typeof reason === "string") {
        json(response, status, {
          error: reason,
          detail: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/rendezvous/match") {
    try {
      const payload = await readRequestBody<ScoutRendezvousRequest>(request);
      const result = await rendezvousService.match(payload);
      const status = result.status === "not_found"
        ? 404
        : result.status === "expired"
          ? 410
          : result.status === "codename_busy"
            || result.status === "consumed"
            || result.status === "project_mismatch"
            ? 409
            : 200;
      json(response, status, result);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  const skillHome = () => process.env.HOME || homedir();
  const listLocalSkills = method === "GET" && url.pathname === "/v1/skills";
  const listPeerSkills = method === "GET" && url.pathname === "/v1/mesh/skills";
  const runSkill = method === "POST" && url.pathname === "/v1/skills/run";
  if (listLocalSkills || listPeerSkills || runSkill) {
    if (!mayUseControlRoute(listPeerSkills)) {
      json(response, 403, { error: "forbidden" }); return;
    }
    if (!runSkill) {
      try {
        const rawAll = url.searchParams.get("all");
        if (rawAll !== null && rawAll !== "true" && rawAll !== "false") throw new Error("all must be true or false.");
        const skills = await targetSkills(skillHome(), { name: url.searchParams.get("name") ?? undefined, all: rawAll === "true",
          host: listPeerSkills ? undefined : url.searchParams.get("host") ?? undefined }, forwardRouteAliasRequest);
        json(response, 200, { skills });
      } catch (error) {
        if (error instanceof SkillLookupError) json(response, error.status, { error: error.code, detail: error.message });
        else badRequest(response, error);
      }
      return;
    }
  }

  if (method === "POST" && (url.pathname === "/v1/deliver" || runSkill)) {
    const signal = requestAbortSignal(request, response);
    try {
      const skillInput = runSkill ? await readValidatedRequestBody(request, skillRunSchema) : undefined;
      const payload = skillInput
        ? brokerDeliverRequestSchema.parse(skillAsk(skillInput))
        : await readValidatedRequestBody(request, brokerDeliverRequestSchema);
      // Naming a skill on /v1/deliver must not widen access to the host's catalog.
      if (payload.task?.skill && !mayUseControlRoute(false)) { json(response, 403, { error: "forbidden" }); return; }
      const snapshot = currentAttributionSnapshot();
      const parentFlight = payload.relation?.parentFlightId ? snapshot.flights?.[payload.relation.parentFlightId] : undefined;
      const parent = brokerAttributionFromMetadata(parentFlight ? snapshot.invocations?.[parentFlight.invocationId]?.metadata : undefined)
        ?? brokerAttributionFromMetadata(parentFlight?.metadata);
      const attribution = brokerAttributionFor({ claimedActorId: payload.caller?.actorId ?? payload.requesterId,
        context: request.transportContext, personActorIds: brokerPersonActorIds(snapshot), parent });
      const includeRequesterId = payload.requesterId !== undefined || payload.caller?.actorId === undefined;
      const applyAttribution = () => ({
        ...payload,
        caller: { ...payload.caller, actorId: attribution.actorId },
        ...(includeRequesterId ? { requesterId: attribution.actorId } : {}),
        messageMetadata: { ...payload.messageMetadata, attribution },
        invocationMetadata: { ...payload.invocationMetadata, attribution },
        ...(payload.workItem ? { workItem: { ...payload.workItem, metadata: { ...payload.workItem.metadata, attribution } } } : {}),
      });
      payload.traceparent ??= typeof request.headers.traceparent === "string" ? request.headers.traceparent : undefined;
      const execute = async () => {
        if ((payload.completion || payload.relation) && payload.target
          && payload.target.kind !== "agent_id" && payload.target.kind !== "session_id") {
          throw new Error("completion_route_unsupported");
        }
        if (
          !payload.requestId && payload.target?.kind === "route_alias"
          && await forwardAliasIfRemote(payload.target.scope?.nodeId, url.pathname, "POST", applyAttribution())
        ) return;
        if (payload.requestId && !deps.deliveryReceiptsOwnedByService) {
          if (typeof payload.requestId !== "string") throw new Error("invalid requestId");
          payload.messageMetadata = { ...payload.messageMetadata, requestId: payload.requestId, requestIntent: payload.intent };
          payload.invocationMetadata = { ...payload.invocationMetadata, requestId: payload.requestId };
        }
        const reserveInRouter = Boolean(payload.requestId && (!deps.deliveryReceiptsOwnedByService
          || (payload.target?.kind === "route_alias" && payload.target.scope?.nodeId && forwardRouteAliasRequest)));
        const accept = async (): Promise<ScoutDeliverResponse> => {
          const execution = applyAttribution();
          if (payload.requestId && payload.target?.kind === "route_alias" && payload.target.scope?.nodeId && forwardRouteAliasRequest) {
            const forwarded = await forwardRouteAliasRequest({ nodeSelector: payload.target.scope.nodeId, path: url.pathname, method: "POST", body: execution });
            if (forwarded) {
              if (forwarded.status >= 500) throw new Error("forwarded request outcome unknown");
              return forwarded.body as ScoutDeliverResponse;
            }
          }
          if (reserveInRouter && deps.deliveryReceiptsOwnedByService) {
            return deliveryAcceptanceService.accept(execution, { receiptReserved: true, admissionReserved: true });
          }
          if (deps.deliveryReceiptsOwnedByService) {
            return brokerService.deliver
              ? brokerService.deliver(payload, { signal, executionPayload: execution })
              : deliveryAcceptanceService.accept(payload, { signal, executionPayload: execution });
          }
          return brokerService.deliver ? brokerService.deliver(execution, { signal }) : deliveryAcceptanceService.accept(execution, { signal });
        };
        const result = payload.requestId && reserveInRouter
          ? await requestReceipts.run(attribution.actorId,
              payload.requestId, "deliver", payload, accept,
              deps.deliveryReceiptsOwnedByService ? () => deliveryAcceptanceService.recoverReceipt(attribution.actorId, payload.requestId!) : undefined,
              deps.deliveryReceiptsOwnedByService ? () => deliveryAcceptanceService.reserveCommand(applyAttribution()) : undefined)
          : await accept();
        throwIfAborted(signal);
        json(
          response,
          result.kind === "delivery" ? 202 : result.kind === "question" ? 409 : 422,
          runSkill && result.kind === "delivery" ? skillRunResult(result) : result,
        );
      };
      const claims = brokerService.assistantClaims;
      if (claims) await claims.admit(claims.deliveryAgent(payload), execute);
      else await execute();
    } catch (error) {
      if (signal.aborted || response.destroyed || response.writableEnded) {
        return;
      }
      const lookup = error instanceof Error && error.cause instanceof SkillLookupError ? error.cause : error;
      if (lookup instanceof SkillLookupError) {
        json(response, lookup.status, { error: lookup.code, detail: lookup.message });
      } else badRequest(response, error);
    }
    return;
  }

  // The caller already ran this ask itself; record the result and start nothing.
  if (method === "POST" && url.pathname === "/v1/asks/fallback-runs") {
    if (!mayUseControlRoute(false)) { json(response, 403, { error: "forbidden" }); return; }
    if (!deps.fallbackRunService) { notFound(response); return; }
    try {
      const report = await readValidatedRequestBody(request, scoutFallbackRunReportSchema, { maxBytes: FALLBACK_RUN_BODY_LIMIT_BYTES });
      const attribution = brokerAttributionFor({ claimedActorId: report.requesterId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
      const record = await deps.fallbackRunService.record(report, attribution);
      json(response, record.recorded ? 201 : 200, record);
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/invocations") {
    try {
      const runtimeCatalogSnapshot = await brokerService.readRuntimeCatalog?.({})
        .catch(() => null);
      const payload = await readValidatedRequestBody(
        request,
        brokerInvocationRequestSchemaFor(runtimeCatalogSnapshot?.catalog),
      );
      const snapshot = currentAttributionSnapshot();
      const parentFlight = payload.origin?.runningFlightId ? snapshot.flights?.[payload.origin.runningFlightId] : undefined;
      const parent = brokerAttributionFromMetadata(parentFlight ? snapshot.invocations?.[parentFlight.invocationId]?.metadata : undefined)
        ?? brokerAttributionFromMetadata(parentFlight?.metadata);
      const attribution = brokerAttributionFor({ claimedActorId: payload.requesterId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(snapshot), parent });
      const applyAttribution = () => {
        payload.requesterId = attribution.actorId;
        payload.metadata = { ...payload.metadata, attribution };
      };
      payload.traceparent ??= typeof request.headers.traceparent === "string" ? request.headers.traceparent : undefined;
      const execute = async () => {
        if (!payload.requestId) applyAttribution();
        if (
          !payload.requestId && payload.target?.kind === "route_alias"
          && await forwardAliasIfRemote(payload.target.scope?.nodeId, url.pathname, "POST", payload)
        ) return;
        const invoke = async () => {
          applyAttribution();
          if (payload.requestId && payload.target?.kind === "route_alias" && payload.target.scope?.nodeId && forwardRouteAliasRequest) {
            const forwarded = await forwardRouteAliasRequest({ nodeSelector: payload.target.scope.nodeId, path: url.pathname, method: "POST", body: payload });
            if (forwarded) {
              if (forwarded.status >= 500) throw new Error("forwarded request outcome unknown");
              return forwarded.body as Awaited<ReturnType<typeof handleInvocationRequest>>;
            }
          }
          // Default persistent provenance only in the execution copy. Receipt
          // identity must retain the legacy wire shape across an upgrade.
          const invocation: InvocationRequest = { ...payload, origin: payload.origin ?? { source: "unknown" } };
          return brokerService.invokeAgent ? brokerService.invokeAgent(invocation) : handleInvocationRequest(invocation);
        };
        const result = payload.requestId
          ? await requestReceipts.run(attribution.actorId, payload.requestId, "invoke", payload, invoke)
          : await invoke();
        json(response, 202, result);
      };
      const claims = brokerService.assistantClaims;
      if (claims) await claims.admit(claims.invocationAgent({ ...payload, origin: payload.origin ?? { source: "unknown" } }), execute);
      else await execute();
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  // Generic native-owner control only. Room policy/state/loop remains in scout-listening.
  if (url.pathname === "/v1/native-session-attention" && method === "POST") {
    if (request.transportContext?.transport === "remote" || request.headers["x-openscout-forwarded-node-id"]
      || request.headers.origin) { json(response, 403, { error: "machine_local_only" }); return; }
    try {
      const input = await readRequestBody<any>(request, { maxBytes: 8192, requireJsonContentType: true });
      const endpoint = typeof input?.endpointId === "string" ? runtime.peek?.().endpoints[input.endpointId] : undefined;
      if (!endpoint || endpoint.nodeId !== nodeId) { json(response, 200, { state: "unknown" }); return; }
      if (input.action !== undefined && (!["revive", "steer"].includes(input.action)
        || typeof input.sessionId !== "string" || typeof input.token !== "string"
        || typeof input.prompt !== "string" || !input.prompt.trim() || Buffer.byteLength(input.prompt) > 4096)) {
        json(response, 400, { error: "invalid_native_input" }); return;
      }
      const { nativeSessionAttention } = await import("./native-session-attention.js");
      json(response, 200, await nativeSessionAttention(endpoint, input.action === undefined ? undefined : input, () => {
        const current = runtime.peek?.().endpoints[input.endpointId];
        return !!current && current.nodeId === nodeId && current.agentId === endpoint.agentId
          && current.sessionId === endpoint.sessionId && current.transport === endpoint.transport
          && current.metadata?.agentName === endpoint.metadata?.agentName
          && current.metadata?.runtimeInstanceId === endpoint.metadata?.runtimeInstanceId
          && current.metadata?.runtimeSessionId === endpoint.metadata?.runtimeSessionId
          && current.metadata?.definitionId === endpoint.metadata?.definitionId
          && !current.pane && current.metadata?.placement === "background"
          && !["stopped", "superseded"].includes(current.state)
          && !hasRetiredEndpointRegistration(current);
      }));
    } catch { json(response, 503, { error: "native_submission_unknown" }); }
    return;
  }

  // Local endpoint inventory. Registration already uses POST /v1/endpoints;
  // this read avoids pretending agents-only discovery carries live sessions.
  // Bounded live read: unfinished flights (`?active=1`), or bounded origin-filtered
  // flights (`?requesterSessionId=...`, `?traceId=...`, `?originFlightId=...`).
  // Read one flight, finished or not, with /v1/flights/<id>.
  if (method === "GET" && url.pathname === "/v1/flights") {
    const flights = runtime.peek?.().flights;
    if (!flights) { json(response, 503, { error: "flight_inventory_unavailable" }); return; }
    if (url.searchParams.has("frictionHours")) {
      const hours = Number(url.searchParams.get("frictionHours"));
      if (url.searchParams.size !== 1 || !Number.isInteger(hours) || hours < 1 || hours > 720) {
        json(response, 400, { error: "invalid_friction_window" });
        return;
      }
      json(response, 200, flightFriction(Object.values(flights), hours, Date.now()));
      return;
    }
    const requesterSessionId = url.searchParams.get("requesterSessionId")?.trim() || undefined;
    const requesterId = url.searchParams.get("requesterId")?.trim() || undefined;
    const traceId = url.searchParams.get("traceId")?.trim() || undefined;
    const originFlightId = url.searchParams.get("originFlightId")?.trim() || undefined;
    const rawState = url.searchParams.get("state")?.trim() || undefined;
    const validFlightStates = new Set<FlightState>([
      "queued",
      "waking",
      "running",
      "waiting",
      "completed",
      "failed",
      "cancelled",
    ]);
    let stateFilter: FlightState | undefined;
    if (rawState !== undefined) {
      if (!validFlightStates.has(rawState as FlightState)) {
        json(response, 400, { error: "invalid_flight_state", detail: `Unknown flight state '${rawState}'.` });
        return;
      }
      stateFilter = rawState as FlightState;
    }
    const rawOwnershipValues = url.searchParams.getAll("ownership");
    if (rawOwnershipValues.length > 1) {
      json(response, 400, { error: "invalid_flight_ownership", detail: "Duplicate 'ownership' query parameter." });
      return;
    }
    const ownershipParam = rawOwnershipValues[0];
    if (ownershipParam !== undefined && ownershipParam !== "exact" && ownershipParam !== "causal") {
      json(response, 400, { error: "invalid_flight_ownership", detail: `Unknown ownership mode '${ownershipParam}'.` });
      return;
    }
    const rawFlightIdValues = url.searchParams.getAll("flightId");
    if (rawFlightIdValues.length > 1) {
      json(response, 400, { error: "invalid_flight_id", detail: "Duplicate 'flightId' query parameter." });
      return;
    }
    const flightIdParam = rawFlightIdValues[0];
    if (flightIdParam !== undefined && (flightIdParam.trim().length === 0 || flightIdParam !== flightIdParam.trim())) {
      json(response, 400, { error: "invalid_flight_id", detail: "Invalid 'flightId' query parameter." });
      return;
    }
    if (ownershipParam === "exact") {
      const limit = Math.max(1, Math.min(200, parseLimit(url) ?? 50));
      const owned = queryExactOwnedFlights(
        { flights, knownInvocations },
        { requesterSessionId, requesterId, flightId: flightIdParam, state: stateFilter, limit },
      );
      json(response, 200, {
        flights: owned.flights.map((flight) => projectFlightRecord(flight)),
        totalMatched: owned.totalMatched,
        stateFiltered: Boolean(stateFilter),
        flightIdFiltered: Boolean(flightIdParam),
        ownership: "exact",
      });
      return;
    }
    if (requesterSessionId || traceId || originFlightId) {
      const limit = parseLimit(url);
      json(response, 200, {
        ...queryFlightsByOrigin(
          {
            knownInvocations,
            flights,
            flightForInvocation: (invocationId) => runtime.flightForInvocation(invocationId),
          },
          { requesterSessionId, traceId, originFlightId, flightId: flightIdParam, state: stateFilter, limit },
        ),
        stateFiltered: Boolean(stateFilter),
        flightIdFiltered: Boolean(flightIdParam),
      });
      return;
    }
    if (requesterId) {
      const limit = Math.max(1, Math.min(200, parseLimit(url) ?? 50));
      const matched = Object.values(flights)
        .filter((flight) => (
          flight.requesterId === requesterId
          && (!flightIdParam || flight.id === flightIdParam)
          && (!stateFilter || flight.state === stateFilter)
        ))
        .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
      json(response, 200, {
        flights: matched.slice(0, limit).map((flight) => projectFlightRecord(flight)),
        totalMatched: matched.length,
        stateFiltered: Boolean(stateFilter),
        flightIdFiltered: Boolean(flightIdParam),
      });
      return;
    }
    if (url.searchParams.get("active") !== "1") {
      json(response, 400, { error: "flight_list_requires_active", detail: "Use /v1/flights?active=1, /v1/flights?requesterSessionId=<ref>, /v1/flights?requesterId=<id>, or /v1/flights/<id> for one flight." });
      return;
    }
    json(response, 200, {
      flights: Object.values(flights).filter(
        (flight) => (
          ACTIVE_FLIGHT_LIST_STATES.has(flight.state)
          && (!flightIdParam || flight.id === flightIdParam)
          && (!stateFilter || flight.state === stateFilter)
        ),
      ),
      stateFiltered: Boolean(stateFilter),
      flightIdFiltered: Boolean(flightIdParam),
    });
    return;
  }

  const sessionGraphMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/graph$/)
    : null;
  if (sessionGraphMatch) {
    const sessionRef = decodeURIComponent(sessionGraphMatch[1] ?? "").trim();
    if (!sessionRef) {
      json(response, 400, { error: "session_ref_required" });
      return;
    }
    const flights = runtime.peek?.().flights ?? {};
    const [discovery, topology] = await Promise.all([
      Promise.resolve(getTailDiscovery(false)).catch(() => null),
      Promise.resolve(getHarnessTopologySnapshot(false)).catch(() => null),
    ]);
    json(response, 200, readSessionCausalGraph(
      {
        knownInvocations,
        flights,
        flightForInvocation: (invocationId) => runtime.flightForInvocation(invocationId),
        discovery,
        topology: topology as import("./harness-topology/types.js").HarnessTopologySnapshot | null,
      },
      sessionRef,
    ));
    return;
  }

  if (method === "GET" && url.pathname === "/v1/endpoints") {
    if (!runtime.peek) { json(response, 503, { error: "endpoint_inventory_unavailable" }); return; }
    const agentId = url.searchParams.get("agentId"), endpointId = url.searchParams.get("endpointId");
    const all = runtime.peek!().endpoints;
    const endpoints = endpointId ? (all[endpointId] ? [all[endpointId]!] : []) : Object.values(all);
    json(response, 200, { endpoints: endpoints.filter(e => !agentId || e.agentId === agentId) });
    return;
  }

  // ─── External agent endpoints (SCO-016) ────────────────────────────────────
  if (method === "DELETE" && url.pathname.startsWith("/v1/endpoints/")) {
    const id = decodeURIComponent(url.pathname.slice("/v1/endpoints/".length));
    await deleteEndpoint(id);
    json(response, 200, { ok: true });
    return;
  }

  // ─── External agent cards (SCO-016) ────────────────────────────────────────
  if (method === "GET" && url.pathname === "/v1/agent-cards") {
    const actorId = url.searchParams.get("agentId")?.trim();
    const cards = actorId
      ? await a2aService.scoutAgentCardsForActor(actorId)
      : await a2aService.listScoutAgentCards();
    json(response, 200, { cards });
    return;
  }
  if (method === "POST" && url.pathname === "/v1/agent-cards") {
    try {
      const input = await readRequestBody<ExternalAgentCardInput>(request);
      const card = upsertScoutAgentCardFromInput(runtime, input);
      json(response, 200, { ok: true, card });
    } catch (error) {
      badRequest(response, error);
    }
    return;
  }

  notFound(response);
  };
  return (request, response) => {
    const header = request.headers[ASSISTANT_CLAIM_HEADER];
    const local = request.transportContext?.transport !== "remote" && !request.transportContext?.guest && !request.transportContext?.scoped && !request.headers.origin && !request.headers["x-openscout-forwarded-node-id"];
    const token = local && typeof header === "string" && header.length <= 512 ? header : undefined;
    const method = (request.method ?? "GET").toUpperCase();
    const rawUrl = request.url ?? "/";
    const queryIndex = rawUrl.indexOf("?");
    const pathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
    const parent = extractTraceContextFromHeaders(request.headers);
    const run = () => brokerService.assistantClaims
      ? brokerService.assistantClaims.withToken(token, () => routeRequest(request, response))
      : routeRequest(request, response);
    return withTraceSpan({
      name: `HTTP ${method} ${pathname}`,
      kind: "SERVER",
      ...(parent ? { parent } : {}),
      attributes: {
        "http.request.method": method,
        "url.path": pathname,
        "scout.node_id": nodeId,
        "scout.transport": request.transportContext?.transport ?? "local",
      },
    }, async (span) => {
      const originalWriteHead = typeof response.writeHead === "function" ? response.writeHead.bind(response) : null;
      let recordedStatus: number | undefined;
      if (originalWriteHead) {
        response.writeHead = ((statusCode: number, ...rest: unknown[]) => {
          recordedStatus = statusCode;
          return (originalWriteHead as (...args: unknown[]) => unknown)(statusCode, ...rest);
        }) as typeof response.writeHead;
      }
      try {
        await run();
      } catch (error) {
        // A sender refused outside a route's own try block still gets a clear 403.
        if (!(error instanceof SenderUnverifiedError) || recordedStatus !== undefined || response.writableEnded) throw error;
        senderUnverified(response, error);
      } finally {
        if (originalWriteHead) response.writeHead = originalWriteHead as typeof response.writeHead;
        const fallbackStatus = (response as unknown as { statusCode?: unknown }).statusCode;
        const status = recordedStatus ?? (typeof fallbackStatus === "number" ? fallbackStatus : undefined);
        if (status !== undefined) {
          span.setAttribute("http.response.status_code", status);
          if (status >= 500) span.setStatus("ERROR", `HTTP ${status}`);
        }
      }
    });
  };
}

// Registry rows carry attach and resume commands that clients run. Only this
// machine's own processes read or write them: never a peer, a guest, a scoped
// grant, or a browser page (which always sends Origin).
function terminalSessionRouteRefused(request: RuntimeHttpRequestLike): boolean {
  const context = request.transportContext;
  return context?.transport === "remote"
    || Boolean(context?.guest)
    || Boolean(context?.scoped)
    || Boolean(request.headers.origin)
    || Boolean(request.headers["x-openscout-forwarded-node-id"]);
}

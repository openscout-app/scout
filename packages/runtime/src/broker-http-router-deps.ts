/** What the broker daemon injects into the HTTP router and its route modules. */
import type { WatchService } from "./watch-service.js";
import type {
  ActorIdentity,
  AgentEndpoint,
  CollaborationRecord,
  ControlCommand,
  ControlEvent,
  ConversationBinding,
  ConversationDefinition,
  ConversationReadCursor,
  DeliveryIntent,
  FlightRecord,
  InvocationRequest,
  MessageRecord,
  NodeDefinition,
  ScoutAttribution,
  ScoutDispatchRecord,
  TrustedPeerRecord,
  TurnCredentialClaims,
  WorkloadGrantJwks,
} from "@openscout/protocol";
import type { SteerRecovery } from "./broker-steer-recovery.js";
import type { SteerOptions, SteerReceipt } from "./broker-steer.js";
import type { SessionControlAuthorityTier, SuperuserProofVerifier } from "./session-control-authority.js";
import type { SessionControlIntent, SessionControlOperationRecord } from "./session-control-ledger.js";
import type { TerminalSessionRegistryStore } from "./terminal-session-intake.js";
import type { AgentThreadingSettingsDeps } from "./broker-agent-threading-settings.js";
import { OperatorHubStore } from "./operator-hub.js";
import type { BrokerTaskReadyService } from "./broker-task-ready.js";
import type { ShowHttpDeps } from "./broker-shows-http.js";
import type { PostHttpDeps } from "./broker-posts-http.js";
import type { RoutineHttpDeps } from "./broker-routines-http.js";
import type { TrackerHttpDeps } from "./broker-trackers-http.js";
import type { DeskHttpDeps } from "./broker-desk-http.js";
import type { WorkspaceSuggestionsHttpDeps } from "./workspace-suggestions/http.js";
import type { WorktreeRetirementHttpDeps } from "./broker-worktree-retirement-http.js";
import type { FeedWorkHttpDeps } from "./broker-feed-work-http.js";
import { BrokerVercelBoardService } from "./vercel-board/service.js";
import { BoardStoreProviderService } from "./board-store/index.js";
import { ShareCustodyService } from "./share-store/index.js";
import { LineageProjectionService } from "./lineage/index.js";
import { EphemeralPresenceBus, SessionFollowupQueueService } from "./presence-fleet/index.js";
import type { ObserverSupervisor } from "./observers/supervisor.js";
import type { RoomConveneService } from "./room-convene-service.js";
import type { BrokerFallbackRunService } from "./broker-fallback-run-service.js";
import type { HerdrWorkspacesReadDeps } from "./broker-herdr-workspaces-read.js";
import type { HostAgentTerminalsDeps } from "./broker-host-agent-terminals.js";
import type { HostInventoryReader } from "./host-inventory/reader.js";
import type { HostAgentComputer, HostComputerRpcProxyContext } from "./broker-host-agent-computer.js";
import type { RepoDiffRead } from "./broker-repo-diff-read.js";
import type { MeshProjectSessionStartInput } from "./broker-session-wake.js";
import type {
  MeshSessionResolveRequest,
  MeshSessionResolveResponse,
} from "./broker-session-address-forward.js";
import type { AttachmentHttpDeps } from "./broker-attachments-http.js";
import type { OperatorNotificationHttpDeps } from "./broker-notifications-http.js";
import type { TelemetryHttpDeps } from "./broker-telemetry-http.js";
import type { SessionBriefReadDeps } from "./broker-session-brief-read.js";
import type { ObservedSessionReadDeps } from "./broker-observed-sessions-read.js";
import { MeshFeedback } from "./mesh-feedback.js";
import { MeshBridgeManagement } from "./mesh-bridge-management.js";
import type { createMeshPing } from "./mesh-ping.js";
import type { createMeshPeerRead } from "./mesh-peer-read.js";
import type { MeshDiagnostics } from "./mesh-diagnostics.js";
import type { SessionNameService } from "./session-names.js";
import type { CloudSteerApprovalStore } from "./cloud-steer-approvals.js";
import type { BrokerPermissionService } from "./broker-permission-service.js";
import type { PermissionDesktopReport } from "./permission-alerts.js";
import type { BrokerDecisionCardService } from "./broker-decision-cards.js";
import type { MemoryRadarService } from "./memory/radar-service.js";
import type { DeputyEvaluator } from "./deputy-evaluator.js";
import type { DeputyLedger } from "./deputy-ledger.js";
import type { NativePermissionRequests } from "./native-permission.js";
import type { HarnessHooks } from "./harness-hooks.js";
import { BrokerRequestReceipts } from "./broker-request-receipts.js";
import { ExecuteRegistry } from "./execute-operations.js";
import type { BrokerAccessHttpDeps } from "./broker-access-http-routes.js";
import type { BrokerMcpEvents } from "./broker-mcp-events.js";
import type { MeshApprovalsHttpDeps } from "./mesh-approvals.js";
import type { MeshPeerLinkHttpDeps } from "./mesh-peer-link.js";
import type { IntegrationSlackEvents } from "./integration-slack-events.js";
import type { IntegrationSlackDeliveryService } from "./integration-slack-delivery.js";
import { BrokerIntegrationSetupService } from "./broker-integration-setup.js";
import type {
  SessionKnowledgeSearchInput,
  SessionKnowledgeSearchResult,
} from "./knowledge/session-search.js";
import type { HostWebRequest, HostWebResponse } from "./host-web-request.js";
import type { BrokerExternalSessionService } from "./broker-external-session-service.js";
import type { ActiveScoutBrokerService } from "./broker-api.js";
import type { BrokerA2AService } from "./broker-a2a-service.js";
import type { BrokerA2AApprovalStore } from "./broker-a2a-approvals.js";
import type { BrokerControlStreamService } from "./broker-control-stream-service.js";
import type { BrokerDeliveryAcceptanceService } from "./broker-delivery-acceptance-service.js";
import type { ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import type { BrokerDeliveryHttpService } from "./broker-delivery-http-service.js";
import type { BrokerDurableActionHttpService } from "./broker-durable-action-http-service.js";
import type { ManualReviewOccurrenceService } from "./manual-review-occurrences.js";
import type { ManualReviewDispatchService } from "./manual-review-dispatch.js";
import type { ManualReviewBoardTickets } from "./manual-review-board-ticket.js";
import type { ManualReviewBoardService } from "./manual-review-board.js";
import type { BrokerWorkHandoffService } from "./broker-work-handoff.js";
import type { BrokerWorkLifecycleService } from "./broker-work-lifecycles.js";
import type { BrokerWorkSweepService } from "./broker-work-sweeps.js";
import type { BrokerWorkOrchestrator } from "./broker-work-orchestrator.js";
import type { BrokerBoardService } from "./broker-boards.js";
import type { BrokerDerivedRecordService } from "./broker-derived-records.js";
import type { BrokerGuestHttpDeps } from "./broker-guest-http-routes.js";
import type { BrokerManagedSessionHttpService } from "./broker-managed-session-http-service.js";
import type { BrokerMachineService } from "./broker-machine-service.js";
import type { BrokerMeshDiscoveryService } from "./broker-mesh-discovery-service.js";
import type { BrokerMeshHttpService } from "./broker-mesh-http-service.js";
import type { BrokerRepoTailService } from "./broker-repo-tail-service.js";
import type { BrokerRendezvousService } from "./broker-rendezvous-service.js";
import type { BrokerWebControlService } from "./broker-web-control-service.js";
import type { DiscoverySnapshot, TailDiscoveryOptions } from "./tail/types.js";
import type { TailSessionUsageReply } from "./tail/session-usage.js";
import type { RuntimeRegistrySnapshot } from "./registry.js";
import type { BrokerRouteTargetInput, RuntimeSnapshot } from "./scout-dispatcher.js";
import type { ThreadEventPlane } from "./thread-events.js";
import type { BrokerRouteAliasService } from "./broker-route-alias-service.js";
import type { AgentRosterService } from "./agent-roster-service.js";
import type { SignedNodeCard } from "./node-identity.js";
import type { MeshGateMode } from "./mesh-ingress-gate.js";
import type {
  TrustedPeerGrant,
  TrustEndpointRateLimiter,
  TrustEnrollmentService,
} from "./mesh-trust-enrollment.js";
import { PermissionClassifier } from "./continuation/permission-classifier.js";
import type { ChainGrant, ChainView } from "./continuation/chain-grants.js";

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
  workHandoffs?: BrokerWorkHandoffService;
  /** Design sweeps: pinned runs, calibration gates, evidence, and atomic outbox handoffs. */
  workSweeps?: BrokerWorkSweepService;
  /** Unified multi-agent work orchestrator (`/v1/work/start`, `/v1/work/runs*`, `/v1/work/:id/{cancel,pause,resume,workers*}`). */
  workOrchestrator?: BrokerWorkOrchestrator;
  /** The machines a dispatch lands on, read for its answer (`machines` on a plan, `machine` on an ask). */
  hostMachineDispatch?: import("./host-machine-dispatch.js").HostMachineDispatch;
  nodeForAcceptedDelivery?: (delivery: import("@openscout/protocol").ScoutDeliverAcceptedResponse) => string | null;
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
  /** Default active roll-call window for observed-session radar (in seconds). */
  defaultRadarMaxAgeSeconds?: () => number;
  /** One bounded query over this host's own session index (GET /v1/mesh/knowledge/search). */
  searchSessionKnowledge?: (input: SessionKnowledgeSearchInput) => SessionKnowledgeSearchResult;
  herdrWorkspaces?: Omit<HerdrWorkspacesReadDeps, "nodeId">;
  /** Every Scout part on this host, read-only (GET /v1/host/inventory). */
  hostInventory?: HostInventoryReader;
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
  sessionShares?: import("./session-hub/session-shares.js").SessionShares;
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
        code: "not_found" | "flight_terminal" | "remote_unreachable" | "steer_unsupported" | "no_active_turn" | "steer_failed" | "ui_policy_denied" | "no_live_surface" | "invalid_prompt" | "external_cloud_approval_required";
        method: string | null;
        transport: string | null;
        reason?: string;
        detail: string;
        recovery?: SteerRecovery;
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
        code: "not_found" | "remote_unreachable" | "steer_unsupported" | "no_active_turn" | "turn_changed" | "steer_failed" | "ui_policy_denied" | "no_live_surface" | "invalid_prompt" | "external_cloud_approval_required";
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
  cloudSteerApprovals?: CloudSteerApprovalStore;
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
  memoryTrim?: Pick<import("./memory-snapshot.js").MemoryTrim, "request">;
  isUnixRequest?: (request: object) => boolean;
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
  knownInvocations: import("./broker-residency.js").InvocationLookup;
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
  fileStream?: ReturnType<typeof import("./broker-file-stream.js").createFileStreamHandler>;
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
    forkIfLive?: boolean;
    /** Verified at ingress; never read from the request body. */
    peerKeyId?: string;
  }) => Promise<
    | { ok: true; endpoint: AgentEndpoint; actor?: ActorIdentity; forkedSession?: { sourceSessionId: string; sessionId: string } }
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
  /** Attaches watchers and reports what each last did. When absent, assigning one returns 503. */
  watchers?: Pick<WatchService, "attach" | "statuses">;
  /**
   * Page open: return the running pass, or start one when the slot is behind.
   * A watcher starts only with `run`: always, or only when something changed.
   */
  ensureRolePass?: (assignmentId: string, run?: "always" | "if_changed") => Promise<{ flightId: string | null; started: boolean; behind: boolean }>;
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
